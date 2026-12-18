/**
 * The data-grounding eval gate, DERIVED from `ai_eval_gate_runs` — never a
 * hand-set literal.
 *
 * Founder rulings batch 2026-12-17B item 2(a) (PP-2). `paxModelTier` routes a
 * Pax turn BELOW its tier ceiling (Opus → Sonnet/Haiku) only while this gate
 * is green. Until this module the gate was `export const
 * DATA_GROUNDING_EVAL_GREEN = true` — a constant nobody's eval could turn red,
 * so routing customer-facing answers onto a cheaper model was authorised by a
 * string in a source file, not by a measured result.
 *
 * ── THE RULE (`deriveDataGroundingEvalVerdict`, pure) ────────────────────────
 * For every model rung the routing policy can route DOWN to (the floor model of
 * each eval-supported task type), take the most recent `ai_eval_gate_runs` row
 * that
 *   - was judged LIVE (`judge_mode = 'live'`; a stub run measured nothing),
 *   - evaluated the prompt version Pax actually serves
 *     (`pax_prompt_version = DEFAULT_PAX_PROMPT_VERSION`), and
 *   - evaluated a model on that rung.
 * The gate is green only if EVERY such rung has a row and every latest row
 * `passed`. No row, a stub-only history, or a failing latest row → NOT green,
 * and routing stays at the tier ceiling. Fail closed: the cost of a red gate
 * is spend; the cost of a falsely green gate is a cheaper model answering a
 * customer's land question without a measurement behind it.
 *
 * ── THE READ (`isDataGroundingEvalGreen`, sync) ──────────────────────────────
 * The routing decision is a pure, synchronous function on the hot Pax path, so
 * it reads a cached verdict. The cache starts NOT green and is refreshed from
 * the database at most once per `REFRESH_INTERVAL_MS`, in the background,
 * single-flight. A failed read keeps the last verdict that was actually read
 * (never upgrades to green). With no database configured nothing is read and
 * the gate stays closed.
 */
import { DEFAULT_PAX_PROMPT_VERSION } from "./paxPromptVersions";
import { clock } from "../utils/clock";

/** One row of `ai_eval_gate_runs`, reduced to what the gate reads. */
export interface EvalGateRunFact {
  modelKey: string;
  paxPromptVersion: string;
  judgeMode: string;
  passed: boolean;
  createdAt: Date;
}

export type DataGroundingEvalReason =
  | "green"
  | "not_yet_read"
  | "no_database"
  | "read_failed"
  | "no_live_run_for_rung"
  | "latest_live_run_failed";

export interface DataGroundingEvalVerdict {
  green: boolean;
  reason: DataGroundingEvalReason;
  /** Per required rung: the latest qualifying run, or null when none exists. */
  rungs: Array<{ rung: number; latest: { modelKey: string; passed: boolean; createdAt: string } | null }>;
  /** When the verdict was computed from the database (ISO), or null if never. */
  readAt: string | null;
}

/**
 * The pure rule. `rungOf` maps a model id to its capability rung (the same
 * ladder the router clamps on); `requiredRungs` are the rungs routing can
 * route down to.
 */
export function deriveDataGroundingEvalVerdict(
  rows: readonly EvalGateRunFact[],
  requiredRungs: readonly number[],
  rungOf: (model: string) => number,
  servedPromptVersion: string = DEFAULT_PAX_PROMPT_VERSION,
): Omit<DataGroundingEvalVerdict, "readAt"> {
  const rungs = [...new Set(requiredRungs)].sort((a, b) => a - b).map((rung) => {
    let latest: EvalGateRunFact | null = null;
    for (const r of rows) {
      if (r.judgeMode !== "live") continue;
      if (r.paxPromptVersion !== servedPromptVersion) continue;
      if (rungOf(r.modelKey) !== rung) continue;
      if (latest === null || r.createdAt.getTime() > latest.createdAt.getTime()) latest = r;
    }
    return {
      rung,
      latest: latest
        ? { modelKey: latest.modelKey, passed: latest.passed, createdAt: latest.createdAt.toISOString() }
        : null,
    };
  });
  if (rungs.length === 0) return { green: false, reason: "no_live_run_for_rung", rungs };
  if (rungs.some((r) => r.latest === null)) return { green: false, reason: "no_live_run_for_rung", rungs };
  if (rungs.some((r) => !r.latest!.passed)) return { green: false, reason: "latest_live_run_failed", rungs };
  return { green: true, reason: "green", rungs };
}

/** How long a read verdict is reused before the next background read. */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

const CLOSED: DataGroundingEvalVerdict = { green: false, reason: "not_yet_read", rungs: [], readAt: null };

let verdict: DataGroundingEvalVerdict = CLOSED;
let lastAttemptMs = Number.NEGATIVE_INFINITY;
let inFlight: Promise<DataGroundingEvalVerdict> | null = null;

/** Wiring supplied by paxModelTier (which owns the ladder and the policy). */
let rungConfig: { requiredRungs: () => number[]; rungOf: (model: string) => number } | null = null;

export function configureDataGroundingEvalGate(cfg: {
  requiredRungs: () => number[];
  rungOf: (model: string) => number;
}): void {
  rungConfig = cfg;
}

/** The current verdict, for telemetry and the founder surfaces. */
export function currentDataGroundingEvalVerdict(): DataGroundingEvalVerdict {
  return verdict;
}

/**
 * Read `ai_eval_gate_runs` and recompute the verdict. Exported for tests and
 * for any caller that wants to await a fresh read; the hot path never awaits.
 */
export async function refreshDataGroundingEvalGate(
  read: () => Promise<EvalGateRunFact[]> = readEvalGateRuns,
): Promise<DataGroundingEvalVerdict> {
  if (inFlight) return inFlight;
  lastAttemptMs = clock.nowMs();
  inFlight = (async () => {
    if (!rungConfig) return verdict;
    if (read === readEvalGateRuns && !process.env.DATABASE_URL) {
      verdict = { ...CLOSED, reason: "no_database" };
      return verdict;
    }
    try {
      const rows = await read();
      const derived = deriveDataGroundingEvalVerdict(rows, rungConfig.requiredRungs(), rungConfig.rungOf);
      verdict = { ...derived, readAt: clock.now().toISOString() };
    } catch {
      // Keep the last verdict that was actually READ; a first-read failure
      // stays closed. A failed read never opens the gate.
      verdict = verdict.readAt ? verdict : { ...CLOSED, reason: "read_failed" };
    }
    return verdict;
  })();
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/**
 * The gate, as the router reads it: synchronous, cached, fail-closed. A stale
 * cache schedules one background read; the answer returned is the cached one.
 */
export function isDataGroundingEvalGreen(): boolean {
  if (clock.nowMs() - lastAttemptMs >= REFRESH_INTERVAL_MS && !inFlight) {
    void refreshDataGroundingEvalGate().catch(() => undefined);
  }
  return verdict.green;
}

/** Test hook: back to the boot state (closed, never read). */
export function resetDataGroundingEvalGateForTests(): void {
  verdict = CLOSED;
  lastAttemptMs = Number.NEGATIVE_INFINITY;
  inFlight = null;
}

async function readEvalGateRuns(): Promise<EvalGateRunFact[]> {
  const [{ db }, { aiEvalGateRuns }, { desc }] = await Promise.all([
    import("../db"),
    import("@shared/schema"),
    import("drizzle-orm"),
  ]);
  // The newest few hundred runs are plenty: the rule only needs the latest
  // qualifying row per rung, and runs are manual (a handful a month).
  const rows = await db
    .select({
      modelKey: aiEvalGateRuns.modelKey,
      paxPromptVersion: aiEvalGateRuns.paxPromptVersion,
      judgeMode: aiEvalGateRuns.judgeMode,
      passed: aiEvalGateRuns.passed,
      createdAt: aiEvalGateRuns.createdAt,
    })
    .from(aiEvalGateRuns)
    .orderBy(desc(aiEvalGateRuns.createdAt))
    .limit(500);
  return rows;
}
