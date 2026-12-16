/**
 * PP-2 — `npm run eval:accuracy -- --target <target> [--write]`
 *
 *   recorded:good | recorded:bad   zero cost; the scorers' calibration
 *   served:free|pro|scale | <openrouter id>   MODEL SPEND (OpenRouter key)
 *   staging                        MODEL SPEND on staging (E2E token)
 *
 * Spend targets print the estimated cost and refuse unless `--confirm-spend`
 * is passed: a measured run is a founder-approved act, never a default
 * (modelSpendIsNeverAutomatic.test.ts). `--write` commits nothing; it writes
 * the record to docs/evidence/<date>/pp2/<target>.json for a human to commit.
 */
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExecutedToolCall } from "../../server/ai/paxSourceExtraction";
import { StagingDriver } from "../../tests/journey/drivers/staging";
import { estimateRunCostUsd, openRouterComplete, resolveRunMode, resolveServedTarget, servedSystemPrompt } from "../servedPath";
import { buildCases } from "./cases";
import { recordedAnswer, runAccuracy, servedUserTurn, type AnswerFn } from "./run";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function headSha(): string | null {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

async function main(): Promise<number> {
  const target = arg("target") ?? "recorded:good";
  let cases = buildCases();
  let answer: AnswerFn;

  if (target === "recorded:good" || target === "recorded:bad") {
    const which = target.endsWith("good") ? "good" : "bad";
    cases = cases.filter((c) => c.labelled?.[which] !== undefined);
    answer = recordedAnswer(which);
  } else if (target === "staging") {
    if (!flag("confirm-spend")) {
      console.error(`staging: ${cases.length} Pax turns on staging's model key. Re-run with --confirm-spend once the founder has approved the run.`);
      return 2;
    }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const driver = new StagingDriver({ personaSlug: `pp2_accuracy_${stamp}` });
    const org = await driver.api("GET", "/api/organization");
    if (org.status !== 200) throw new Error(`staging: GET /api/organization returned ${org.status} — the persona org was not provisioned`);
    answer = async (c) => {
      const res = await driver.api("POST", "/api/ai/chat", { message: c.prompt });
      if (res.status !== 200) throw new Error(`POST /api/ai/chat returned ${res.status}`);
      const body = res.body as { response?: unknown; toolCalls?: unknown };
      return {
        reply: typeof body.response === "string" ? body.response : "",
        toolCalls: Array.isArray(body.toolCalls) ? (body.toolCalls as ExecutedToolCall[]) : [],
      };
    };
  } else {
    const served = resolveServedTarget(target);
    const system = servedSystemPrompt();
    const est = estimateRunCostUsd({ model: served.model, judgeModel: served.model, systemPrompt: system, prompts: cases.map(servedUserTurn), judgeMaxTokens: 0 });
    const mode = resolveRunMode();
    if (!mode.measured) {
      console.error(`NOT MEASURED: ${mode.reason}`);
      return 2;
    }
    if (!flag("confirm-spend")) {
      console.error(`${target} → ${served.model} (${served.via}): ${cases.length} calls, estimated ≤ $${est.toFixed(2)}. Re-run with --confirm-spend once approved.`);
      return 2;
    }
    const complete = openRouterComplete(mode);
    answer = async (c) => ({ reply: await complete({ model: served.model, system, user: servedUserTurn(c) }) });
  }

  const record = await runAccuracy({ cases, target, answer, sha: headSha() });
  for (const a of Object.keys(record.axes) as Array<keyof typeof record.axes>) {
    const t = record.axes[a];
    const rate = record.focusPassRate[a];
    console.log(`${a.padEnd(11)} pass ${t.pass}  fail ${t.fail}  abstain ${t.abstain}  focus pass-rate ${rate === null ? "n/a" : (rate * 100).toFixed(1) + "%"}`);
  }
  console.log(`cases ${record.cases}  errors ${record.errors}`);
  if (flag("write")) {
    const dir = join("docs", "evidence", record.ranAt.slice(0, 10), "pp2");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${target.replace(/[^a-z0-9.-]+/gi, "_")}.json`);
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
    console.log(`wrote ${file}`);
  }
  return record.errors > 0 ? 1 : 0;
}

main().then(
  (rc) => process.exit(rc),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
