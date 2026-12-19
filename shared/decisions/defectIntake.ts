/**
 * Defect intake — production failure signals become founder decision cards.
 *
 * WHY
 * ---
 * When something breaks in production the signal is already RECORDED: a job
 * that throws leaves a `job_health_logs` row (withJobLock) and, if it runs on
 * the self-rescheduling scheduler, a `job_runs` row; a route that answers 5xx
 * is counted in `api_telemetry_samples`. Before this module, nothing turned a
 * RECURRING failure into work: the rows waited for a person to notice, and in
 * a business with no employees nobody does. This module is the noticing.
 *
 * WHAT IT IS
 * ----------
 * The pure half: fingerprinting, the recurrence threshold, the open/closed
 * card decision, the evidence and the card text. No I/O, no clock, no
 * database. The reads and writes live in server/jobs/defectIntakeJob.ts.
 *
 * THE RULES (each pinned by tests/unit/defectIntakeClassifier.test.ts)
 * --------------------------------------------------------------------
 *  - Fingerprint = signal kind + subject (job name, or route key). It never
 *    contains a count, a time or error text, so the same failure always maps
 *    to the same card.
 *  - Threshold: a job must fail JOB_FAILURE_THRESHOLD times inside the window;
 *    a route must return ROUTE_5XX_THRESHOLD 5xx responses spread across at
 *    least ROUTE_5XX_MIN_WINDOWS telemetry flush windows. One blip is not a
 *    defect; a recurrence is.
 *  - One card per fingerprint. An OPEN card (pending or deferred) is refreshed
 *    with the new count and last-seen time, never duplicated.
 *  - A CLOSED card (the founder answered it) is never reopened. Only failures
 *    recorded AFTER it closed count toward a new card, and the new card links
 *    back to the closed one. Reopening would overwrite the founder's recorded
 *    ruling and its outcome-ledger history; filing fresh keeps both.
 *  - Evidence carries what was observed, never a diagnosis and never a fix.
 *    Error text passes through the caller's redactor and is truncated.
 *  - The card has NO executable recommendation: no action payload, and its
 *    options carry no `action`. Answering it records the founder's call and
 *    nothing else, so no default-apply or auto-execute path can act on it.
 */

export const DEFECT_INTAKE_ITEM_TYPE = "defect_intake";

/** How far back the intake looks. 72h so a daily job that fails three days running is caught. */
export const DEFECT_INTAKE_WINDOW_MS = 72 * 60 * 60 * 1000;

/**
 * Failures of one job inside the window before a card is filed. Three, not one:
 * a single throw is often a transient (a deploy restart, a provider blip), and
 * the existing pager (autonomousHealthMonitor, 2 in 4h) already covers the
 * urgent case. Three in 72h reads as "this keeps happening" for an hourly job
 * within hours and for a daily job within three days.
 */
const JOB_FAILURE_THRESHOLD = 3;

/** 5xx responses on one route inside the window before a card is filed. */
const ROUTE_5XX_THRESHOLD = 5;
/**
 * ...spread across at least this many telemetry flush windows, so one burst
 * (one client retrying in a loop inside a single flush) is not read as a
 * recurring failure.
 */
const ROUTE_5XX_MIN_WINDOWS = 2;

/** Sample error text is cut to this many characters after redaction. */
const SAMPLE_ERROR_MAX_CHARS = 300;

export type DefectSignalKind = "job_failure" | "route_5xx";

/** Statuses a decision card is still open in (createDirectDecisionCard's own dedupe set). */
const OPEN_CARD_STATUSES: readonly string[] = ["pending", "deferred"];

export interface JobFailureRecord {
  source: "job_health_logs" | "job_runs";
  jobName: string;
  at: Date;
  errorMessage: string | null;
}

export interface Route5xxRecord {
  route: string;
  windowStart: Date;
  windowEnd: Date;
  count5xx: number;
  totalRequests: number;
}

export interface PriorIntakeCard {
  itemId: number;
  fingerprint: string;
  status: string;
  /** When the card closed (resolvedAt, else updatedAt). Ignored for open cards. */
  closedAt: Date | null;
  /** The last-seen time the card's evidence already carries (open cards). */
  lastSeenAt: Date | null;
  /** The count the card's evidence already carries (open cards). */
  count: number | null;
  /** The closed card this one was filed to follow, if any. */
  previousItemId: number | null;
}

export interface DefectEvidence {
  kind: DefectSignalKind;
  subject: string;
  fingerprint: string;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Failures (jobs) or 5xx responses (routes) counted since `countedSince`. */
  count: number;
  /** What `count` counts, in words — no unit is left for the reader to guess. */
  countBasis: string;
  countedSince: string;
  threshold: number;
  /** Redacted, truncated most-recent error text; null when the signal records none. */
  sampleError: string | null;
  sources: string[];
  /** Routes only: all responses on the route in the windows that had a 5xx. */
  totalRequests?: number;
  /** Routes only: telemetry flush windows that recorded a 5xx. */
  distinctWindows?: number;
  /** The closed card this one follows, when the failure came back after an answer. */
  previousItemId: number | null;
  /** Never true: a defect-intake card can never be applied or executed. */
  executableRecommendation: false;
}

export interface DefectIntakeOption {
  key: string;
  label: string;
}

export interface DefectIntakeCard {
  itemType: typeof DEFECT_INTAKE_ITEM_TYPE;
  subject: string;
  riskLevel: "medium";
  urgencyScore: number;
  sophieAnalysis: string;
  recommendedAction: string;
  recommendedActionLabel: string;
  options: DefectIntakeOption[];
  /** Always null: nothing is executable. */
  actionPayload: null;
  evidence: DefectEvidence;
}

export type DefectIntakeAction =
  | { kind: "file"; card: DefectIntakeCard }
  | { kind: "refresh"; itemId: number; card: DefectIntakeCard };

export interface PlanInput {
  jobFailures: JobFailureRecord[];
  route5xx: Route5xxRecord[];
  priorCards: PriorIntakeCard[];
  now: Date;
  /** Required, so no caller can skip it: masks secrets and personal data in free text. */
  redact: (text: string) => string;
  /**
   * The scheduled jobs that exist (JOB_ROSTER names). job_health_logs also
   * carries rows that are not jobs — the ops watch's provider probes
   * (`email_send`, `ops_probe:*`, already one incident per outage), shadow
   * measurements (`trustSeamShadow:*`), operator markers (`manual:*`,
   * `restart:*`). Only a roster job's failure is a failing job.
   */
  knownJobNames: readonly string[];
}

/** Stable identity of a failure: kind + subject. No count, time or error text. */
export function fingerprintOf(kind: DefectSignalKind, subject: string): string {
  return `${kind}:${subject.trim().replace(/\s+/g, " ")}`;
}

function sanitizeSampleError(raw: string | null, redact: (t: string) => string): string | null {
  if (raw == null) return null;
  const flat = redact(String(raw)).replace(/\s+/g, " ").trim();
  if (flat.length === 0) return null;
  return flat.length > SAMPLE_ERROR_MAX_CHARS ? `${flat.slice(0, SAMPLE_ERROR_MAX_CHARS)}… [truncated]` : flat;
}

function isOpen(status: string): boolean {
  return OPEN_CARD_STATUSES.includes(status);
}

/** The newest card per fingerprint (highest item id). */
function latestCardByFingerprint(cards: PriorIntakeCard[]): Map<string, PriorIntakeCard> {
  const out = new Map<string, PriorIntakeCard>();
  for (const c of cards) {
    const cur = out.get(c.fingerprint);
    if (!cur || c.itemId > cur.itemId) out.set(c.fingerprint, c);
  }
  return out;
}

interface Group {
  kind: DefectSignalKind;
  subject: string;
  fingerprint: string;
}

/**
 * Count floor for a fingerprint: the window start, or — when the newest card
 * for it is closed — the moment it closed, whichever is later. A failure the
 * founder already answered is never counted toward a new card.
 */
function countFloor(windowStart: Date, prior: PriorIntakeCard | undefined): Date {
  if (prior && !isOpen(prior.status) && prior.closedAt && prior.closedAt > windowStart) return prior.closedAt;
  return windowStart;
}

function jobEvidence(
  g: Group,
  rows: JobFailureRecord[],
  since: Date,
  redact: (t: string) => string,
): DefectEvidence | null {
  const counted = rows.filter((r) => r.at > since);
  if (counted.length === 0) return null;
  // One failure can leave a row in BOTH tables (a scheduler job whose body
  // throws through withJobLock). The larger per-table count is a lower bound
  // on distinct failures that never double-counts one.
  const perSource = new Map<string, number>();
  for (const r of counted) perSource.set(r.source, (perSource.get(r.source) ?? 0) + 1);
  const count = Math.max(...Array.from(perSource.values()));
  const sorted = [...counted].sort((a, b) => a.at.getTime() - b.at.getTime());
  const newestWithText = [...sorted].reverse().find((r) => r.errorMessage && r.errorMessage.trim().length > 0);
  return {
    kind: g.kind,
    subject: g.subject,
    fingerprint: g.fingerprint,
    firstSeenAt: sorted[0].at.toISOString(),
    lastSeenAt: sorted[sorted.length - 1].at.toISOString(),
    count,
    countBasis: "recorded failures of this job (the larger of its job_health_logs and job_runs counts, so one failure is never counted twice)",
    countedSince: since.toISOString(),
    threshold: JOB_FAILURE_THRESHOLD,
    sampleError: sanitizeSampleError(newestWithText?.errorMessage ?? null, redact),
    sources: Array.from(perSource.keys()).sort(),
    previousItemId: null,
    executableRecommendation: false,
  };
}

function routeEvidence(g: Group, rows: Route5xxRecord[], since: Date): DefectEvidence | null {
  const counted = rows.filter((r) => r.windowEnd > since && r.count5xx > 0);
  if (counted.length === 0) return null;
  const sorted = [...counted].sort((a, b) => a.windowStart.getTime() - b.windowStart.getTime());
  const count = counted.reduce((s, r) => s + r.count5xx, 0);
  const totalRequests = counted.reduce((s, r) => s + r.totalRequests, 0);
  const lastEnd = counted.reduce((m, r) => (r.windowEnd > m ? r.windowEnd : m), counted[0].windowEnd);
  return {
    kind: g.kind,
    subject: g.subject,
    fingerprint: g.fingerprint,
    firstSeenAt: sorted[0].windowStart.toISOString(),
    lastSeenAt: lastEnd.toISOString(),
    count,
    countBasis: "5xx responses on this route, summed over the telemetry windows that recorded one",
    countedSince: since.toISOString(),
    threshold: ROUTE_5XX_THRESHOLD,
    sampleError: null,
    sources: ["api_telemetry_samples"],
    totalRequests,
    distinctWindows: counted.length,
    previousItemId: null,
    executableRecommendation: false,
  };
}

function meetsThreshold(e: DefectEvidence): boolean {
  if (e.kind === "job_failure") return e.count >= JOB_FAILURE_THRESHOLD;
  return e.count >= ROUTE_5XX_THRESHOLD && (e.distinctWindows ?? 0) >= ROUTE_5XX_MIN_WINDOWS;
}

const KIND_LABEL: Record<DefectSignalKind, string> = {
  job_failure: "scheduled job",
  route_5xx: "API route",
};

/** The card text. States what was observed and nothing more. */
function buildDefectIntakeCard(e: DefectEvidence): DefectIntakeCard {
  const what =
    e.kind === "job_failure"
      ? `The scheduled job "${e.subject}" failed ${e.count} times between ${e.firstSeenAt} and ${e.lastSeenAt}.`
      : `The API route "${e.subject}" returned ${e.count} server errors (5xx) out of ${e.totalRequests ?? "an unrecorded number of"} requests across ${e.distinctWindows} telemetry windows, between ${e.firstSeenAt} and ${e.lastSeenAt}.`;
  const sample =
    e.sampleError != null
      ? ` Most recent error text (redacted): "${e.sampleError}".`
      : e.kind === "route_5xx"
        ? " The route telemetry records counts only; no error text is stored for it."
        : " No error text was recorded with these failures.";
  const follows = e.previousItemId != null ? ` It came back after you answered card #${e.previousItemId}.` : "";
  const sophieAnalysis =
    `Observed, not diagnosed: ${what}${sample}${follows} ` +
    `Filed because it crossed the intake threshold (${e.threshold}); the cause has not been investigated and nothing has been changed.`;
  return {
    itemType: DEFECT_INTAKE_ITEM_TYPE,
    subject: `Recurring production failure: ${KIND_LABEL[e.kind]} ${e.subject}`,
    riskLevel: "medium",
    urgencyScore: 55,
    sophieAnalysis,
    recommendedAction:
      "Read the evidence and decide whether this is a defect worth fixing. Answering records your call and nothing else; " +
      "if the same failure recurs after you answer, a new card is filed and links back to this one.",
    recommendedActionLabel: "Review failure",
    options: [
      { key: "seen", label: "Seen — I'll look into it" },
      { key: "not_a_defect", label: "Expected — not a defect" },
    ],
    actionPayload: null,
    evidence: e,
  };
}

/**
 * The whole decision: which fingerprints get a NEW card, which open cards are
 * refreshed. Pure and deterministic for a given input.
 */
export function planDefectIntake(input: PlanInput): DefectIntakeAction[] {
  const { now, redact } = input;
  const windowStart = new Date(now.getTime() - DEFECT_INTAKE_WINDOW_MS);
  const known = new Set(input.knownJobNames);
  const latest = latestCardByFingerprint(input.priorCards);

  const jobGroups = new Map<string, { g: Group; rows: JobFailureRecord[] }>();
  for (const r of input.jobFailures) {
    if (!known.has(r.jobName)) continue;
    if (r.at <= windowStart || r.at > now) continue;
    const subject = redact(r.jobName).trim();
    if (!subject) continue;
    const fp = fingerprintOf("job_failure", subject);
    const entry = jobGroups.get(fp) ?? { g: { kind: "job_failure" as const, subject, fingerprint: fp }, rows: [] };
    entry.rows.push(r);
    jobGroups.set(fp, entry);
  }

  const routeGroups = new Map<string, { g: Group; rows: Route5xxRecord[] }>();
  for (const r of input.route5xx) {
    if (r.count5xx <= 0) continue;
    if (r.windowEnd <= windowStart || r.windowStart > now) continue;
    const subject = redact(r.route).trim();
    if (!subject) continue;
    const fp = fingerprintOf("route_5xx", subject);
    const entry = routeGroups.get(fp) ?? { g: { kind: "route_5xx" as const, subject, fingerprint: fp }, rows: [] };
    entry.rows.push(r);
    routeGroups.set(fp, entry);
  }

  const actions: DefectIntakeAction[] = [];
  const decide = (fp: string, evidenceFor: (since: Date) => DefectEvidence | null) => {
    const prior = latest.get(fp);
    const since = countFloor(windowStart, prior);
    const e = evidenceFor(since);
    if (!e) return;
    if (prior && isOpen(prior.status)) {
      // Refresh only when something new was seen — never churn the row.
      const seenNew =
        prior.lastSeenAt == null ||
        new Date(e.lastSeenAt) > prior.lastSeenAt ||
        prior.count !== e.count;
      if (seenNew) {
        // Keep the link the card was filed with; a refresh never drops it.
        const kept: DefectEvidence = { ...e, previousItemId: prior.previousItemId };
        actions.push({ kind: "refresh", itemId: prior.itemId, card: buildDefectIntakeCard(kept) });
      }
      return;
    }
    if (!meetsThreshold(e)) return;
    const withLink: DefectEvidence = { ...e, previousItemId: prior ? prior.itemId : null };
    actions.push({ kind: "file", card: buildDefectIntakeCard(withLink) });
  };

  for (const [fp, { g, rows }] of Array.from(jobGroups.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    decide(fp, (since) => jobEvidence(g, rows, since, redact));
  }
  for (const [fp, { g, rows }] of Array.from(routeGroups.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    decide(fp, (since) => routeEvidence(g, rows, since));
  }
  return actions;
}
