/**
 * Data retention job — runs nightly to archive/purge old records.
 * Prevents unbounded table growth for high-volume tables.
 *
 * Scheduled at 3 AM UTC (see server/index.ts).
 */

import { db } from "../db";
import { sql, type SQL } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { DOCUMENT_IMPORTED } from "../services/importedDocuments";
import { pgErrorCode } from "../storage/pgErrorCode";

/**
 * Retention rules: each entry defines a table, the timestamp column to check,
 * how many days to retain, a human-readable label for logging, and — where the
 * table holds rows that must NEVER be purged — an extra WHERE clause that
 * excludes them.
 *
 * ── WHY `keepWhere` EXISTS ──────────────────────────────────────────────────
 * `activity_log` is not only activity logs. It is also where every Pax RECEIPT
 * lives: `paxReceipts.ts` writes each autonomous effect there with
 * `agent_type = 'pax'`, and `paxReceiptsReader.ts` — the ONE reader behind
 * `GET /api/pax/receipts` and the "What Pax did" section — reads exactly those
 * rows back. So this job was hard-DELETING the autopilot's own accountability
 * record every ninety days. Not archiving it. Deleting it.
 *
 * That is the opposite of what the product claims. "What Pax did" is the answer
 * to the only question that matters about an autonomous system, and a customer
 * asking it about a send from four months ago got an empty list — with no
 * indication that anything had ever been there.
 *
 * The predicate is DERIVED FROM THE READER rather than invented here: the
 * reader's WHERE is `eq(activityLog.agentType, "pax")`, so a row it can return
 * is a row this job must not touch. The retention test asserts that
 * correspondence against BOTH files, so a reader that widens what it returns
 * without widening what is kept fails rather than silently losing rows.
 */

/**
 * ── THE SAME DEFECT, THREE MORE TIMES (2027-01-01) ─────────────────────────
 * Receipts were not the only records kept in this table. The purge was also
 * deleting, 90 days on:
 *   - the files a customer imported onto a lead. The `document_imported` row IS
 *     the document: the lead's list, the download, the export and the import's
 *     undo all read it, and nothing else points at the stored file;
 *   - the texts people sent to opt out or back in, word for word, which is the
 *     evidence that a stop was honoured;
 *   - a report that a deal's wiring instructions changed, which the deal's fraud
 *     check reads for as long as the deal is open.
 * `action` is NOT NULL, so NOT IN is safe. retentionKeepsRecords.test.ts finds
 * the writers and the readers itself and fails when one is missing here.
 */
const KEPT_ACTIVITY_ACTIONS = [
  DOCUMENT_IMPORTED,
  "tcpa_opt_out",
  "tcpa_opt_in",
  "tcpa_opt_in_not_applied",
  "tcpa_carrier_opt_in_not_applied",
  "wire_change_reported",
];

const retentionRules: Array<{
  table: string;
  column: string;
  retainDays: number;
  label: string;
  /** Extra WHERE conjunct restricting what may be deleted. */
  keepWhere?: SQL;
  /** Why those rows are exempt — printed with the purge log. */
  keepReason?: string;
  /**
   * The tenant-key column, for org-scoped tables. Rows of an org under an
   * active legal hold are never purged (see LEGAL HOLDS below). Absent means
   * the table has no org dimension — each such rule carries its hold
   * disposition in NON_ORG_SCOPED_RULE_DISPOSITIONS.
   */
  orgColumn?: string;
}> = [
  { table: "job_health_logs", column: "created_at", retainDays: 30, label: "Job health logs" },
  { table: "agent_events", column: "created_at", retainDays: 60, label: "Agent events", orgColumn: "organization_id" },
  {
    table: "activity_log",
    column: "created_at",
    retainDays: 90,
    label: "Activity logs",
    orgColumn: "organization_id",
    // Pax receipts and the records named above live in this table and are never purged.
    keepWhere: sql` AND agent_type IS DISTINCT FROM 'pax' AND action NOT IN (${sql.join(KEPT_ACTIVITY_ACTIONS.map((a) => sql`${a}`), sql`, `)})`,
    keepReason:
      "Pax receipts (agent_type = 'pax') are the autopilot's accountability record; imported documents, opt-out texts and wire-change reports are the customer's own records",
  },
  // 2026-07 audit: activity_events (the polymorphic customer timeline) is a
  // DIFFERENT table from activity_log and was growing forever — the deal/
  // lead timelines only render recent history, so a generous 2-year window
  // keeps every visible timeline intact while bounding growth.
  { table: "activity_events", column: "created_at", retainDays: 730, label: "Activity events (timeline)", orgColumn: "organization_id" },
  { table: "ai_telemetry_events", column: "created_at", retainDays: 30, label: "AI telemetry", orgColumn: "organization_id" },
  { table: "usage_events", column: "created_at", retainDays: 90, label: "Usage events", orgColumn: "organization_id" },
  { table: "notification_history", column: "created_at", retainDays: 60, label: "Notification history" },
  { table: "revenue_protection_interventions", column: "created_at", retainDays: 180, label: "Revenue interventions", orgColumn: "organization_id" },
  // 2026-07 audit: realtime heartbeat/event rows are operational exhaust (30d).
  { table: "realtime_event_log", column: "created_at", retainDays: 30, label: "Realtime event log" },
  // api_telemetry_samples is NOT purged here (2026-11-03, legal-run Leg 6.3).
  // This list used to delete it at 120d while services/apiTelemetryRollup.ts
  // rolled it up and deleted it at 30d — two numbers for one table, and this
  // one deleted raw rows WITHOUT rolling them up. The rollup is the single
  // owner of the number (API_TELEMETRY_RETENTION_DAYS, default 30).
];

/**
 * ── LEGAL HOLDS (2026-11-03, legal-run Leg 6.2 / LQ-07 §4.3) ───────────────
 * This job used to delete by raw SQL with no org dimension, so an active
 * legal hold could not stop it even in principle. Every org-scoped rule now
 * names its tenant column, and rows belonging to an org with ANY active hold
 * (status 'active', released_at NULL — the same test as orgHasActiveHold and
 * gdprService.anonymizeUser) are excluded from the DELETE. Rows with a NULL
 * org belong to no org and are purged as before. If the hold lookup itself
 * fails, the org-scoped rules do not run at all: fail closed, recorded as a
 * failure. Retained rows are counted and reported at error level, never
 * silently skipped.
 *
 * The rules with no org dimension are inventoried here with their hold
 * disposition; a new rule without `orgColumn` must be added to this list
 * (pinned by retentionRespectsLegalHolds.test.ts).
 */
export const NON_ORG_SCOPED_RULE_DISPOSITIONS: Record<string, string> = {
  job_health_logs:
    "Not hold-relevant: scheduler run records (job name, status, timing). No customer or org data; no org column.",
  realtime_event_log:
    "Hold-relevance UNKNOWN: agent nervous-system events with a free-form JSON payload and no org column. A hold cannot be honoured by org here without a payload contract; flagged in the LQ-07 Leg 6 record for counsel/founder.",
  notification_history:
    "No such table in shared/schema or a database built from this repo; the rule is a 42P01 no-op. Left in place, disposition recorded.",
};

/** The rule list's table/tenant-column pairs — for the hold-coverage test. */
export function retentionRuleInventory(): Array<{ table: string; orgColumn: string | null }> {
  return retentionRules.map((r) => ({ table: r.table, orgColumn: r.orgColumn ?? null }));
}

/** Org ids with at least one active, unreleased legal hold. Throws on failure. */
async function heldOrgIds(): Promise<number[]> {
  const res = await db.execute(
    sql`SELECT DISTINCT organization_id FROM legal_holds WHERE status = 'active' AND released_at IS NULL`,
  );
  const rows = Array.isArray(res) ? res : ((res as { rows?: unknown[] }).rows ?? []);
  return (rows as Array<{ organization_id: number | string }>)
    .map((r) => Number(r.organization_id))
    .filter((n) => Number.isInteger(n) && n > 0);
}

/** First row of a db.execute result, whichever shape the driver returned. */
function firstRowOf<T>(result: unknown): T | undefined {
  const rows: unknown[] = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  return rows[0] as T | undefined;
}

function rowCountOf(result: unknown): number {
  return Array.isArray(result)
    ? result.length
    : ((result as { rowCount?: number; rows?: unknown[] }).rowCount
        ?? (result as { rows?: unknown[] }).rows?.length
        ?? 0);
}

/** postgres: relation does not exist. The one failure worth skipping quietly. */
const UNDEFINED_TABLE = "42P01";

export async function runDataRetention(): Promise<{
  purged: number;
  auditReport: AuditRetentionReport;
  failures: Array<{ label: string; error: string }>;
  /** Rows past their window that were KEPT because their org is under an active legal hold. */
  heldRetained: Array<{ label: string; heldOrgIds: number[]; rowsRetained: number }>;
}> {
  let totalPurged = 0;
  const failures: Array<{ label: string; error: string }> = [];
  const heldRetained: Array<{ label: string; heldOrgIds: number[]; rowsRetained: number }> = [];

  let held: number[] | null = null;
  try {
    held = await heldOrgIds();
  } catch (err) {
    logger.error(
      "[data-retention] legal-hold lookup FAILED — org-scoped rules will NOT run tonight (fail closed)",
      err instanceof Error ? err : undefined,
    );
  }

  for (const rule of retentionRules) {
    if (rule.orgColumn && held === null) {
      failures.push({ label: rule.label, error: "legal-hold lookup failed; org-scoped purge not run (fail closed)" });
      continue;
    }
    try {
      const cutoff = clock.now();
      cutoff.setDate(cutoff.getDate() - rule.retainDays);

      // Exclude every held org's rows. NULL-org rows belong to no org.
      const holdClause =
        rule.orgColumn && held && held.length > 0
          ? sql` AND (${sql.identifier(rule.orgColumn)} IS NULL OR ${sql.identifier(rule.orgColumn)} NOT IN (${sql.join(
              held.map((id) => sql`${id}`),
              sql`, `,
            )}))`
          : sql``;

      // The cutoff is a PARAMETER and the table and column are quoted
      // IDENTIFIERS (they come from the literal rule list above): nothing in
      // this statement is spliced in as raw text.
      const result = await db.execute(
        sql`DELETE FROM ${sql.identifier(rule.table)} WHERE ${sql.identifier(rule.column)} < ${cutoff}${
          rule.keepWhere ?? sql``
        }${holdClause} RETURNING id`,
      );

      // node-postgres returns a result OBJECT ({ rows, rowCount }), not a
      // bare array — the old Array.isArray check made every purge log 0.
      const count = rowCountOf(result);

      if (rule.orgColumn && held && held.length > 0) {
        try {
        const keptRes = await db.execute(
          sql`SELECT count(*)::int AS n FROM ${sql.identifier(rule.table)} WHERE ${sql.identifier(rule.column)} < ${cutoff}${
            rule.keepWhere ?? sql``
          } AND ${sql.identifier(rule.orgColumn)} IN (${sql.join(
            held.map((id) => sql`${id}`),
            sql`, `,
          )})`,
        );
        const keptRows = Array.isArray(keptRes) ? keptRes : ((keptRes as { rows?: unknown[] }).rows ?? []);
        const rowsRetained = Number((keptRows as Array<{ n: number | string }>)[0]?.n ?? 0);
        if (rowsRetained > 0) {
          heldRetained.push({ label: rule.label, heldOrgIds: held, rowsRetained });
          logger.error(
            `[data-retention] HELD — kept ${rowsRetained} expired row(s) in ${rule.label} for ${held.length} org(s) under an active legal hold`,
            undefined,
            { metadata: { table: rule.table, heldOrgIds: held, rowsRetained } },
          );
        }
        } catch (countErr) {
          // The purge above already ran; only the REPORT of what the hold kept failed.
          logger.error(
            `[data-retention] ${rule.label}: purge ran, but counting the rows kept for held orgs FAILED`,
            countErr instanceof Error ? countErr : undefined,
          );
        }
      }
      if (count > 0) {
        logger.info(
          `[data-retention] Purged ${count} rows from ${rule.label} (>${rule.retainDays}d old)` +
            (rule.keepReason ? ` — exempt: ${rule.keepReason}` : ""),
        );
        totalPurged += count;
      }
    } catch (err) {
      // A MISSING TABLE is the only skippable failure, and it is now told apart
      // from every other one. This catch used to swallow everything at DEBUG
      // with the comment "table may not exist yet" — so a lock timeout, a
      // constraint violation or a typo in the rule list read exactly like a
      // table that had not been created, in a job whose whole purpose is
      // deleting rows. A destructive job that cannot fail loudly is a
      // destructive job nobody is watching.
      // Through pgErrorCode: Drizzle hands on its own error with Postgres's
      // inside, so the code is not on `err` itself. Read there, a missing table
      // counted as a failure and every nightly run reported one (2027-01-01).
      if (pgErrorCode(err) === UNDEFINED_TABLE) {
        logger.debug(`[data-retention] ${rule.label}: table ${rule.table} does not exist yet, skipped`);
      } else {
        failures.push({ label: rule.label, error: err instanceof Error ? err.message : String(err) });
        logger.error(
          `[data-retention] FAILED to purge ${rule.label} — rows were NOT deleted`,
          err instanceof Error ? err : undefined,
        );
      }
    }
  }

  // Pillar D / D4 — Audit-events retention report. The table has append-only
  // triggers (migration 0049) so we can't DELETE here. Instead we surface
  // the row distribution + warn when archival is overdue (oldest event
  // exceeds the 7-year retention floor). Actual archival to cold storage
  // is a future iteration that temporarily disables the trigger, exports
  // to S3 Glacier, then re-enables.
  const auditReport = await reportAuditEventsRetention();

  if (failures.length > 0) {
    logger.error(
      `[data-retention] ${failures.length} of ${retentionRules.length} rules FAILED and purged nothing: ` +
        failures.map((f) => f.label).join(", "),
    );
  }
  logger.info(
    `[data-retention] Complete — purged ${totalPurged} total rows across ` +
      `${retentionRules.length - failures.length}/${retentionRules.length} tables`,
  );
  return { purged: totalPurged, auditReport, failures, heldRetained };
}

// ─── Pillar D / D4 — audit_events retention report ────────────────────────

const AUDIT_RETENTION_FLOOR_DAYS = 7 * 365; // 7-year minimum, per compliance comment in schema

export interface AuditRetentionReport {
  totalRows: number;
  oldestEventAt: string | null;
  rowsOlderThanFloor: number;
  archivalOverdue: boolean;
  approxSizeMb: number;
}

export async function reportAuditEventsRetention(): Promise<AuditRetentionReport> {
  try {
    const floorDate = clock.now();
    floorDate.setDate(floorDate.getDate() - AUDIT_RETENTION_FLOOR_DAYS);

    // Static statements need no sql.raw; the floor date is a bound PARAMETER
    // (it was spliced into the string as a quoted literal).
    const totalResult = await db.execute(sql`SELECT count(*)::int AS n FROM audit_events`);
    const oldestResult = await db.execute(sql`SELECT MIN(created_at) AS oldest FROM audit_events`);
    const overdueResult = await db.execute(
      sql`SELECT count(*)::int AS n FROM audit_events WHERE created_at < ${floorDate}`,
    );
    const sizeResult = await db.execute(
      sql`SELECT (pg_total_relation_size('audit_events') / 1024 / 1024)::int AS mb`,
    );

    // node-postgres returns a result OBJECT ({ rows }), not a bare array. The
    // old `as unknown as Array<…>` casts read `[0]` off that object, so every
    // field of this report came back 0 / null whatever the table held.
    const totalRows = Number(firstRowOf<{ n: number }>(totalResult)?.n ?? 0);
    const oldest = firstRowOf<{ oldest: Date | string | null }>(oldestResult)?.oldest;
    const oldestEventAt: Date | string | null = oldest ?? null;
    const rowsOlderThanFloor = Number(firstRowOf<{ n: number }>(overdueResult)?.n ?? 0);
    const approxSizeMb = Number(firstRowOf<{ mb: number }>(sizeResult)?.mb ?? 0);

    const report: AuditRetentionReport = {
      totalRows,
      oldestEventAt: oldestEventAt
        ? oldestEventAt instanceof Date
          ? oldestEventAt.toISOString()
          : String(oldestEventAt)
        : null,
      rowsOlderThanFloor,
      archivalOverdue: rowsOlderThanFloor > 0,
      approxSizeMb,
    };

    if (report.archivalOverdue) {
      logger.warn("[data-retention] audit_events archival OVERDUE", {
        source: "data-retention",
        metadata: {
          rowsOlderThanFloor: report.rowsOlderThanFloor,
          floorDays: AUDIT_RETENTION_FLOOR_DAYS,
          approxSizeMb: report.approxSizeMb,
        },
      });
    } else {
      logger.info("[data-retention] audit_events retention OK", {
        source: "data-retention",
        metadata: {
          totalRows: report.totalRows,
          oldestEventAt: report.oldestEventAt,
          approxSizeMb: report.approxSizeMb,
        },
      });
    }

    return report;
  } catch (err) {
    logger.error("[data-retention] audit_events retention report failed", err);
    return {
      totalRows: 0,
      oldestEventAt: null,
      rowsOlderThanFloor: 0,
      archivalOverdue: false,
      approxSizeMb: 0,
    };
  }
}
