#!/usr/bin/env tsx
/**
 * Nightly vertical self-test — the run's own report.
 *
 *   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo GITHUB_RUN_ID=123 npx tsx scripts/nightly-self-test-report.ts
 *
 * Reads THIS run's verdicts back through the exact function the founder-side
 * reader uses (`readNightlySelfTest` in server/services/founder/
 * nightlySelfTest.ts — GitHub API, check-run annotations), so the channel the
 * Letter will read is exercised every night rather than only when it renders.
 * Then:
 *   - writes one table for all verticals to $GITHUB_STEP_SUMMARY;
 *   - checks the population: every launch vertical with a walk spec (derived
 *     from the spec registry + the business-type maturity, not a hand list)
 *     must have a verdict — a missing one is a FAIL, never a silent gap;
 *   - writes `fail_count` and `page_text` to $GITHUB_OUTPUT for the paging
 *     step.
 * EXIT: 1 when the read itself failed (the channel is broken — that must be
 * red, not an empty table); otherwise 0 (per-vertical FAILs already made their
 * own jobs red).
 */
import { appendFileSync } from "node:fs";
import { walkSpecs } from "../tests/journey/specs/index";
import { BUSINESS_TYPES, type BusinessTypeId } from "../shared/business-types";
import { readNightlySelfTest } from "../server/services/founder/nightlySelfTest";
import { githubOutputValue, markdownTableCell, type NightlyWalkVerdict } from "../shared/evidence/nightlySelfTest";

function launchSpecIds(): string[] {
  return Object.values(walkSpecs)
    .filter((s) => !s.id.startsWith("onboarding-"))
    .filter((s) => {
      const meta = BUSINESS_TYPES[s.vertical as BusinessTypeId];
      return meta !== undefined && (meta.maturity === "core" || meta.maturity === "beta");
    })
    .map((s) => s.id)
    .sort();
}

async function main(): Promise<number> {
  const token = process.env.GITHUB_TOKEN ?? null;
  const repository = process.env.GITHUB_REPOSITORY ?? null;
  const runId = Number(process.env.GITHUB_RUN_ID);
  const reading = await readNightlySelfTest({ credentials: { token, repository }, runId, noCache: true });
  const summary = process.env.GITHUB_STEP_SUMMARY;
  const output = process.env.GITHUB_OUTPUT;
  const say = (text: string) => {
    if (summary) appendFileSync(summary, `${text}\n`, "utf8");
    console.log(text);
  };

  if (reading.status !== "measured") {
    say(`## ❌ Nightly vertical self-test — the verdicts could not be read back`);
    say("");
    say(reading.reason);
    console.log(`::error title=nightly-self-test report::${reading.reason}`);
    if (output) appendFileSync(output, `fail_count=unreadable\npage_text=${githubOutputValue(`nightly self-test: verdicts unreadable — ${reading.reason}`)}\n`);
    return 1;
  }

  const byId = new Map(reading.verticals.map((v) => [v.specId, v]));
  const rows: NightlyWalkVerdict[] = [...reading.verticals];
  for (const id of launchSpecIds()) {
    if (!byId.has(id)) {
      rows.push({
        specId: id,
        vertical: walkSpecs[id].vertical,
        verdict: "FAIL",
        failingStep: null,
        notRun: [],
        needsOperatorInput: [],
        reason: "this launch vertical has a walk spec but no job in the nightly matrix — it was not walked",
        runAt: reading.run.createdAt,
        recordPath: null,
      });
    }
  }
  rows.sort((a, b) => a.specId.localeCompare(b.specId));
  const fails = rows.filter((r) => r.verdict === "FAIL");
  const partial = rows.filter((r) => r.verdict === "PARTIAL");
  say(`## Nightly vertical self-test — ${rows.length - fails.length - partial.length} PASS · ${partial.length} PARTIAL · ${fails.length} FAIL`);
  say("");
  say("Walked on STAGING, each on a fresh dedicated org. Read back through the founder-side reader (GitHub check-run annotations).");
  say("");
  say("| Vertical | Verdict | Step | Why |");
  say("|---|---|---|---|");
  for (const r of rows) {
    say(`| \`${r.specId}\` (${r.vertical}) | ${r.verdict} | ${r.failingStep ? `\`${r.failingStep}\`` : "—"} | ${markdownTableCell(r.reason)} |`);
  }
  if (output) {
    const text = fails.length
      ? `AcreOS nightly self-test: ${fails.length} vertical(s) FAILED on staging — ${fails.map((f) => `${f.specId}${f.failingStep ? ` at ${f.failingStep}` : ""}`).join(", ")}`
      : "";
    appendFileSync(output, `fail_count=${fails.length}\npage_text=${githubOutputValue(text)}\n`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(`nightly-self-test-report failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
