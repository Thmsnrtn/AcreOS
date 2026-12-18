/**
 * The nightly vertical self-test — the verdict contract.
 *
 * Every night `.github/workflows/nightly-vertical-self-test.yml` runs the
 * journey-proof walk (`scripts/run-journey-walk.ts`) for each launch vertical
 * against STAGING, on a fresh dedicated org. This module turns one walk's
 * outcome (the CLI's exit code + the evidence record it wrote) into ONE
 * verdict the founder can read:
 *
 *   { specId, vertical, verdict: PASS | PARTIAL | FAIL, failingStep, … }
 *
 * and encodes it as a GitHub check-run annotation, which is how it leaves CI:
 * the founder-side reader (`server/services/founder/nightlySelfTest.ts`) reads
 * the annotation back through the GitHub API. Nothing is written into
 * production from CI.
 *
 * HONESTY RULES (load-bearing):
 * - A verdict is derived from the record the walk actually wrote, never from
 *   the exit code alone; an exit code that disagrees with the record is a
 *   FAIL, because one of the two is lying.
 * - A walk that could not start has no record — that is a FAIL, never a
 *   missing row.
 * - A manual step (UI-only seeding, the e-sign rail) or a Pax leg not
 *   exercised keeps the walk PARTIAL and NAMES the step. A step that needs a
 *   value only an operator knows (`collects`) cannot run unattended: the walk
 *   stops there, and that is PARTIAL with the step and the input keys named,
 *   plus every later step listed as not run — not a FAIL (no product defect
 *   was observed) and never a PASS.
 * - Pure: no I/O. The CI script and the server reader both call it.
 */

export const NIGHTLY_SELF_TEST_WORKFLOW_FILE = "nightly-vertical-self-test.yml";
/** The annotation title the CI step writes and the server reader looks for. */
export const NIGHTLY_VERDICT_ANNOTATION_TITLE = "nightly-self-test-verdict";
/** Matrix job names are `${NIGHTLY_WALK_JOB_PREFIX}<specId>`. */
export const NIGHTLY_WALK_JOB_PREFIX = "walk ";

/** Control characters (C0 + DEL): a line break inside a value would start a new record. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;

/**
 * One GitHub-flavoured markdown table cell. Backslashes are escaped FIRST,
 * so a trailing `\` in the text cannot swallow the escape added in front of
 * a `|`; then pipes; and line breaks collapse to spaces so a reason can never
 * end the row early. (CodeQL js/incomplete-sanitization, 2026-12-18.)
 */
export function markdownTableCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(CONTROL_CHARS, " ");
}

/**
 * A value written into `$GITHUB_OUTPUT` as `key=value`. Every control
 * character becomes a space: a CR or LF inside a reason read back from the
 * API would otherwise start a new `key=value` line and forge another step
 * output (e.g. `fail_count=0`). Capped so a runaway reason cannot bloat the
 * page text.
 */
export function githubOutputValue(text: string, max = 900): string {
  const flat = text.replace(CONTROL_CHARS, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export type NightlyVerdict = "PASS" | "PARTIAL" | "FAIL";

export interface NightlyWalkVerdict {
  specId: string;
  vertical: string;
  verdict: NightlyVerdict;
  /** FAIL: the step that failed. PARTIAL: the first step that did not run. PASS: null. Null on FAIL only when the walk never started. */
  failingStep: string | null;
  /** Steps that did not run: manual / blocked / unreached. */
  notRun: string[];
  /** Operator-only `collects` keys the walk stopped on (PARTIAL), else empty. */
  needsOperatorInput: string[];
  /** Plain words: why this verdict. */
  reason: string;
  /** ISO timestamp the walk ran. */
  runAt: string;
  /** Repo-relative path of the evidence record (inside the run's artifact), or null when none was written. */
  recordPath: string | null;
}

export type RecordStepStatus = "PASS" | "FAIL" | "SKIP" | "MANUAL" | "BLOCKED";

export interface RecordStepRow {
  index: number;
  id: string;
  status: RecordStepStatus;
  detail: string;
}

export interface ParsedWalkRecord {
  vertical: string | null;
  specId: string | null;
  verdictText: string | null;
  steps: RecordStepRow[];
}

const STEP_ROW = /^\| (\d+) \| (.+) \(`([a-z0-9-]+)`\) \| (PASS|FAIL|SKIP|MANUAL|BLOCKED) \| (.*) \|$/;

/** Parse the evidence record `tests/journey/runner.ts renderWalkRecord` writes. */
function parseWalkRecord(markdown: string): ParsedWalkRecord {
  const lines = markdown.split(/\r?\n/);
  let vertical: string | null = null;
  let specId: string | null = null;
  let verdictText: string | null = null;
  const steps: RecordStepRow[] = [];
  for (const line of lines) {
    const title = /^# (\S+) journey walk — (.+)$/.exec(line);
    if (title && vertical === null) vertical = title[1];
    const spec = /^\*\*Spec:\*\* `([a-z0-9-]+)`/.exec(line);
    if (spec && specId === null) specId = spec[1];
    const verdict = /^\*\*Verdict: (.+)\*\*$/.exec(line);
    if (verdict) verdictText = verdict[1];
    const row = STEP_ROW.exec(line);
    if (row) steps.push({ index: Number(row[1]), id: row[3], status: row[4] as RecordStepStatus, detail: row[5] });
  }
  return { vertical, specId, verdictText, steps };
}

/**
 * The error shapes the staging CLI / driver / runner produce when a step
 * needs an operator's value and none was supplied (no TTY in CI, no --input).
 * They are the harness's own messages, so the match is exact in spirit: a
 * real product failure never says "re-run with --input".
 */
const OPERATOR_INPUT_SIGNATURES = [
  /stdin is not a TTY — re-run with --input/,
  /manual input \w+ not provided/,
  /missing manual input \w+/,
  /collects operator values .* but this driver cannot collect them/,
];

function isOperatorInputStop(detail: string): boolean {
  return OPERATOR_INPUT_SIGNATURES.some((re) => re.test(detail));
}

export interface ClassifyInput {
  specId: string;
  vertical: string;
  /** The CLI's exit code: 0 PASS, 2 PARTIAL, 1 FAIL/refused; anything else = crashed or killed. */
  exitCode: number;
  /** The record the run wrote, or null when it wrote none. */
  record: string | null;
  recordPath: string | null;
  /** The CLI's last error line, used only when there is no record. */
  startError?: string | null;
  runAt: string;
  /** The spec's step ids in order (from the registry), to name unreached steps. */
  specStepIds: string[];
  /** step id → its `collects` keys, from the spec. */
  collectsByStep: Record<string, string[]>;
}

const MAX_REASON = 300;
function clip(s: string): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > MAX_REASON ? `${one.slice(0, MAX_REASON - 1)}…` : one;
}

function leadingWord(text: string): NightlyVerdict | null {
  if (/^PASS\b/.test(text)) return "PASS";
  if (/^PARTIAL\b/.test(text)) return "PARTIAL";
  if (/^FAIL\b/.test(text)) return "FAIL";
  return null;
}

const EXIT_FOR: Record<NightlyVerdict, number> = { PASS: 0, PARTIAL: 2, FAIL: 1 };

export function classifyNightlyWalk(input: ClassifyInput): NightlyWalkVerdict {
  const base = {
    specId: input.specId,
    vertical: input.vertical,
    runAt: input.runAt,
    recordPath: input.record === null ? null : input.recordPath,
  };
  if (![0, 1, 2].includes(input.exitCode)) {
    return {
      ...base,
      verdict: "FAIL",
      failingStep: null,
      notRun: [...input.specStepIds],
      needsOperatorInput: [],
      reason: clip(`the walk runner crashed or was killed (exit ${input.exitCode}) — no verdict was recorded`),
    };
  }
  if (input.record === null) {
    return {
      ...base,
      verdict: "FAIL",
      failingStep: null,
      notRun: [...input.specStepIds],
      needsOperatorInput: [],
      reason: clip(`the walk did not start and wrote no record${input.startError ? `: ${input.startError}` : ""}`),
    };
  }
  const parsed = parseWalkRecord(input.record);
  const recordVerdict = parsed.verdictText ? leadingWord(parsed.verdictText) : null;
  if (!recordVerdict) {
    return {
      ...base,
      verdict: "FAIL",
      failingStep: null,
      notRun: [],
      needsOperatorInput: [],
      reason: "the evidence record carries no readable verdict line",
    };
  }
  if (EXIT_FOR[recordVerdict] !== input.exitCode) {
    return {
      ...base,
      verdict: "FAIL",
      failingStep: null,
      notRun: [],
      needsOperatorInput: [],
      reason: clip(`exit code ${input.exitCode} disagrees with the record's verdict "${parsed.verdictText}" — one of them is wrong`),
    };
  }
  const seen = new Set(parsed.steps.map((s) => s.id));
  const unreached = input.specStepIds.filter((id) => !seen.has(id));
  const skipped = parsed.steps.filter((s) => s.status === "MANUAL" || s.status === "BLOCKED" || s.status === "SKIP").map((s) => s.id);

  if (recordVerdict === "PASS") {
    return { ...base, verdict: "PASS", failingStep: null, notRun: [], needsOperatorInput: [], reason: "every step passed" };
  }
  if (recordVerdict === "PARTIAL") {
    return {
      ...base,
      verdict: "PARTIAL",
      failingStep: skipped[0] ?? null,
      notRun: [...skipped, ...unreached],
      needsOperatorInput: [],
      reason: clip(parsed.verdictText ?? "PARTIAL"),
    };
  }
  const failed = parsed.steps.find((s) => s.status === "FAIL");
  if (failed && isOperatorInputStop(failed.detail) && (input.collectsByStep[failed.id]?.length ?? 0) > 0) {
    const keys = input.collectsByStep[failed.id];
    return {
      ...base,
      verdict: "PARTIAL",
      failingStep: failed.id,
      notRun: [...skipped, failed.id, ...unreached],
      needsOperatorInput: [...keys],
      reason: clip(
        `stopped at step ${failed.id}: it needs ${keys.join(", ")}, which only an operator can supply (run it by hand with --input); ${unreached.length} later step(s) did not run`,
      ),
    };
  }
  return {
    ...base,
    verdict: "FAIL",
    failingStep: failed?.id ?? null,
    notRun: [...unreached],
    needsOperatorInput: [],
    reason: clip(failed ? failed.detail : parsed.verdictText ?? "FAIL"),
  };
}

/** GitHub workflow-command data escaping (`::notice …::<data>`). */
function escapeCommandData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** The annotation line the CI step prints. Level follows the verdict. */
export function verdictAnnotationLine(v: NightlyWalkVerdict): string {
  const level = v.verdict === "PASS" ? "notice" : v.verdict === "PARTIAL" ? "warning" : "error";
  return `::${level} title=${NIGHTLY_VERDICT_ANNOTATION_TITLE}::${escapeCommandData(JSON.stringify(v))}`;
}

const VERDICTS: ReadonlySet<string> = new Set(["PASS", "PARTIAL", "FAIL"]);

/** Read an annotation message back into a verdict; null when it is not one. */
export function decodeVerdictAnnotation(message: string): NightlyWalkVerdict | null {
  let raw: unknown;
  try {
    raw = JSON.parse(message);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.specId !== "string" || typeof r.vertical !== "string" || typeof r.verdict !== "string" || !VERDICTS.has(r.verdict)) return null;
  if (typeof r.reason !== "string" || typeof r.runAt !== "string") return null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return {
    specId: r.specId,
    vertical: r.vertical,
    verdict: r.verdict as NightlyVerdict,
    failingStep: typeof r.failingStep === "string" ? r.failingStep : null,
    notRun: strings(r.notRun),
    needsOperatorInput: strings(r.needsOperatorInput),
    reason: r.reason,
    runAt: r.runAt,
    recordPath: typeof r.recordPath === "string" ? r.recordPath : null,
  };
}

/** One completed nightly run, as the founder-side reader found it. */
export interface NightlySelfTestRun {
  id: number;
  url: string;
  event: string;
  conclusion: string | null;
  createdAt: string;
}

/** What `readNightlySelfTest()` returns: measured verdicts, or why they could not be read. */
export type NightlySelfTestReading =
  | {
      status: "measured";
      run: NightlySelfTestRun;
      verticals: NightlyWalkVerdict[];
      counts: { pass: number; partial: number; fail: number };
      stale: boolean;
    }
  | { status: "not_measured"; reason: string; run?: NightlySelfTestRun };

export interface NightlySelfTestLines {
  /** One sentence: how many verticals passed end to end, or why it is not measured. */
  headline: string;
  /** One sentence per vertical, failures first. Empty when not measured. */
  rows: string[];
  /** True only when every vertical walked passed on a run that is not stale. */
  allPassed: boolean;
}

const VERDICT_ORDER: Record<NightlyVerdict, number> = { FAIL: 0, PARTIAL: 1, PASS: 2 };

function verticalSentence(v: NightlyWalkVerdict): string {
  const reason = v.reason.replace(CONTROL_CHARS, " ").trim();
  if (v.verdict === "PASS") return `${v.vertical}: passed end to end.`;
  if (v.verdict === "PARTIAL") {
    const needs = v.needsOperatorInput.length > 0 ? ` (needs an operator for ${v.needsOperatorInput.join(", ")})` : "";
    return `${v.vertical}: partial — stopped at ${v.failingStep ?? "an unnamed step"}${needs}. ${reason}`;
  }
  return `${v.vertical}: FAILED at ${v.failingStep ?? "the start (the walk never ran)"}. ${reason}`;
}

/**
 * The ONE projection of a nightly reading into sentences. The Letter
 * (LetterSelfTest) and the 7am briefing email (founderBriefing) both render
 * exactly these lines, so they cannot disagree about whether the product
 * worked last night. Not measured stays "not measured" — never "passed".
 */
export function nightlySelfTestLines(reading: NightlySelfTestReading): NightlySelfTestLines {
  if (reading.status !== "measured") {
    return {
      headline: `Nightly self-test: not measured — ${reading.reason.replace(CONTROL_CHARS, " ").trim()}`,
      rows: [],
      allPassed: false,
    };
  }
  const { pass, partial, fail } = reading.counts;
  const total = reading.verticals.length;
  const day = reading.run.createdAt.slice(0, 10);
  const stale = reading.stale
    ? " This is the newest completed run and it is stale: a self-test that stopped running has not passed."
    : "";
  const headline =
    `Nightly self-test (run of ${day}): ${pass} of ${total} vertical(s) passed end to end, ` +
    `${partial} partial, ${fail} failed.${stale}`;
  const rows = [...reading.verticals]
    .sort((a, b) => VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] || a.specId.localeCompare(b.specId))
    .map(verticalSentence);
  return { headline, rows, allPassed: total > 0 && pass === total && !reading.stale };
}
