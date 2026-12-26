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
import { githubOutputValue, type NightlyWalkVerdict } from "../shared/evidence/nightlySelfTest";

/**
 * What this script writes to $GITHUB_STEP_SUMMARY and $GITHUB_OUTPUT comes
 * ONLY from our own spec registry and string literals. The verdicts are read
 * back from the GitHub API (annotation text), so they are untrusted: their
 * specId and failing step are matched AGAINST the registry and the registry's
 * own values are written; their free-text reason and the reader's error text
 * go to this step's log (console), never into a file. A verdict that names a
 * walk or step the registry does not have is reported as unrecognised.
 */
interface TrustedSpec {
  id: string;
  vertical: string;
  stepIds: readonly string[];
}

function trustedRegistry(): Map<string, TrustedSpec> {
  return new Map(
    Object.values(walkSpecs).map((s) => [s.id, { id: s.id, vertical: s.vertical, stepIds: s.steps.map((x) => x.id) }] as const),
  );
}

type TrustedVerdict = "PASS" | "PARTIAL" | "FAIL";

interface TrustedRow {
  /** Registry id, or null when the verdict named a walk the registry does not have. */
  spec: TrustedSpec | null;
  verdict: TrustedVerdict;
  /** A registry step id, or null. */
  step: string | null;
  why: string;
}

function trustedRow(r: NightlyWalkVerdict, registry: Map<string, TrustedSpec>, notWalked: boolean): TrustedRow {
  const spec = registry.get(r.specId) ?? null;
  if (!spec) {
    return { spec: null, verdict: "FAIL", step: null, why: "a verdict named a walk that is not in the spec registry" };
  }
  const verdict: TrustedVerdict = r.verdict === "PASS" ? "PASS" : r.verdict === "PARTIAL" ? "PARTIAL" : "FAIL";
  const step = spec.stepIds.find((id) => id === r.failingStep) ?? null;
  let why: string;
  if (notWalked) why = "this launch vertical has a walk spec but no job in the nightly matrix — it was not walked";
  else if (verdict === "PASS") why = "every step passed";
  else if (verdict === "PARTIAL") why = "some steps did not run or need operator input — see this walk's job";
  else if (step) why = "failed at this step — see this walk's job";
  else if (r.failingStep) why = "failed at a step the spec does not name — see this walk's job";
  else why = "the walk never started — see this walk's job";
  return { spec, verdict, step, why };
}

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
    say("The reason is in this step's log.");
    // The reader's reason can carry API error text: log only, never a file.
    console.log(`::error title=nightly-self-test report::${githubOutputValue(reading.reason)}`);
    if (output) appendFileSync(output, `fail_count=unreadable\npage_text=nightly self-test: the verdicts could not be read back (reason in the report step's log)\n`);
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
  const registry = trustedRegistry();
  const notWalked = new Set(rows.slice(reading.verticals.length));
  for (const r of reading.verticals) {
    // Untrusted text goes to the log only.
    console.log(`verdict ${githubOutputValue(r.specId, 80)}: ${r.verdict} — ${githubOutputValue(r.reason)}`);
  }
  const trusted = rows
    .map((r) => trustedRow(r, registry, notWalked.has(r)))
    .sort((a, b) => (a.spec?.id ?? "~").localeCompare(b.spec?.id ?? "~"));
  const fails = trusted.filter((r) => r.verdict === "FAIL");
  const partial = trusted.filter((r) => r.verdict === "PARTIAL");
  say(`## Nightly vertical self-test — ${trusted.length - fails.length - partial.length} PASS · ${partial.length} PARTIAL · ${fails.length} FAIL`);
  say("");
  say("Walked on STAGING, each on a fresh dedicated org. Read back through the founder-side reader (GitHub check-run annotations).");
  say("");
  say("| Vertical | Verdict | Step | Why |");
  say("|---|---|---|---|");
  for (const r of trusted) {
    const name = r.spec ? `\`${r.spec.id}\` (${r.spec.vertical})` : "(unrecognised walk)";
    say(`| ${name} | ${r.verdict} | ${r.step ? `\`${r.step}\`` : "—"} | ${r.why} |`);
  }
  if (output) {
    const text = fails.length
      ? `Eighty Chains nightly self-test: ${fails.length} vertical(s) FAILED on staging — ${fails.map((f) => `${f.spec ? f.spec.id : "(unrecognised walk)"}${f.step ? ` at ${f.step}` : ""}`).join(", ")}`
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
