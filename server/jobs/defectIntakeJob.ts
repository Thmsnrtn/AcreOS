/**
 * Defect intake job (S5 of the self-operating program) — recurring
 * production failures become founder decision cards, with nobody in the loop.
 *
 * Reads failure signals the product ALREADY records, hands them to the pure
 * planner in shared/decisions/defectIntake.ts, and files or refreshes cards
 * in the existing decisions inbox (the Decisions door). No new table, no new
 * route, no send, no page, no spend.
 *
 * Signals read (the population is pinned by
 * tests/unit/defectIntakeSignalPopulation.test.ts, which derives this file's
 * read set from its `.from(<table>)` calls — every failure-shaped table is
 * either read here or in that test's reasoned exclusion list):
 *   job_health_logs        status failed | timeout   (withJobLock, every failure)
 *   job_runs               status failure | timeout  (scheduleSelfRescheduling)
 *   api_telemetry_samples  count_5xx > 0             (per-route flush windows)
 *
 * Every card goes through decisionsInboxService.createDirectDecisionCard, so
 * it is founder-global, passes the interrupt arbiter as Class B, and carries
 * actionPayload null: answering it records a ruling and executes nothing.
 */
import { and, desc, eq, gt, gte, inArray, isNull } from "drizzle-orm";
import { db } from "../db";
import {
  apiTelemetrySamples,
  decisionsInboxItems,
  jobHealthLogs,
  jobRuns,
} from "@shared/schema";
import {
  DEFECT_INTAKE_ITEM_TYPE,
  DEFECT_INTAKE_WINDOW_MS,
  planDefectIntake,
  type DefectIntakeAction,
  type DefectIntakeCard,
  type JobFailureRecord,
  type PriorIntakeCard,
  type Route5xxRecord,
} from "@shared/decisions/defectIntake";
import { JOB_ROSTER } from "./jobRegistry";
import { clock } from "../utils/clock";
import { logger, redactPII } from "../utils/logger";
import { redactCredentials } from "../utils/redactCredentials";

/** Per-source row cap per run. A source at the cap is logged, never silently truncated. */
const DEFECT_SIGNAL_READ_CAP = 5000;

/** Failure statuses, per table. job_health_logs says "failed", job_runs says "failure". */
const JOB_HEALTH_FAILURE_STATUSES = ["failed", "timeout"];
const JOB_RUNS_FAILURE_STATUSES = ["failure", "timeout"];

/** Secrets first (credential shapes, URL bearer tokens), then personal data. */
function redactFailureText(text: string): string {
  return redactCredentials(redactPII(text));
}

export interface DefectSignals {
  jobFailures: JobFailureRecord[];
  route5xx: Route5xxRecord[];
  cappedSources: string[];
}

async function readDefectSignals(now: Date): Promise<DefectSignals> {
  const since = new Date(now.getTime() - DEFECT_INTAKE_WINDOW_MS);
  const [health, runs, routes] = await Promise.all([
    db
      .select({ jobName: jobHealthLogs.jobName, at: jobHealthLogs.runStartedAt, errorMessage: jobHealthLogs.errorMessage })
      .from(jobHealthLogs)
      .where(and(gte(jobHealthLogs.runStartedAt, since), inArray(jobHealthLogs.status, JOB_HEALTH_FAILURE_STATUSES)))
      .orderBy(desc(jobHealthLogs.runStartedAt))
      .limit(DEFECT_SIGNAL_READ_CAP),
    db
      .select({ jobName: jobRuns.jobName, at: jobRuns.startedAt, errorMessage: jobRuns.errorMessage })
      .from(jobRuns)
      .where(and(gte(jobRuns.startedAt, since), inArray(jobRuns.status, JOB_RUNS_FAILURE_STATUSES)))
      .orderBy(desc(jobRuns.startedAt))
      .limit(DEFECT_SIGNAL_READ_CAP),
    db
      .select({
        route: apiTelemetrySamples.route,
        windowStart: apiTelemetrySamples.windowStart,
        windowEnd: apiTelemetrySamples.windowEnd,
        count2xx: apiTelemetrySamples.count2xx,
        count4xx: apiTelemetrySamples.count4xx,
        count5xx: apiTelemetrySamples.count5xx,
      })
      .from(apiTelemetrySamples)
      .where(and(gte(apiTelemetrySamples.windowEnd, since), gt(apiTelemetrySamples.count5xx, 0)))
      .orderBy(desc(apiTelemetrySamples.windowEnd))
      .limit(DEFECT_SIGNAL_READ_CAP),
  ]);
  const cappedSources: string[] = [];
  if (health.length >= DEFECT_SIGNAL_READ_CAP) cappedSources.push("job_health_logs");
  if (runs.length >= DEFECT_SIGNAL_READ_CAP) cappedSources.push("job_runs");
  if (routes.length >= DEFECT_SIGNAL_READ_CAP) cappedSources.push("api_telemetry_samples");
  return {
    jobFailures: [
      ...health.map((r) => ({ source: "job_health_logs" as const, jobName: r.jobName, at: r.at, errorMessage: r.errorMessage })),
      ...runs.map((r) => ({ source: "job_runs" as const, jobName: r.jobName, at: r.at, errorMessage: r.errorMessage })),
    ],
    route5xx: routes.map((r) => ({
      route: r.route,
      windowStart: r.windowStart,
      windowEnd: r.windowEnd,
      count5xx: r.count5xx,
      totalRequests: r.count2xx + r.count4xx + r.count5xx,
    })),
    cappedSources,
  };
}

function asDate(v: unknown): Date | null {
  if (v instanceof Date) return v;
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? new Date(ms) : null;
  }
  return null;
}

/** Every defect-intake card ever filed (founder-global lane), newest first. */
async function readPriorIntakeCards(): Promise<PriorIntakeCard[]> {
  const rows = await db
    .select({
      id: decisionsInboxItems.id,
      status: decisionsInboxItems.status,
      resolvedAt: decisionsInboxItems.resolvedAt,
      updatedAt: decisionsInboxItems.updatedAt,
      contextBundle: decisionsInboxItems.contextBundle,
    })
    .from(decisionsInboxItems)
    .where(and(isNull(decisionsInboxItems.organizationId), eq(decisionsInboxItems.itemType, DEFECT_INTAKE_ITEM_TYPE)))
    .orderBy(desc(decisionsInboxItems.id))
    .limit(2000);
  const out: PriorIntakeCard[] = [];
  for (const r of rows) {
    const ev = (r.contextBundle as Record<string, any> | null)?.defectIntake;
    if (!ev || typeof ev.fingerprint !== "string") continue;
    out.push({
      itemId: r.id,
      fingerprint: ev.fingerprint,
      status: r.status,
      closedAt: r.resolvedAt ?? r.updatedAt ?? null,
      lastSeenAt: asDate(ev.lastSeenAt),
      count: typeof ev.count === "number" ? ev.count : null,
      previousItemId: typeof ev.previousItemId === "number" ? ev.previousItemId : null,
    });
  }
  return out;
}

/** Producer id in the inbox generator throttle. */
const DEFECT_INTAKE_PRODUCER = "defect_intake";

/**
 * The throttle input for a NEW card. Subject = the fingerprint; condition =
 * which closed card it follows ("first" when none), so a recurrence after the
 * founder answers is a changed condition and may file, while the same first
 * filing cannot be re-raised inside the cooldown. Standard class: at most
 * STANDARD_DAILY_CAP new defect cards a day, so an outage that fails every
 * job at once cannot flood the inbox — the rest file on later days, because
 * they are still recurring.
 */
function throttleInputFor(card: DefectIntakeCard) {
  return {
    producer: DEFECT_INTAKE_PRODUCER,
    subjectKey: card.evidence.fingerprint,
    conditionKey: card.evidence.previousItemId == null ? "first" : `after:${card.evidence.previousItemId}`,
    class: "standard" as const,
    label: card.subject,
  };
}

async function fileCard(card: DefectIntakeCard): Promise<FileOutcome> {
  const [{ decisionsInboxService }, { raiseIfAllowed }] = await Promise.all([
    import("../services/decisionsInbox"),
    import("../services/decisionsInboxThrottle"),
  ]);
  const out = await raiseIfAllowed(throttleInputFor(card), () =>
    decisionsInboxService.createDirectDecisionCard({
      itemType: card.itemType,
      riskLevel: card.riskLevel,
      urgencyScore: card.urgencyScore,
      sophieAnalysis: card.sophieAnalysis,
      recommendedAction: card.recommendedAction,
      recommendedActionLabel: card.recommendedActionLabel,
      subject: card.subject,
      options: card.options,
      context: { defectIntake: card.evidence },
    }),
  );
  if (!out.inserted || !out.result) return { outcome: "throttled", reason: out.verdict.reason };
  return out.result.created ? { outcome: "created", itemId: out.result.itemId } : { outcome: "already_open", itemId: out.result.itemId };
}

export type FileOutcome =
  | { outcome: "created"; itemId: number | null }
  | { outcome: "already_open"; itemId: number | null }
  | { outcome: "throttled"; reason: string };

async function refreshCard(itemId: number, card: DefectIntakeCard): Promise<boolean> {
  const { decisionsInboxService } = await import("../services/decisionsInbox");
  return decisionsInboxService.refreshOpenDirectCard(itemId, {
    sophieAnalysis: card.sophieAnalysis,
    context: { defectIntake: card.evidence },
  });
}

export interface DefectIntakeDeps {
  readSignals: (now: Date) => Promise<DefectSignals>;
  readPriorCards: () => Promise<PriorIntakeCard[]>;
  fileCard: (card: DefectIntakeCard) => Promise<FileOutcome>;
  refreshCard: (itemId: number, card: DefectIntakeCard) => Promise<boolean>;
  knownJobNames: () => readonly string[];
}

const DEFAULT_DEPS: DefectIntakeDeps = {
  readSignals: readDefectSignals,
  readPriorCards: readPriorIntakeCards,
  fileCard,
  refreshCard,
  knownJobNames: () => JOB_ROSTER.map((e) => e.name),
};

export interface DefectIntakeResult {
  filed: number;
  refreshed: number;
  /** A file attempt that found an open card with the same subject (createDirectDecisionCard's own dedupe). */
  alreadyOpen: number;
  /** New cards the inbox throttle held back (daily cap / cooldown); they file on a later run if still recurring. */
  throttled: number;
  failed: number;
  /** Failure rows whose name is not a roster job (probes, shadow rows, operator markers). */
  nonJobFailureRows: number;
  cappedSources: string[];
  actions: DefectIntakeAction[];
}

export async function runDefectIntake(
  opts: { now?: Date; deps?: Partial<DefectIntakeDeps> } = {},
): Promise<DefectIntakeResult> {
  const deps: DefectIntakeDeps = { ...DEFAULT_DEPS, ...(opts.deps ?? {}) };
  const now = opts.now ?? clock.now();
  const [signals, priorCards] = await Promise.all([deps.readSignals(now), deps.readPriorCards()]);
  const knownJobNames = deps.knownJobNames();
  const known = new Set(knownJobNames);

  const actions = planDefectIntake({
    jobFailures: signals.jobFailures,
    route5xx: signals.route5xx,
    priorCards,
    now,
    redact: redactFailureText,
    knownJobNames,
  });

  const result: DefectIntakeResult = {
    filed: 0,
    refreshed: 0,
    alreadyOpen: 0,
    throttled: 0,
    failed: 0,
    nonJobFailureRows: signals.jobFailures.filter((r) => !known.has(r.jobName)).length,
    cappedSources: signals.cappedSources,
    actions,
  };

  // Refreshes first (they never touch the throttle), then new cards worst-first,
  // so the daily cap admits the most frequent failures.
  const ordered = [...actions].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "refresh" ? -1 : 1;
    return b.card.evidence.count - a.card.evidence.count;
  });
  for (const action of ordered) {
    try {
      if (action.kind === "file") {
        const r = await deps.fileCard(action.card);
        if (r.outcome === "created") result.filed += 1;
        else if (r.outcome === "already_open") result.alreadyOpen += 1;
        else result.throttled += 1;
      } else {
        if (await deps.refreshCard(action.itemId, action.card)) result.refreshed += 1;
      }
    } catch (err) {
      result.failed += 1;
      logger.error(
        "[defectIntake] could not write a card (retried next run)",
        err instanceof Error ? err : undefined,
        { metadata: { fingerprint: action.card.evidence.fingerprint, action: action.kind } },
      );
    }
  }

  if (result.cappedSources.length > 0) {
    logger.warn("[defectIntake] a signal source hit the per-run read cap; older rows in the window were not read", {
      metadata: { cappedSources: result.cappedSources, cap: DEFECT_SIGNAL_READ_CAP },
    });
  }
  logger.info("[defectIntake] run complete", {
    metadata: {
      filed: result.filed,
      refreshed: result.refreshed,
      alreadyOpen: result.alreadyOpen,
      throttled: result.throttled,
      failed: result.failed,
      nonJobFailureRows: result.nonJobFailureRows,
    },
  });
  return result;
}
