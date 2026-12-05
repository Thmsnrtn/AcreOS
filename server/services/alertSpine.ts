/**
 * alertSpine.ts — THE one alert policy layer (elevation blueprint Tier 1D).
 *
 * Before this file the platform had FOUR disconnected alert nervous systems:
 *
 *   1. notifyOnCall (services/oncall.ts)              — P0/P1 founder page:
 *      VAPID push + email + ack-deadline timer. Written by deadmanCheck,
 *      autonomousHealthMonitor, burnRateMonitor, the audit-chain verifier.
 *   2. sendSolenePage (services/solene/pagerService)  — ntfy.sh push to Tom's
 *      phone. Written by Solene's between-session loop + founder collab.
 *   3. findings (services/audit/domainAudit.ts)       — domain_audit_findings
 *      table behind the founder cockpit "is it green?" surface. Written by
 *      the domain detectors, deadman, burn-rate monitor.
 *   4. system_alerts (shared/schema.ts → systemAlerts) — /admin/alerts +
 *      per-org banners. Written by alerting.ts rules, externalStatusMonitor,
 *      reconciliation, a dozen jobs.
 *
 * The failure mode: a CRITICAL finding landed in a table nobody watches; a
 * reconciliation divergence wrote a system_alerts row and nothing else; a
 * vendor outage told customers but never the founder. This module makes the
 * four systems TRANSPORTS behind one policy:
 *
 *   severity "critical" → page (notifyOnCall + sendSolenePage — the deadman's
 *                         throttled repage channel, hoisted here) + findings
 *                         row + system_alerts row
 *   severity "warning"  → findings row + system_alerts row (no page)
 *   severity "info"     → findings row only
 *
 * Dedupe: pages and system_alerts writes are suppressed per
 * (source, dedupeKey) within ALERT_DEDUPE_WINDOW_MS so a flapping check
 * pages once an hour, not 50 times. The window is DURABLE: each fire is an
 * atomic claim on an `operational_state` row (namespace `alert_spine`), so
 * it survives a restart and is shared by every process (web + worker, and
 * every machine) instead of each one keeping its own. An in-process map
 * sits in front of the claim as a fast path and as the fallback: if the
 * database cannot answer (error, timeout, unrecognised reply) the spine
 * falls back to the in-process window and FIRES — a database outage may
 * cost a duplicate page, never a missed one. Findings always pass through —
 * recordFinding upserts on (detector, dedupe_key) natively, so re-fires bump
 * last_seen_at instead of duplicating.
 *
 * The headline 1D fix: recordFinding(severity:"critical") now routes back
 * through pageCriticalThrottled (see domainAudit.ts), so a critical finding
 * raised ANYWHERE actually pages instead of rotting in a table.
 */

import { db } from "../db";
import { systemAlerts } from "@shared/schema";
import type { DomainAuditDomain, DomainAuditSeverity } from "@shared/schema";
import { logger } from "../utils/logger";
import { notifyOnCall, type OnCallSeverity } from "./oncall";
import { sendSolenePage } from "./solene/pagerService";
import { recordFinding } from "./audit/domainAudit";
import { clock } from "../utils/clock";
import { claimOpStateWindow, pruneOpStateWindows } from "./operationalState";

export type AlertSpineSeverity = "critical" | "warning" | "info";

/** Mirror of the deadman's REPAGE_THROTTLE_MS — one page per key per hour. */
export const ALERT_DEDUPE_WINDOW_MS = 60 * 60 * 1000;

// Per-(source:dedupeKey) last-fired timestamps — the in-process FRONT of the
// durable window (see claimDedupeWindow). Alone it would reset on every
// restart and be private to one process; it is the fast path and the
// database-down fallback, not the record.
const _lastPagedAt = new Map<string, number>();
const _lastSystemAlertAt = new Map<string, number>();

function pruneMap(map: Map<string, number>, now: number): void {
  if (map.size < 2000) return;
  for (const [k, t] of map) {
    if (now - t > ALERT_DEDUPE_WINDOW_MS) map.delete(k);
  }
}

/**
 * How long the spine waits for the durable claim before firing anyway. The
 * page goes out BEFORE anything else so a dying database cannot suppress
 * the page about itself; a database that hangs instead of failing must not
 * get to hold it either.
 */
const DURABLE_CLAIM_TIMEOUT_MS = 3_000;

type DedupeChannel = "page" | "system_alert";

const CHANNEL_MAP: Record<DedupeChannel, Map<string, number>> = {
  page: _lastPagedAt,
  system_alert: _lastSystemAlertAt,
};

/** The operational_state key for one channel's window on one condition. */
function alertSpineStateKey(channel: DedupeChannel, key: string): string {
  return `alert_spine.${channel}.${key}`;
}

let _lastDurablePruneAt = 0;

/**
 * Decide whether `channel` may fire for `key` now, and take the window if so.
 *
 *   1. in-process window says "fired recently"  → suppressed, no query.
 *   2. otherwise stamp the in-process window (synchronously, so a re-entrant
 *      or concurrent call in this process is already suppressed) and ask the
 *      database for the durable claim.
 *   3. the database says another process / an earlier life of this one holds
 *      the window → suppressed; the in-process stamp is corrected to the
 *      stored time so both expire together.
 *   4. the database cannot answer → fire on the in-process window alone.
 *
 * @returns true when the caller should fire.
 */
async function claimDedupeWindow(
  channel: DedupeChannel,
  key: string,
  now: number,
): Promise<boolean> {
  const map = CHANNEL_MAP[channel];
  const last = map.get(key) ?? 0;
  if (now - last < ALERT_DEDUPE_WINDOW_MS) {
    return false;
  }
  map.set(key, now);
  pruneMap(map, now);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const claim = claimOpStateWindow(db, {
      namespace: "alert_spine",
      key: alertSpineStateKey(channel, key),
      nowMs: now,
      windowMs: ALERT_DEDUPE_WINDOW_MS,
      description: "Alert spine dedupe window — epoch ms of the last fire.",
      updatedBy: "alertSpine",
    });
    // A claim that loses the race below still settles later; swallow its
    // rejection so it cannot surface as an unhandled one.
    claim.catch(() => undefined);
    const verdict = await Promise.race([
      claim,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), DURABLE_CLAIM_TIMEOUT_MS);
      }),
    ]);
    if (verdict === "timeout" || verdict === null) {
      logger.warn("[alertSpine] durable dedupe window unavailable — using the in-process window", {
        metadata: { channel, key, reason: verdict === "timeout" ? "timeout" : "unrecognised reply" },
      });
      return true;
    }
    if (!verdict.claimed) {
      if (verdict.priorMs != null && verdict.priorMs <= now) {
        map.set(key, verdict.priorMs);
      }
      return false;
    }
    if (now - _lastDurablePruneAt >= ALERT_DEDUPE_WINDOW_MS) {
      _lastDurablePruneAt = now;
      pruneOpStateWindows(db, {
        namespace: "alert_spine",
        nowMs: now,
        windowMs: ALERT_DEDUPE_WINDOW_MS,
      }).catch((err) => {
        logger.warn("[alertSpine] durable dedupe prune failed", {
          metadata: { error: String(err) },
        });
      });
    }
    return true;
  } catch (err) {
    logger.warn("[alertSpine] durable dedupe window unavailable — using the in-process window", {
      metadata: { channel, key, reason: String(err) },
    });
    return true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Test hook — clears the in-process dedupe windows. This is exactly what a
 * process restart does to them; the durable rows are untouched.
 */
export function __resetAlertSpineForTests(): void {
  _lastPagedAt.clear();
  _lastSystemAlertAt.clear();
  _lastDurablePruneAt = 0;
}

/**
 * Seed the in-process page-throttle window from an externally persisted
 * timestamp (Tier 1H). The spine's own window is durable now, so this is no
 * longer what carries the throttle across a restart; it remains for callers
 * that keep their own last-paged-at (the deadman's deadman_page_state) and
 * still suppresses a page when the spine's durable claim cannot be reached.
 * Only ever moves the window FORWARD — a stale
 * persisted row can never un-throttle a page the live window already stamped.
 */
export function seedPageThrottle(
  source: string,
  dedupeKey: string,
  lastPagedAtMs: number,
): void {
  const key = `${source}:${dedupeKey}`;
  const existing = _lastPagedAt.get(key) ?? 0;
  if (lastPagedAtMs > existing) {
    _lastPagedAt.set(key, lastPagedAtMs);
  }
}

export interface PageCriticalInput {
  /** Detector / subsystem id — half of the dedupe key. */
  source: string;
  title: string;
  detail: string;
  /** Stable identity for THIS condition within the source. */
  dedupeKey: string;
  /** P0 (page-now, 15m ack) or P1 (urgent, 60m ack). Default P0. */
  priority?: OnCallSeverity;
  metadata?: Record<string, unknown>;
}

/**
 * The throttled critical-page channel (the deadman's repage discipline,
 * generalized). Fans out to BOTH page transports — notifyOnCall (VAPID push +
 * email + ack-timer) and sendSolenePage (ntfy) — best-effort and independent.
 *
 * @returns true if a page was actually dispatched, false if throttled.
 */
export async function pageCriticalThrottled(
  input: PageCriticalInput,
): Promise<boolean> {
  const key = `${input.source}:${input.dedupeKey}`;
  const now = clock.nowMs();
  if (!(await claimDedupeWindow("page", key, now))) {
    return false;
  }

  // Transport A: notifyOnCall — push + email + ack-deadline timer.
  try {
    await notifyOnCall(input.priority ?? "P0", input.title, input.detail, {
      source: input.source,
      dedupeKey: input.dedupeKey,
      ...(input.metadata ?? {}),
    });
  } catch (err) {
    logger.error(
      "[alertSpine] notifyOnCall transport failed",
      err instanceof Error ? err : undefined,
      { metadata: { source: input.source, dedupeKey: input.dedupeKey } },
    );
  }

  // Transport B: Solene ntfy page (never throws by contract).
  try {
    await sendSolenePage({
      severity: "critical",
      subject: input.title,
      body: input.detail,
    });
  } catch (err) {
    logger.error(
      "[alertSpine] sendSolenePage transport failed",
      err instanceof Error ? err : undefined,
      { metadata: { source: input.source, dedupeKey: input.dedupeKey } },
    );
  }

  return true;
}

export interface RaiseAlertInput {
  severity: AlertSpineSeverity;
  /** Detector / subsystem id. Becomes the findings `detector` column. */
  source: string;
  title: string;
  detail: string;
  /**
   * Stable identity for THIS condition within the source — the same condition
   * must produce the same dedupeKey on every run (findings upsert on it; the
   * page + system_alerts windows key on it).
   */
  dedupeKey: string;
  /** Founder-cockpit domain for the finding. Default "reliability". */
  domain?: DomainAuditDomain;
  /** The SLO / charter rule this violates. Findings require one. */
  citedReason?: string;
  subjectRef?: string | null;
  metadata?: Record<string, unknown>;
  /** Optional org context for the system_alerts row (platform alerts: null). */
  organizationId?: number | null;
  /** system_alerts type/alert_type. Default = source. */
  alertType?: string;
  /** Page priority when severity is "critical". Default P0. */
  pagePriority?: OnCallSeverity;
}

export interface RaiseAlertResult {
  paged: boolean;
  findingRecorded: boolean;
  systemAlertWritten: boolean;
}

const SEVERITY_TO_FINDING: Record<AlertSpineSeverity, DomainAuditSeverity> = {
  critical: "critical",
  warning: "warn",
  info: "info",
};

/**
 * Raise an alert through the ONE policy layer. Every step is best-effort and
 * independent — a DB outage must never suppress the page, and a page failure
 * must never suppress the durable finding.
 */
export async function raiseAlert(
  input: RaiseAlertInput,
): Promise<RaiseAlertResult> {
  const result: RaiseAlertResult = {
    paged: false,
    findingRecorded: false,
    systemAlertWritten: false,
  };
  const key = `${input.source}:${input.dedupeKey}`;

  // ── Policy step 1: critical pages (throttled) ─────────────────────────────
  // Page FIRST so a dying database can't suppress the page about itself.
  if (input.severity === "critical") {
    try {
      result.paged = await pageCriticalThrottled({
        source: input.source,
        title: input.title,
        detail: input.detail,
        dedupeKey: input.dedupeKey,
        priority: input.pagePriority,
        metadata: input.metadata,
      });
    } catch (err) {
      logger.error(
        "[alertSpine] page step failed",
        err instanceof Error ? err : undefined,
        { metadata: { key } },
      );
    }
  }

  // ── Policy step 2: every severity gets a durable finding ─────────────────
  // recordFinding upserts on (detector, dedupe_key), so re-fires are free.
  // (recordFinding itself re-routes critical findings into
  // pageCriticalThrottled; the window we just stamped suppresses the double.)
  try {
    await recordFinding({
      domain: input.domain ?? "reliability",
      detector: input.source,
      severity: SEVERITY_TO_FINDING[input.severity],
      title: input.title,
      detail: input.detail,
      citedReason:
        input.citedReason ?? "Raised through the alert spine (Tier 1D policy).",
      dedupeKey: input.dedupeKey,
      subjectRef: input.subjectRef ?? null,
      metadata: input.metadata,
    });
    result.findingRecorded = true;
  } catch (err) {
    logger.error(
      "[alertSpine] recordFinding transport failed",
      err instanceof Error ? err : undefined,
      { metadata: { key } },
    );
  }

  // ── Policy step 3: warning + critical also land in system_alerts ─────────
  // (windowed so a flapping check doesn't spam /admin/alerts either).
  if (input.severity === "critical" || input.severity === "warning") {
    const now = clock.nowMs();
    if (await claimDedupeWindow("system_alert", key, now)) {
      try {
        await db.insert(systemAlerts).values({
          type: input.alertType ?? input.source,
          alertType: input.alertType ?? input.source,
          severity: input.severity,
          title: input.title,
          message: input.detail,
          organizationId: input.organizationId ?? null,
          metadata: {
            source: input.source,
            dedupeKey: input.dedupeKey,
            ...(input.metadata ?? {}),
          },
        });
        result.systemAlertWritten = true;
      } catch (err) {
        logger.error(
          "[alertSpine] system_alerts transport failed",
          err instanceof Error ? err : undefined,
          { metadata: { key } },
        );
      }
    }
  }

  logger.info(`[alertSpine] ${input.severity} alert raised: ${input.title}`, {
    metadata: {
      source: input.source,
      dedupeKey: input.dedupeKey,
      paged: result.paged,
      findingRecorded: result.findingRecorded,
      systemAlertWritten: result.systemAlertWritten,
    },
  });

  return result;
}
