/**
 * Organization deletion — the right-to-erasure path (2026-07 DB audit).
 *
 * The audit found gdprService referencing `deleteOrganization(orgId)` that
 * NEVER EXISTED, ~190 org-scoped foreign keys with no cascade, and no way
 * to actually satisfy an account-deletion request end-to-end. This module
 * is that missing function.
 *
 * Approach — dynamic, multi-pass sweep instead of a hand-ordered list:
 *   1. Enumerate every table carrying a tenant key — `organization_id` OR
 *      `org_id`, the two spellings this schema uses — from information_schema
 *      (the FK graph is 300+ tables and still growing; a hand-maintained order
 *      would rot immediately).
 *   2. DELETE FROM each WHERE its tenant key = $orgId. Some deletes fail
 *      on the first pass because a NO ACTION child still holds rows —
 *      passes repeat until a full pass makes no progress (children drain
 *      first, parents succeed on a later pass).
 *   3. Delete the organizations row itself.
 *   4. Report residuals HONESTLY: anything still holding rows (append-only
 *      audit tables, exotic FK shapes) is returned to the caller and
 *      logged — never silently skipped.
 *
 * Rows with NO tenant key (2026-12-06, data audit D-1). A property photo, a
 * campaign variant, a support message belong to an org only through their
 * parent, and their keys are NO ACTION — so step 2 could never delete
 * `properties` for an org that had uploaded one photo, and the erasure ended
 * with the org row and the customer's data still there. Those edges are now
 * read from the constraint catalogue on every run and each is carried out as
 * its written decision in orgErasureEdges.ts says: delete the child rows,
 * detach them (set the link NULL), or retain them and say so. They run inside
 * the same multi-pass loop, deepest level first. An edge the catalogue shows
 * and the register does not decide is never guessed at: it is reported by name.
 *
 * The tenant key is compared in ITS OWN TYPE (2026-10-26). Some tables key
 * the org as text (onboarding_funnel_metrics.org_id,
 * pax_user_context.organization_id); `text = integer` is a Postgres error,
 * which the FK-retry catch used to swallow, so those rows were never erased
 * for any org. Now: an integer-family key is compared to the number, a
 * text-family key to its decimal string, and a key of any other type is
 * REFUSED before anything is deleted. Only a foreign-key violation (23503)
 * is retried on the next pass; any other DELETE error stops the erasure
 * loudly (OrgErasureError) BEFORE the organizations row is deleted, so the
 * org stays visible and the erasure can be re-run once fixed.
 *
 * Deliberate retentions (documented lawful basis, GDPR Art. 17(3)):
 *   - audit_events: append-only trigger (migration 0049), 7-year
 *     compliance floor — retained under Art. 17(3)(b) (legal obligation).
 *   - financial_ledger: organizationId is SET NULL on org delete — the
 *     money spine stays intact for accounting/tax retention, detached
 *     from the tenant.
 *   - purpose_ledger: append-only (UPDATE/DELETE/TRUNCATE triggers, 0289)
 *     record of why each person-adjacent lookup was made — the evidence of
 *     a permissible purpose (FCRA/GLBA/DPPA), retained under Art. 17(3)(b).
 *     Its organization_id carries no FK, so the org row deletes cleanly;
 *     the sweep never tries the DELETE the trigger would refuse.
 *
 * SAFETY: founder-gated at the route; requires the exact org name typed
 * back as confirmation; refuses founder-flagged orgs outright.
 *
 * LEGAL HOLD (2026-11-03, legal-run Leg 6.1 / LQ-07 §4.3): an org with ANY
 * active legal hold is refused BEFORE a single row is touched, mirroring
 * gdprService.anonymizeUser() — erasing an org destroys every resource the
 * hold could cover, and `legal_holds` is itself a tenant table the sweep
 * would otherwise delete first. The refusal throws LegalHoldViolationError
 * (423 at the route), is logged at error level and written to audit_events.
 * It is never a silent skip.
 *
 * BILLING FIRST (founder ruling 17, 2026-12-21): after every pure refusal and
 * before anything is deleted, the org's AcreOS billing is ended on Stripe
 * (orgErasureBilling.ts). If Stripe cannot be read, or refuses, the erasure
 * throws OrgErasureBillingError with every row and document still in place. An
 * org is never erased and still billed. An org with no Stripe customer and no
 * subscription needs no Stripe call.
 */

import { db } from "../db";
import { eq, sql } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { logger } from "../utils/logger";
import { auditLog } from "../utils/auditLog";
import { getActiveHoldSummary, LegalHoldViolationError } from "./legalHold";
import { deleteAllOrgObjects, documentStoreConfigured } from "./documentStore";
import { endOrgBilling, mergeEndedBilling, OrgErasureBillingError, type EndedBilling } from "./orgErasureBilling";
import { closeOpenDunningEvents, planEndedPatch } from "./planEnd";
import { clock } from "../utils/clock";
import {
  ERASURE_EDGE_DECISIONS,
  blockingEdgePopulation,
  edgeCountQuery,
  edgeKey,
  edgeStatements,
  type EdgeInPopulation,
  type FkEdge,
  type SqlContext,
} from "./orgErasureEdges";

/** Tables the sweep must NOT touch, with the reason on the same line. */
const RETAINED_TABLES = new Set<string>([
  "audit_events", // append-only trigger; 7-year floor; Art. 17(3)(b)
  "financial_ledger", // FK is SET NULL — accounting spine detaches, not deleted
  "mrr_snapshots", // platform-level aggregate, not tenant data
  "purpose_ledger", // append-only permissible-purpose record (D2e); no FK to organizations; Art. 17(3)(b)
]);

export interface OrgDeletionResult {
  orgId: number;
  deletedRowsByTable: Record<string, number>;
  /** Tables that still hold rows for the org after all passes — surfaced, not hidden. */
  residualTables: string[];
  /** For each residual table, the foreign-key error that kept it blocked. */
  residualReasons: Record<string, string>;
  orgRowDeleted: boolean;
  /** Why the organizations row could not be deleted, in the database's words; null when it was. */
  orgRowBlockedBy: string | null;
  /**
   * Rows KEPT with their link to the org's record removed (the column set
   * NULL), per edge (`child.column->parent`) — platform records that only
   * pointed at the customer. See orgErasureEdges.ts.
   */
  detachedRowsByEdge: Record<string, number>;
  passes: number;
  /**
   * Stored document/photo BYTES (documentStore, S3 `org/<orgId>/`). "deleted"
   * with a count when the store is configured; "store_not_configured" when it
   * is dormant (no bytes can have been written through it while dormant).
   */
  documentBytes: { status: "deleted"; objectsDeleted: number } | { status: "store_not_configured" };
  /** What was ended on Stripe before the first deletion; null when the org had no Stripe billing. */
  billing: EndedBilling | null;
  /** What this erasure leaves for the founder to decide or do by hand. */
  operatorFollowUps: string[];
}

/**
 * The two spellings of the tenant key in this schema.
 *
 * `organization_id` is the convention; 42 tables use `org_id` instead, and
 * this sweep enumerated ONLY the first — so it was blind to
 * `integration_credentials` (the encrypted credential store),
 * `borrower_messages`, `user_sessions` / `user_activation_events` /
 * `user_feedback` (per-user history), the whole agent-memory set
 * (agent_episodic_memory, agent_semantic_memory, agent_working_memory_v13),
 * `founder_interactions` and the scp_* memory tables.
 *
 * None of them is in RETAINED_TABLES, so they were not deliberate retentions
 * under Art. 17(3) — they were invisible. And because 33 of the 42 carry no
 * foreign key to `organizations`, they did not even block the final org-row
 * delete: a run returned `residualTables: []` and `orgRowDeleted: true` with
 * the rows still there (2026-09-04 review, CONFIRMED).
 *
 * A population defined by one literal is the third law's shape. The literal is
 * now a list, and the completeness of that list is asserted against
 * shared/schema*.ts — not against this query — in
 * tests/unit/orgDeletionCoversEveryTenantTable.test.ts, because a test that
 * derives the population from the deleter agrees with the deleter by
 * construction.
 */
const TENANT_KEY_COLUMNS = ["organization_id", "org_id"] as const;

interface TenantScopedTable {
  table: string;
  /** Which of TENANT_KEY_COLUMNS this table actually carries — one or both. */
  columns: string[];
  /** The WHERE clause matching the org, each key compared in its own type. */
  predicate: string;
}

/** A DELETE step that could not run for a reason other than an FK still holding rows. */
class OrgErasureError extends Error {
  constructor(
    message: string,
    readonly failures: Record<string, string>,
  ) {
    super(message);
    this.name = "OrgErasureError";
  }
}

const INTEGER_KEY_TYPES = new Set(["smallint", "integer", "bigint", "numeric"]);
const TEXT_KEY_TYPES = new Set(["text", "character varying", "character"]);

/** `"col" = <orgId>` in the column's own type; null when no literal of that type can match. */
function tenantKeyMatch(column: string, dataType: string, orgId: number): string | null {
  if (INTEGER_KEY_TYPES.has(dataType)) return `"${column}" = ${orgId}`;
  if (TEXT_KEY_TYPES.has(dataType)) return `"${column}" = '${orgId}'`;
  return null;
}

async function tenantScopedTables(orgId: number): Promise<TenantScopedTable[]> {
  const res = await db.execute<{ table_name: string; column_name: string; data_type: string }>(sql`
    SELECT c.table_name, c.column_name, c.data_type
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_name = c.table_name AND t.table_schema = c.table_schema
    WHERE c.table_schema = 'public'
      AND c.column_name IN (${sql.join(TENANT_KEY_COLUMNS.map((c) => sql`${c}`), sql`, `)})
      AND t.table_type = 'BASE TABLE'
      AND c.table_name != 'organizations'
    ORDER BY c.table_name, c.column_name
  `);
  const rows = (res as { rows?: Array<{ table_name: string; column_name: string; data_type: string }> }).rows ?? [];
  const byTable = new Map<string, { columns: string[]; matches: string[] }>();
  const unmatchable: Record<string, string> = {};
  for (const r of rows) {
    if (RETAINED_TABLES.has(r.table_name)) continue;
    const match = tenantKeyMatch(r.column_name, r.data_type, orgId);
    if (!match) {
      unmatchable[`${r.table_name}.${r.column_name}`] = `tenant key of type ${r.data_type} cannot be matched to an organization id`;
      continue;
    }
    const entry = byTable.get(r.table_name) ?? { columns: [], matches: [] };
    entry.columns.push(r.column_name);
    entry.matches.push(match);
    byTable.set(r.table_name, entry);
  }
  if (Object.keys(unmatchable).length > 0) {
    throw new OrgErasureError(
      `deleteOrganization: refusing to start — ${Object.keys(unmatchable).length} tenant key column(s) have a type the sweep cannot match: ${Object.keys(unmatchable).join(", ")}`,
      unmatchable,
    );
  }
  // `OR` rather than one fixed column: a table with both spellings must be
  // cleared on both, and a table with only `org_id` must be visited at all.
  return [...byTable].map(([table, e]) => ({ table, columns: e.columns, predicate: e.matches.join(" OR ") }));
}

/**
 * Every single-column NO ACTION / RESTRICT foreign key in the public schema.
 * A key over several columns is returned with its columns joined by a comma,
 * which no decision can match — so it is reported, never half-handled.
 */
async function blockingForeignKeys(): Promise<FkEdge[]> {
  const res = await db.execute<{ child: string; child_column: string; parent: string; parent_column: string }>(sql`
    SELECT cl.relname AS child, pr.relname AS parent,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
         FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS child_column,
      (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
         FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS parent_column
    FROM pg_constraint con
    JOIN pg_class cl ON cl.oid = con.conrelid
    JOIN pg_class pr ON pr.oid = con.confrelid
    JOIN pg_namespace n ON n.oid = cl.relnamespace
    WHERE con.contype = 'f' AND n.nspname = 'public' AND con.confdeltype IN ('a', 'r')
    ORDER BY 1, 3
  `);
  const rows = (res as { rows?: Array<{ child: string; child_column: string; parent: string; parent_column: string }> }).rows ?? [];
  return rows.map((r) => ({ child: r.child, childColumn: r.child_column, parent: r.parent, parentColumn: r.parent_column }));
}

/**
 * The database's own words for a failed statement. The query layer wraps the
 * driver error ("Failed query: DELETE FROM …") and keeps the reason — which
 * table still references the row — on `cause`; a residual that only says
 * "Failed query" tells the person resolving it nothing.
 */
function dbErrorMessage(err: unknown): string {
  const outer = err instanceof Error ? err.message : String(err);
  const cause = (err as { cause?: { message?: string; detail?: string } } | null)?.cause;
  if (!cause?.message) return outer;
  return cause.detail ? `${cause.message} (${cause.detail})` : cause.message;
}

const isForeignKeyViolation = (err: unknown): boolean => {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return (e?.code ?? e?.cause?.code) === "23503";
};

type OrgBillingRow = {
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string | null;
};

/**
 * End the org's Stripe billing (founder ruling 17), record it, and put the org
 * row in the state the cancellation leaves it in. Throws, having deleted
 * nothing, when the billing could not be shown to have ended.
 */
async function endBillingBeforeErasure(
  orgId: number,
  row: OrgBillingRow,
  actorUserId: string | null,
): Promise<EndedBilling | null> {
  let ended: EndedBilling | null;
  try {
    ended = await endOrgBilling({ orgId, stripeCustomerId: row.stripe_customer_id ?? null, stripeSubscriptionId: row.stripe_subscription_id ?? null });
  } catch (err) {
    if (err instanceof OrgErasureBillingError) {
      logger.error(`[org-deletion] erasure for org ${orgId} REFUSED — its Stripe billing could not be ended`, err, {
        metadata: { orgId, reason: err.reason, step: err.step, stripeObjectId: err.stripeObjectId, endedSoFar: err.endedSoFar },
      });
      await auditLog({
        actor: { userId: actorUserId },
        action: "org_erasure.refused_billing_not_ended",
        target: { type: "organization", id: orgId },
        metadata: { reason: err.reason, step: err.step, stripeObjectId: err.stripeObjectId, stripeMessage: err.stripeMessage, endedSoFar: err.endedSoFar },
      });
    }
    throw err;
  }
  if (!ended) return null;
  await auditLog({
    actor: { userId: actorUserId },
    action: "org_erasure.billing_ended",
    target: { type: "organization", id: orgId },
    metadata: { ...ended },
  });
  // The cancellation's own webhook is ignored for an org being erased, so the
  // row is brought to the cancelled state here: if a later step stops the
  // erasure, the surviving org must not still show a paid plan. The customer id
  // stays, so a re-run checks Stripe again.
  if (ended.subscriptionsCancelled.length > 0 || row.stripe_subscription_id) {
    const { subscription_status: subscriptionStatus } = row;
    await db
      .update(organizations)
      .set({
        subscriptionTier: "free",
        subscriptionStatus: "cancelled",
        stripeSubscriptionId: null,
        ...planEndedPatch({ subscriptionStatus }),
        updatedAt: clock.now(),
      })
      .where(eq(organizations.id, orgId));
    await closeOpenDunningEvents(db, orgId);
  }
  return ended;
}

/** The parts of an erasure that are the founder's call, never taken here. */
function billingFollowUps(ended: EndedBilling | null): string[] {
  if (!ended?.customerId) return [];
  const out = [
    `Stripe customer ${ended.customerId} was kept; it still holds the billing name, email and payment method. Delete it in Stripe if it should go too.`,
  ];
  if (ended.subscriptionsCancelled.length > 0) {
    out.push(`No refund or proration was issued for ${ended.subscriptionsCancelled.join(", ")}. Decide in Stripe whether any is owed.`);
  }
  if (ended.invoiceCollectionStopped.length > 0) {
    out.push(`Unpaid invoice(s) ${ended.invoiceCollectionStopped.map((i) => i.id).join(", ")} will not be collected automatically but were not voided. Void them in Stripe to write the amount off.`);
  }
  return out;
}

/**
 * Hard-delete every org-scoped row and the org itself. Destructive and
 * irreversible — callers own the confirmation ceremony.
 */
export async function deleteOrganization(
  orgId: number,
  opts: { actorUserId?: string | null } = {},
): Promise<OrgDeletionResult> {
  if (!Number.isInteger(orgId) || orgId <= 0) {
    throw new Error(`deleteOrganization: invalid orgId ${orgId}`);
  }

  // Refuse to delete a founder org — this is the one account whose loss is
  // unrecoverable operationally, and no erasure request can originate from it.
  type OrgRow = { is_founder: boolean; name: string } & OrgBillingRow;
  const orgRes = await db.execute<OrgRow>(sql`
    SELECT is_founder, name, stripe_customer_id, stripe_subscription_id, subscription_status FROM organizations WHERE id = ${orgId}
  `);
  const orgRow = ((orgRes as { rows?: OrgRow[] }).rows ?? [])[0];
  if (!orgRow) throw new Error(`deleteOrganization: org ${orgId} not found`);
  if (orgRow.is_founder) throw new Error(`deleteOrganization: refusing to delete a founder org`);

  const hold = await getActiveHoldSummary(orgId);
  if (hold) {
    logger.error(
      `[org-deletion] erasure for org ${orgId} REFUSED — active legal hold ${hold.caseRef} (${hold.id}); nothing was deleted`,
      undefined,
      { metadata: { orgId, holdId: hold.id, caseRef: hold.caseRef, scope: hold.scope } },
    );
    await auditLog({
      actor: { userId: opts.actorUserId ?? null },
      action: "org_erasure.refused_legal_hold",
      target: { type: "organization", id: orgId },
      metadata: { holdId: hold.id, caseRef: hold.caseRef, scope: hold.scope },
    });
    throw new LegalHoldViolationError(orgId, "organization", orgId, hold);
  }

  // Enumerate the tenant tables FIRST: it refuses to start on a tenant key it
  // cannot match, and that refusal must come before anything irreversible —
  // including the byte deletion below.
  const tables = await tenantScopedTables(orgId);

  // Billing next: irreversible, so after every refusal above; and before the
  // first deletion, so an org that cannot be cancelled is left whole.
  let billing = await endBillingBeforeErasure(orgId, orgRow, opts.actorUserId ?? null);

  // Stored bytes next (Leg 6.4), before any row. Tenancy is in the S3 key, so
  // the org prefix is all of this org's bytes regardless of which rows still
  // reference them. A failure stops the erasure before any row is deleted, so
  // it can re-run. NOTE: on a VERSIONED bucket DeleteObjects without a
  // VersionId only writes delete markers; the bucket must be unversioned (or
  // carry a noncurrent-version expiry) for this to remove the bytes.
  let documentBytes: OrgDeletionResult["documentBytes"];
  if (documentStoreConfigured()) {
    try {
      documentBytes = { status: "deleted", ...(await deleteAllOrgObjects(orgId)) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`[org-deletion] erasure for org ${orgId} STOPPED — stored document bytes could not be deleted; no rows were deleted`, err instanceof Error ? err : undefined);
      throw new OrgErasureError(`deleteOrganization: document bytes for org ${orgId} could not be deleted: ${message}`, { document_store: message });
    }
  } else {
    documentBytes = { status: "store_not_configured" };
    logger.warn(`[org-deletion] org ${orgId}: document store not configured — no stored bytes to delete`);
  }

  // The ONE raw-SQL site in the erasure: each predicate is built above from
  // catalogue names and the integer org id (tenantKeyMatch), never from input.
  // Everything downstream — the sweep's DELETEs and the edge statements — is
  // composed from these with Drizzle's identifiers and bound parameters.
  const predicateByTable = new Map(tables.map((t) => [t.table, sql.raw(t.predicate)]));
  const deletedRowsByTable: Record<string, number> = {};
  const detachedRowsByEdge: Record<string, number> = {};

  // The rows the tenant-key sweep cannot reach (see the header). Read from the
  // catalogue now, so a table added yesterday is in the population today.
  const population: EdgeInPopulation[] = blockingEdgePopulation(
    { edges: await blockingForeignKeys(), sweptTables: new Set(predicateByTable.keys()), tenantKeyColumns: TENANT_KEY_COLUMNS },
    ERASURE_EDGE_DECISIONS,
  );
  const edgeCtx: SqlContext = { orgId, tenantPredicateByTable: predicateByTable, population };
  /** One unit of work per pass: a decided edge (deepest first), then each tenant table. */
  interface Unit { id: string; reportAs: string; run: () => Promise<void> }
  const units = new Map<string, Unit>();
  for (const edge of population) {
    const statements = edgeStatements(edge, edgeCtx);
    if (statements.length === 0) continue; // retain / undecided: counted and reported below
    const key = edgeKey(edge);
    units.set(`edge:${key}`, {
      id: `edge:${key}`,
      reportAs: edge.child,
      // Steps run in their written order and all of them are idempotent, so a
      // unit that fails part-way is simply run again from its first step.
      run: async () => {
        for (const st of statements) {
          const res = await db.execute(st.query);
          const count = (res as { rowCount?: number }).rowCount ?? 0;
          if (st.kind === "delete") deletedRowsByTable[edge.child] = (deletedRowsByTable[edge.child] ?? 0) + count;
          else detachedRowsByEdge[key] = (detachedRowsByEdge[key] ?? 0) + count;
        }
      },
    });
  }
  for (const t of tables) {
    units.set(t.table, {
      id: t.table,
      reportAs: t.table,
      run: async () => {
        const res = await db.execute(sql`DELETE FROM ${sql.identifier(t.table)} WHERE ${predicateByTable.get(t.table)!}`);
        const count = (res as { rowCount?: number }).rowCount ?? 0;
        deletedRowsByTable[t.table] = (deletedRowsByTable[t.table] ?? 0) + count;
      },
    });
  }
  const remaining = new Set(units.keys());
  /** Non-FK DELETE failures: never retried, never swallowed. */
  const failures: Record<string, string> = {};
  /** The last FK error per still-blocked table, so a residual carries its reason. */
  const blockedBy: Record<string, string> = {};
  let passes = 0;

  // Multi-pass: each pass attempts every remaining table; FK-blocked deletes
  // stay for the next pass. Converges because every successful delete only
  // ever unblocks parents. Bail when a pass makes zero progress.
  while (remaining.size > 0 && passes < 12) {
    passes++;
    let progressed = false;
    for (const id of [...remaining]) {
      if (failures[id]) continue;
      try {
        await units.get(id)!.run();
        remaining.delete(id);
        delete blockedBy[id];
        progressed = true;
      } catch (err) {
        const message = dbErrorMessage(err);
        // FK-blocked (a child table still holds rows) — retry next pass.
        // Anything else cannot succeed by retrying: record it, loudly.
        if (isForeignKeyViolation(err)) blockedBy[id] = message;
        else failures[id] = message;
      }
    }
    if (!progressed) break;
  }

  if (Object.keys(failures).length > 0) {
    logger.error(
      `[org-deletion] erasure for org ${orgId} STOPPED — ${Object.keys(failures).length} table(s) could not be deleted; the organizations row is kept so the erasure can be re-run`,
      undefined,
      { metadata: { failures, deletedRowsByTable } },
    );
    throw new OrgErasureError(
      `deleteOrganization: ${Object.keys(failures).length} table(s) failed with a non-FK error (${Object.keys(failures).join(", ")}); the organizations row was NOT deleted`,
      failures,
    );
  }

  // Detach the retained financial spine (declared SET NULL, but assert it —
  // an FK left RESTRICT would otherwise block the org-row delete).
  try {
    await db.execute(sql`UPDATE financial_ledger SET organization_id = NULL WHERE organization_id = ${orgId}`);
  } catch (err) {
    // Tolerated ONLY when the table or column does not exist (a minimal
    // install); any other failure leaves the ledger attached — stop loudly.
    const code = (err as { code?: string; cause?: { code?: string } } | null)?.code ?? (err as { cause?: { code?: string } } | null)?.cause?.code;
    if (code !== "42P01" && code !== "42703") {
      const message = err instanceof Error ? err.message : String(err);
      throw new OrgErasureError(`deleteOrganization: could not detach financial_ledger for org ${orgId}: ${message}`, { financial_ledger: message });
    }
  }

  // What is left, by the table a person would look in. A unit that never got
  // through keeps the database's own reason.
  const residualReasons: Record<string, string> = {};
  for (const id of remaining) {
    const table = units.get(id)!.reportAs;
    residualReasons[table] = residualReasons[table] ?? blockedBy[id] ?? "unknown";
  }
  // Edges this run did not act on: kept by decision, or not decided at all.
  // Counted BEFORE the org row is tried, so the reason is the written one and
  // not just the foreign-key error it causes one level up.
  for (const edge of population) {
    const kept = edge.decision === null || edge.decision.steps.some((st) => st.do === "retain");
    if (!kept) continue;
    const key = edgeKey(edge);
    let n: number;
    try {
      const countQuery = edgeCountQuery(edge, edgeCtx);
      if (!countQuery) continue; // nothing ties this table's rows to the org
      const res = await db.execute<{ n: number }>(countQuery);
      n = Number(((res as { rows?: Array<{ n: number }> }).rows ?? [])[0]?.n ?? 0);
    } catch (err) {
      residualReasons[edge.child] = `rows through ${key} could not be counted: ${dbErrorMessage(err)}`;
      continue;
    }
    if (n === 0) continue;
    residualReasons[edge.child] = edge.decision
      ? `${n} row(s) kept by decision (${key}): ${edge.decision.why}`
      : `${n} row(s) held through ${key}, an edge with no erasure decision — add one to orgErasureEdges.ts`;
  }

  // The org's own people could still sign in while the sweep ran. If a
  // checkout finished in that time it re-attached a subscription to the row:
  // end that one too, or stop with the org row kept.
  const againRes = await db.execute<OrgBillingRow>(sql`
    SELECT stripe_customer_id, stripe_subscription_id, subscription_status FROM organizations WHERE id = ${orgId}
  `);
  const again = ((againRes as { rows?: OrgBillingRow[] }).rows ?? [])[0];
  if (again && (again.stripe_subscription_id || (again.stripe_customer_id ?? null) !== (orgRow.stripe_customer_id ?? null))) {
    try {
      billing = mergeEndedBilling(billing, await endBillingBeforeErasure(orgId, again, opts.actorUserId ?? null));
    } catch (err) {
      if (err instanceof OrgErasureBillingError) err.dataAlreadyDeleted = true;
      throw err;
    }
  }

  let orgRowDeleted = false;
  let orgRowBlockedBy: string | null = null;
  try {
    const res = await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
    orgRowDeleted = ((res as { rowCount?: number }).rowCount ?? 0) > 0;
    if (!orgRowDeleted) orgRowBlockedBy = "the organizations row was not found at the final step";
  } catch (err) {
    orgRowBlockedBy = dbErrorMessage(err);
    logger.error(`[org-deletion] org row delete blocked for org ${orgId}`, err instanceof Error ? err : undefined);
  }

  const residualTables = Object.keys(residualReasons).sort();
  const result: OrgDeletionResult = {
    orgId,
    deletedRowsByTable,
    residualTables,
    residualReasons,
    orgRowDeleted,
    orgRowBlockedBy,
    detachedRowsByEdge,
    passes,
    documentBytes,
    billing,
    operatorFollowUps: billingFollowUps(billing),
  };

  logger.info(`[org-deletion] org ${orgId} deletion completed`, {
    metadata: {
      orgRowDeleted,
      passes,
      documentBytes,
      tablesCleared: Object.keys(deletedRowsByTable).length,
      rowsDeleted: Object.values(deletedRowsByTable).reduce((a, b) => a + b, 0),
      residualTables,
    },
  });
  if (residualTables.length > 0 || !orgRowDeleted) {
    logger.error(
      `[org-deletion] INCOMPLETE erasure for org ${orgId} — residuals must be resolved manually`,
      undefined,
      { metadata: { residualTables, residualReasons, orgRowDeleted, orgRowBlockedBy } },
    );
  }

  return result;
}
