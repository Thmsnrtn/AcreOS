#!/usr/bin/env node
/**
 * KRIEGER — Customer Journey Audit Runbook.
 *
 * Driver for the playwright.customer-journey.config.ts suite. Used by:
 *   1. .github/workflows/customer-journey-audit.yml (every 6h cron).
 *   2. Solene for manual triggers ("run a customer-journey audit").
 *
 * Behavior:
 *   - Runs the Playwright suite against the target URL.
 *   - Parses the JSON report (tests/e2e-customer-journey/results/playwright-report.json).
 *   - Writes a per-run structured summary:
 *       tests/e2e-customer-journey/results/<ISO_DATE>.json
 *   - Writes a per-run markdown call-out:
 *       docs/internal/customer-journey-results-<ISO_DATE>.md
 *     with a green/amber/red per viewport × theme table.
 *   - Exits non-zero if any viewport is RED so the CI workflow fails
 *     and the GH issue auto-opener fires.
 *
 * Usage:
 *   TARGET_URL=https://acreos.io node scripts/run-customer-journey-audit.mjs
 *   TARGET_URL=https://acreos.io node scripts/run-customer-journey-audit.mjs \
 *     --project=mobile-iphone-12-dark
 *
 * Flags:
 *   --project=<name>   restrict to a single project (skips matrix expansion)
 *   --theme=<l|d>      shorthand for --project filtering (light|dark suffix)
 *   --no-write         skip writing summary files (dry-run / debug)
 *   --skip-run         parse the existing JSON report only (use after a
 *                      separate Playwright invocation)
 *
 * Exit codes:
 *   0 — all viewports GREEN (or AMBER with no hard reds).
 *   2 — at least one viewport RED.
 *   3 — config error (missing TARGET_URL, missing report file, etc.).
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

const RESULTS_DIR = join(
  REPO_ROOT,
  "tests",
  "e2e-customer-journey",
  "results",
);
const REPORT_PATH = join(RESULTS_DIR, "playwright-report.json");
const DOCS_DIR = join(REPO_ROOT, "docs", "internal");

const args = process.argv.slice(2);
const flags = Object.fromEntries(
  args
    .filter((a) => a.startsWith("--"))
    .map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? true];
    }),
);

function log(...parts) {
  // eslint-disable-next-line no-console
  console.log("[customer-journey-audit]", ...parts);
}

function fatal(code, msg) {
  // eslint-disable-next-line no-console
  console.error("[customer-journey-audit] FATAL:", msg);
  process.exit(code);
}

const targetUrl = process.env.TARGET_URL ?? process.env.PLAYWRIGHT_BASE_URL;
if (!targetUrl && !flags["skip-run"]) {
  fatal(
    3,
    "TARGET_URL is required (or pass --skip-run to parse an existing report). " +
      "Example: TARGET_URL=https://acreos.io node scripts/run-customer-journey-audit.mjs",
  );
}

let playwrightFailed = false;
if (!flags["skip-run"]) {
  mkdirSync(RESULTS_DIR, { recursive: true });

  const pwArgs = [
    "playwright",
    "test",
    "--config=playwright.customer-journey.config.ts",
  ];
  if (flags.project) {
    pwArgs.push(`--project=${flags.project}`);
  } else if (flags.theme) {
    // --theme=light → all -light projects; --theme=dark → all -dark.
    pwArgs.push(`--grep-invert=`); // noop; Playwright filters by project
    log(
      "note: --theme is a shorthand hint; filter via --project=*-{light|dark}",
    );
  }

  log("invoking:", "npx", pwArgs.join(" "));
  log("target URL:", targetUrl);
  const res = spawnSync("npx", pwArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TARGET_URL: targetUrl,
      PLAYWRIGHT_BASE_URL: targetUrl,
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  log("playwright exited with code", res.status);
  playwrightFailed = res.status !== 0;
  // We DO NOT exit on Playwright's exit code here — we parse the JSON
  // report and synthesize the audit summary first, then exit based on
  // the per-viewport classification.
}

if (!existsSync(REPORT_PATH)) {
  fatal(
    3,
    `no playwright JSON report at ${REPORT_PATH} — did Playwright run?`,
  );
}

let report;
try {
  report = JSON.parse(readFileSync(REPORT_PATH, "utf8"));
} catch (err) {
  fatal(3, `failed to parse ${REPORT_PATH}: ${err.message}`);
}

// ────────────────────────────────────────────────────────────────────────────
// Classify each project × test result into green / amber / red.
//
//   green   — all tests passed.
//   amber   — at least one test skipped (e.g. VOYAGE_API_KEY missing) but no
//             failures; OR a test passed only on retry.
//   red     — at least one test failed (final status).
// ────────────────────────────────────────────────────────────────────────────

/**
 * Walk the Playwright JSON report.
 * Suite shape: { suites: [ { specs: [ { tests: [ { results: [...] } ] } ] } ] }
 * Each spec.test has one entry per project (via projectId / projectName).
 */
const corroboratedPageErrors = [];

/** "interrupted" is a test the run's own time limit stopped part-way. */
function isRed(status) {
  return status === "failed" || status === "timedOut" || status === "interrupted";
}

const NEVER_RAN = "did not run";

/**
 * How a test ended. Playwright's report files a test the run never reached as
 * "skipped", like one that skips itself on purpose. The first has no result, or
 * was still expected to pass; the second is expected to be skipped. Told apart
 * since 2026-12-31: three runs their time limit cut short had read as "0 red".
 */
function endedAs(test, last) {
  if (!last) return NEVER_RAN;
  if (last.status === "skipped" && test.expectedStatus === "passed") return NEVER_RAN;
  return last.status ?? "unknown";
}

function classify(report) {
  const perProject = {}; // projectName → { specs: [{ title, status }] }

  function visitSuite(suite) {
    if (Array.isArray(suite.specs)) {
      for (const spec of suite.specs) {
        for (const t of spec.tests ?? []) {
          const proj = t.projectName ?? "unknown";
          if (!perProject[proj]) perProject[proj] = { specs: [] };
          // Final result is the latest one (after retries).
          const finalResult = (t.results ?? []).slice(-1)[0] ?? {};
          // Page errors the CJ1 gate dismissed by network corroboration
          // (tests/e2e-customer-journey/page-error-gate.ts). Collected from
          // EVERY attempt, not just the final one, and printed below with
          // their raw strings, so the class is never silently dropped.
          (t.results ?? []).forEach((r, attempt) => {
            for (const a of r.annotations ?? []) {
              if (a.type !== "page-errors-corroborated") continue;
              let parsed = null;
              try {
                parsed = JSON.parse(a.description ?? "");
              } catch {
                parsed = { count: null, entries: [], unparsed: a.description ?? "" };
              }
              corroboratedPageErrors.push({
                project: proj,
                spec: spec.title,
                attempt,
                status: r.status,
                ...parsed,
              });
            }
          });
          perProject[proj].specs.push({
            title: spec.title,
            file: spec.file,
            status: endedAs(t, (t.results ?? []).at(-1)),
            durationMs: finalResult.duration ?? 0,
            retries: Math.max(0, (t.results ?? []).length - 1),
          });
        }
      }
    }
    for (const s of suite.suites ?? []) visitSuite(s);
  }

  for (const s of report.suites ?? []) visitSuite(s);

  const summary = {};
  for (const [proj, data] of Object.entries(perProject)) {
    let red = 0,
      amber = 0,
      green = 0,
      notRun = 0;
    for (const sp of data.specs) {
      if (isRed(sp.status)) red++;
      else if (sp.status === NEVER_RAN) notRun++;
      else if (sp.status === "skipped" || sp.retries > 0) amber++;
      else green++;
    }
    const classification = red > 0 ? "red" : notRun > 0 ? "unfinished" : amber > 0 ? "amber" : "green";
    summary[proj] = {
      classification,
      counts: { red, amber, green, notRun },
      specs: data.specs,
    };
  }
  return summary;
}

const classified = classify(report);
const projectNames = Object.keys(classified).sort();

const totalReds = projectNames.filter(
  (p) => classified[p].classification === "red",
).length;
const totalAmbers = projectNames.filter(
  (p) => classified[p].classification === "amber",
).length;
const totalGreens = projectNames.filter(
  (p) => classified[p].classification === "green",
).length;

const notRun = projectNames.reduce((n, p) => n + classified[p].counts.notRun, 0);
const allTests = projectNames.reduce((n, p) => n + classified[p].specs.length, 0);
/** What went wrong, in the words the log, the summary and the issue all use. Null when nothing did. */
const reason = [
  totalReds > 0 ? `${totalReds} viewport(s) RED` : null,
  notRun > 0 ? `${totalReds > 0 ? "" : "The run stopped before it finished: "}${notRun} of ${allTests} checks never ran` : null,
  playwrightFailed && totalReds === 0 && notRun === 0 ? "Playwright failed with no red check: it could not start, or could not close down" : null,
].filter(Boolean).join(", ") || null;

log(
  `classified ${projectNames.length} projects — red=${totalReds} unfinished=${projectNames.filter((p) => classified[p].classification === "unfinished").length} amber=${totalAmbers} green=${totalGreens}`,
);

// ────────────────────────────────────────────────────────────────────────────
// Write JSON + Markdown summaries.
// ────────────────────────────────────────────────────────────────────────────

const isoDate = new Date().toISOString().replace(/[:.]/g, "-");

const summary = {
  runAt: new Date().toISOString(),
  targetUrl: targetUrl ?? "(unspecified — parsed existing report)",
  totals: { red: totalReds, amber: totalAmbers, green: totalGreens, notRun },
  reason,
  projects: classified,
  corroboratedPageErrors,
};

if (!flags["no-write"]) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const jsonOut = join(RESULTS_DIR, `${isoDate}.json`);
  writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  log("wrote", jsonOut);

  mkdirSync(DOCS_DIR, { recursive: true });
  const mdOut = join(DOCS_DIR, `customer-journey-results-${isoDate}.md`);
  const mdLines = [];
  mdLines.push(`# Customer Journey Audit — ${summary.runAt}`);
  mdLines.push("");
  mdLines.push(`**Target:** ${summary.targetUrl}`);
  mdLines.push(
    `**Totals:** ${totalGreens} green · ${totalAmbers} amber · ${totalReds} red`,
  );
  if (reason) mdLines.push(`**Why this run failed:** ${reason}`);
  mdLines.push("");
  mdLines.push("## Per-viewport classification");
  mdLines.push("");
  mdLines.push("| Project | Status | Green | Amber | Red | Never ran |");
  mdLines.push("|---|---|---|---|---|---|");
  for (const proj of projectNames) {
    const c = classified[proj];
    const icon =
      c.classification === "red"
        ? "🔴"
        : c.classification === "unfinished"
          ? "⏱️"
          : c.classification === "amber"
            ? "🟡"
            : "🟢";
    mdLines.push(
      `| \`${proj}\` | ${icon} ${c.classification} | ${c.counts.green} | ${c.counts.amber} | ${c.counts.red} | ${c.counts.notRun} |`,
    );
  }
  mdLines.push("");

  if (totalReds > 0) {
    mdLines.push("## Red details");
    mdLines.push("");
    for (const proj of projectNames) {
      const c = classified[proj];
      if (c.classification !== "red") continue;
      mdLines.push(`### \`${proj}\``);
      mdLines.push("");
      for (const sp of c.specs) {
        if (isRed(sp.status)) {
          mdLines.push(
            `- **${sp.status}** — \`${sp.title}\` (${sp.durationMs}ms, ${sp.retries} retries)`,
          );
        }
      }
      mdLines.push("");
    }
  }

  // Always printed, including when it is zero: a green run must show whether
  // the class fired and was dismissed or never fired at all.
  const corroboratedTotal = corroboratedPageErrors.reduce((n, c) => n + (c.count ?? 0), 0);
  mdLines.push("## Page errors dismissed by network corroboration");
  mdLines.push("");
  mdLines.push(
    `WebKit "due to access control checks" errors on the walk's own origin whose path completed 2xx in the same attempt (tests/e2e-customer-journey/page-error-gate.ts). Any other page error still fails the walk. **Total dismissed: ${corroboratedTotal}** across ${corroboratedPageErrors.length} attempt(s).`,
  );
  mdLines.push("");
  if (corroboratedPageErrors.length > 0) {
    mdLines.push("| Project | Attempt | Attempt result | Dismissed |");
    mdLines.push("|---|---|---|---|");
    for (const c of corroboratedPageErrors) {
      mdLines.push(`| \`${c.project}\` | ${c.attempt} | ${c.status} | ${c.count ?? "?"} |`);
    }
    mdLines.push("");
    mdLines.push("<details><summary>Raw error strings, with the status that corroborated each</summary>");
    mdLines.push("");
    for (const c of corroboratedPageErrors) {
      for (const e of c.entries ?? []) {
        mdLines.push(`- \`${c.project}\` #${c.attempt}: \`${e.raw}\` ← ${e.status} on \`${e.key}\``);
      }
      if (c.unparsed) mdLines.push(`- \`${c.project}\` #${c.attempt}: (unparsed) ${c.unparsed}`);
    }
    mdLines.push("");
    mdLines.push("</details>");
    mdLines.push("");
  }

  writeFileSync(mdOut, mdLines.join("\n"));
  log("wrote", mdOut);
}

// ────────────────────────────────────────────────────────────────────────────
// Exit code drives the CI workflow's pass/fail signal.
// ────────────────────────────────────────────────────────────────────────────

if (reason) {
  // The workflow puts this in the issue it opens.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `reason=${reason}\n`);
  log(`exiting 2 — ${reason}`);
  process.exit(2);
}
log("exiting 0 — no red viewports");
process.exit(0);
