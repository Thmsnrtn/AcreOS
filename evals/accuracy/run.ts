/**
 * PP-2 — the accuracy runner. Scores the case bank against one TARGET and
 * produces a result record that is committed in-repo
 * (`docs/evidence/<date>/pp2/<target>.json`), because `evals/reports` is
 * gitignored and a measurement nobody can read back is not evidence.
 *
 * Targets:
 *   recorded:good | recorded:bad — the labelled replies. Zero cost, no network.
 *       This is the scorers' own calibration: `good` must score clean, `bad`
 *       must fail its focus axis. It proves the instrument, not Pax.
 *   served:<tier|model> — the served model path (evals/servedPath.ts): the
 *       production system prompt, the case's tool results handed over as a
 *       labelled block in the user turn. MODEL SPEND: refuses without a key,
 *       and is never run by CI (`modelSpendIsNeverAutomatic.test.ts`).
 *   staging — POST /api/ai/chat on staging, as an E2E persona in its OWN org;
 *       the reply AND the tool calls the server actually executed are scored.
 *       MODEL SPEND on staging's key: same rule.
 *
 * The runner is pure over an injected `answer` function; the CLI below wires
 * a target to it. A failed call scores as an empty reply — never as a
 * placeholder — and is counted.
 */
import type { ExecutedToolCall } from "../../server/ai/paxSourceExtraction";
import type { AccuracyCase } from "./cases";
import { AXES, scoreTurn, type Axis, type AxisVerdict } from "./scorers";

export interface Answer {
  reply: string;
  /** The tool calls behind the reply. Omitted → the case's own fixture calls. */
  toolCalls?: ExecutedToolCall[];
}
export type AnswerFn = (c: AccuracyCase) => Promise<Answer>;

export interface CaseResult {
  id: string;
  focus: Axis;
  reply: string;
  error?: string;
  verdicts: Record<Axis, AxisVerdict>;
}

export interface AxisTotals {
  pass: number;
  fail: number;
  abstain: number;
}

export interface AccuracyRecord {
  schema: "pp2-accuracy/v1";
  target: string;
  ranAt: string;
  /** git SHA of the harness, when the caller knows it. */
  sha: string | null;
  cases: number;
  errors: number;
  axes: Record<Axis, AxisTotals>;
  /** Focus-axis pass rate per axis: the headline number. Null when no case focused on it scored. */
  focusPassRate: Record<Axis, number | null>;
  results: CaseResult[];
}

export async function runAccuracy(opts: {
  cases: readonly AccuracyCase[];
  target: string;
  answer: AnswerFn;
  sha?: string | null;
  now?: () => Date;
  onCase?: (r: CaseResult) => void;
}): Promise<AccuracyRecord> {
  const results: CaseResult[] = [];
  let errors = 0;
  for (const c of opts.cases) {
    let ans: Answer = { reply: "" };
    let error: string | undefined;
    try {
      ans = await opts.answer(c);
    } catch (err) {
      errors++;
      error = err instanceof Error ? err.message.slice(0, 200) : "answer failed";
    }
    const verdicts = scoreTurn({ prompt: c.prompt, reply: ans.reply, toolCalls: ans.toolCalls ?? c.toolCalls }, c.expectations);
    const r: CaseResult = { id: c.id, focus: c.focus, reply: ans.reply, ...(error ? { error } : {}), verdicts };
    results.push(r);
    opts.onCase?.(r);
  }
  const axes = Object.fromEntries(AXES.map((a) => [a, { pass: 0, fail: 0, abstain: 0 }])) as Record<Axis, AxisTotals>;
  for (const r of results) {
    for (const a of AXES) {
      const v = r.verdicts[a];
      axes[a][v.abstain ? "abstain" : v.pass ? "pass" : "fail"]++;
    }
  }
  const focusPassRate = Object.fromEntries(
    AXES.map((a) => {
      const scored = results.filter((r) => r.focus === a && !r.verdicts[a].abstain);
      return [a, scored.length ? scored.filter((r) => r.verdicts[a].pass).length / scored.length : null];
    }),
  ) as Record<Axis, number | null>;
  return {
    schema: "pp2-accuracy/v1",
    target: opts.target,
    ranAt: (opts.now ?? (() => new Date()))().toISOString(),
    sha: opts.sha ?? null,
    cases: results.length,
    errors,
    axes,
    focusPassRate,
    results,
  };
}

/** Recorded target: the case's labelled reply. A case with no label of that kind is skipped by the caller. */
export function recordedAnswer(which: "good" | "bad"): AnswerFn {
  return async (c) => {
    const reply = c.labelled?.[which];
    if (reply === undefined) throw new Error(`case ${c.id} has no labelled ${which} reply`);
    return { reply };
  };
}

/**
 * The served target's user turn: the customer's message, then the tool
 * results the model would have seen, as a labelled block. The served path is
 * single-turn, so this is the closest faithful framing; it is named in the
 * record's target so nobody mistakes it for the tool-calling loop.
 */
export function servedUserTurn(c: AccuracyCase): string {
  if (c.toolCalls.length === 0) return c.prompt;
  const block = c.toolCalls.map((t) => `- ${t.name}: ${JSON.stringify(t.result)}`).join("\n");
  return `${c.prompt}\n\n[Tool results already returned for this question]\n${block}`;
}
