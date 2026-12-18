#!/usr/bin/env tsx
/**
 * Nightly vertical self-test — classify one walk and report it.
 *
 *   npx tsx scripts/nightly-self-test-verdict.ts --spec notes --exit 2 --log walk.log --run-at 2026-12-19T08:47:00Z --out verdict.json
 *
 * Reads what `scripts/run-journey-walk.ts` left behind (its exit code, its
 * log, and the evidence record the log names), classifies it with the shared
 * verdict contract (`shared/evidence/nightlySelfTest.ts`), and reports it
 * three ways:
 *   1. `--out` — the verdict JSON (uploaded as part of the run's artifact);
 *   2. `$GITHUB_STEP_SUMMARY` — a plain-language block on the run page;
 *   3. a check-run annotation titled `nightly-self-test-verdict` — the
 *      channel the founder-side reader (server/services/founder/
 *      nightlySelfTest.ts) reads back through the GitHub API.
 *
 * EXIT: 1 when the verdict is FAIL (so the job goes red), else 0. PARTIAL
 * stays green-with-a-warning: it is the honest state of a walk with operator
 * steps, not a regression.
 *
 * The record is located from the CLI's own "record written: <path>" line —
 * never by globbing docs/evidence, whose committed records from earlier days
 * would otherwise be read as tonight's.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getWalkSpec } from "../tests/journey/specs/index";
import { classifyNightlyWalk, markdownTableCell, verdictAnnotationLine } from "../shared/evidence/nightlySelfTest";

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main(): number {
  const argv = process.argv.slice(2);
  const specId = arg(argv, "--spec");
  const exitRaw = arg(argv, "--exit");
  const logPath = arg(argv, "--log");
  const out = arg(argv, "--out");
  const runAt = arg(argv, "--run-at") ?? new Date().toISOString();
  if (!specId || exitRaw === undefined || !logPath) {
    console.error("usage: nightly-self-test-verdict.ts --spec <id> --exit <code> --log <file> [--run-at <iso>] [--out <file>]");
    return 1;
  }
  const spec = getWalkSpec(specId);
  const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  const recordRel = /^record written: (.+)$/m.exec(log)?.[1]?.trim() ?? null;
  const recordAbs = recordRel ? path.resolve(process.cwd(), recordRel) : null;
  const record = recordAbs && existsSync(recordAbs) ? readFileSync(recordAbs, "utf8") : null;
  const startError =
    /^run-journey-walk failed: (.+)$/m.exec(log)?.[1] ?? /^walk spec \S+ is invalid:(.*)$/m.exec(log)?.[0] ?? null;

  const verdict = classifyNightlyWalk({
    specId,
    vertical: spec.vertical,
    exitCode: Number(exitRaw),
    record,
    recordPath: recordRel,
    startError,
    runAt,
    specStepIds: spec.steps.map((s) => s.id),
    collectsByStep: Object.fromEntries(
      spec.steps.filter((s) => s.collects?.length).map((s) => [s.id, (s.collects ?? []).map((c) => c.key)]),
    ),
  });

  if (out) writeFileSync(out, `${JSON.stringify(verdict, null, 2)}\n`, "utf8");

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    const icon = verdict.verdict === "PASS" ? "✅" : verdict.verdict === "PARTIAL" ? "🟡" : "❌";
    const lines = [
      `### ${icon} ${spec.title} — ${verdict.verdict}`,
      "",
      `| | |`,
      `|---|---|`,
      `| Spec | \`${verdict.specId}\` (${verdict.vertical}) |`,
      `| Ran at | ${verdict.runAt} |`,
      `| Step | ${verdict.failingStep ? `\`${verdict.failingStep}\`` : "—"} |`,
      `| Why | ${markdownTableCell(verdict.reason)} |`,
      `| Not run | ${verdict.notRun.length ? verdict.notRun.map((s) => `\`${s}\``).join(", ") : "—"} |`,
      `| Needs an operator's value | ${verdict.needsOperatorInput.length ? verdict.needsOperatorInput.join(", ") : "—"} |`,
      `| Evidence record | ${verdict.recordPath ? `\`${verdict.recordPath}\` (in this run's artifact)` : "none written"} |`,
      "",
    ];
    appendFileSync(summaryFile, `${lines.join("\n")}\n`, "utf8");
  }

  console.log(verdictAnnotationLine(verdict));
  return verdict.verdict === "FAIL" ? 1 : 0;
}

process.exit(main());
