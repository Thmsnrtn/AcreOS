#!/usr/bin/env node
/**
 * The local CI battery — `npm run check:full`.
 *
 * WHY THIS EXISTS (gate-integrity audit, 2026-12-01, hidden record
 * gate-integrity-audit-2026-12.md): `npm run check` is NOT what CI runs.
 * `check` is the 36-leg typecheck/ratchet chain, and test.yml's
 * typecheck-fly job runs it verbatim — but a PR is additionally gated on
 * ESLint, both truth-engine audits, sitemap freshness, the production
 * build, both bundle budgets, route closure, the coverage ratchet, the
 * full vitest suite against a real database, schema build-from-repo,
 * schema-column validation, the npm-audit gate, CodeQL, both Trivy
 * scans, the migrate-mirror diff check, the mobile E2E suite, the
 * customer-surface walks, and (path-filtered) the AI eval gate. Until
 * this script existed, NO repo-owned entrypoint assembled that set —
 * every local "battery" was a hand-rolled approximation, which is
 * exactly the failure shape of the 2026-11-15 #584 lesson (a leg that
 * only fires inside CI's chain is invisible to a partial local run).
 *
 * WHAT THIS SCRIPT IS: the locally-reproducible legs of PR CI, in CI
 * order, as one command. The `check` chain is invoked WHOLESALE
 * (`npm run check`), never re-enumerated here — re-enumerating it would
 * create the very drift this script exists to kill. The pin test
 * (tests/unit/ciBatteryPin.test.ts) locks the leg lists below to the
 * `check` chain plus the named CI-only legs, so the battery and CI
 * cannot silently drift apart.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: legs that are not locally
 * reproducible BY NATURE (external scanners, a PR-base-relative diff
 * gate) are NAMED in every run's output with the workflow that owns
 * them — never silently skipped. Legs that are reproducible only with
 * extra environment (a real Postgres+pgvector, Playwright browsers, a
 * path-filtered trigger) are CONDITIONAL: they run when their
 * condition holds and are named with the reason when it does not.
 *
 * Usage:
 *   node scripts/run-ci-battery.mjs [--fail-fast] [--with-eval]
 *                                   [--with-e2e] [--only id,id]
 *                                   [--skip id,id] [--list]
 *
 * Exit codes: 0 = every leg that ran passed · 1 = a leg failed ·
 * 2 = the battery's own leg tables are inconsistent (the pin test's
 * invariant, also enforced here so a hand-run sees it too).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Leg id lists. These three arrays are PINNED by
// tests/unit/ciBatteryPin.test.ts — editing them without updating the pin
// (in the same commit, deliberately) fails the test suite. Keep them
// JSON-shaped (double-quoted strings only) so the pin can parse them.
// ---------------------------------------------------------------------------

/** Legs that always run, in CI order. The first entry is the whole
 *  `check` chain, inherited wholesale from package.json. */
export const RUN_LEG_IDS = [
  "check",
  "lint",
  "truth-engine:audit",
  "truth-engine:audit-learn",
  "sitemap-check",
  "build",
  "bundle-customer",
  "bundle-founder",
  "route-closure",
  "test:coverage",
  "schema-column-refs",
  "npm-audit-gate",
];

/** Legs that run only when their stated condition holds; otherwise they
 *  are reported as named skips, with the reason, in every run. */
export const CONDITIONAL_LEG_IDS = [
  "db-tests",
  "eval-gate",
  "playwright-suites",
];

/** Legs no local run can reproduce. Named in every run's output with
 *  the workflow that owns them — never silently skipped. */
export const NOT_REPRODUCIBLE_LEG_IDS = [
  "codeql",
  "trivy-image",
  "trivy-fs",
  "migrate-mirror-diff",
];

// ---------------------------------------------------------------------------
// Leg definitions.
// ---------------------------------------------------------------------------

/** The npm-audit gate exactly as security.yml runs it — NOT
 *  `npm run audit:security`, which is a different, cruder threshold
 *  check. `npm audit` exits non-zero when it finds vulnerabilities;
 *  CI tolerates that (`|| true`) because the GATE is the verdict. */
function runNpmAuditGate() {
  const dir = mkdtempSync(path.join(tmpdir(), "acreos-ci-battery-"));
  const report = path.join(dir, "npm-audit-report.json");
  try {
    const audit = spawnSync("npm", ["audit", "--json"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!audit.stdout) {
      console.error("npm audit produced no report — the gate cannot run.");
      return 1;
    }
    writeFileSync(report, audit.stdout);
    const gate = spawnSync(
      "node",
      [
        "scripts/npm-audit-gate.mjs",
        report,
        "security/npm-audit-accepted.json",
        "package-lock.json",
      ],
      { stdio: "inherit" },
    );
    return gate.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LEGS = {
  // test.yml "TypeScript check + ratchets" — the 36-leg chain, wholesale.
  "check": {
    title: "npm run check — the full 36-leg typecheck/ratchet chain",
    workflow: "test.yml (typecheck-fly)",
    commands: ["npm run check"],
  },
  // ci.yml "Lint & Type Check" job, in its step order.
  "lint": {
    title: "ESLint (blocking)",
    workflow: "ci.yml (lint-and-typecheck)",
    commands: ["npm run lint"],
  },
  "truth-engine:audit": {
    title: "Truth-engine audit — public claims",
    workflow: "ci.yml (lint-and-typecheck)",
    commands: ["npm run truth-engine:audit"],
  },
  "truth-engine:audit-learn": {
    title: "Truth-engine audit — learn pages",
    workflow: "ci.yml (lint-and-typecheck)",
    commands: ["npm run truth-engine:audit-learn"],
  },
  "sitemap-check": {
    title: "Sitemap freshness check",
    workflow: "ci.yml (lint-and-typecheck)",
    commands: ["node scripts/generate-sitemap.mjs --check"],
  },
  "build": {
    title: "Production build (precondition for the bundle/route legs)",
    workflow: "ci.yml (lint-and-typecheck + build)",
    commands: ["npm run build"],
  },
  "bundle-customer": {
    title: "Bundle budget — customer output",
    workflow: "ci.yml (build)",
    commands: ["node scripts/check-bundle-size.js --require-graph"],
  },
  "bundle-founder": {
    title: "Bundle budget — founder output",
    workflow: "ci.yml (build)",
    commands: ["node scripts/check-bundle-size.js --output founder"],
  },
  "route-closure": {
    title: "Route closure",
    workflow: "ci.yml (build)",
    commands: ["node scripts/check-route-closure.mjs"],
  },
  // ci.yml "Coverage ratchet (blocking)".
  "test:coverage": {
    title: "Coverage ratchet (vitest --coverage, thresholds in vitest.config.ts)",
    workflow: "ci.yml (coverage)",
    commands: ["npm run test:coverage"],
  },
  // schema-validation.yml — no npm script exists for this in CI either;
  // the workflow invokes the file directly, and so does the battery.
  "schema-column-refs": {
    title: "Schema column-reference validation",
    workflow: "schema-validation.yml",
    commands: ["npx tsx scripts/validate-schema-column-refs.ts"],
  },
  "npm-audit-gate": {
    title: "npm-audit gate (assessed exceptions, exactly as security.yml runs it)",
    workflow: "security.yml (npm-audit)",
    run: runNpmAuditGate,
  },
  // test.yml test-fly shards: real Postgres+pgvector + the full suite
  // with ACREOS_REQUIRE_REAL_DB=1. Without the database this leg is NOT
  // equivalent — DB suites skip silently — so it is conditional on
  // DATABASE_URL rather than run in a degraded form that reads as green.
  "db-tests": {
    title: "Schema build-from-repo + full vitest suite against a real Postgres+pgvector",
    workflow: "test.yml (test-fly, 3 shards)",
    condition: () =>
      process.env.DATABASE_URL
        ? null
        : "DATABASE_URL is not set — without a real Postgres+pgvector this leg is not equivalent (DB suites skip silently), so it is named here instead of run degraded",
    commands: ["npm run db:build-from-repo", "npx vitest run"],
    env: { ACREOS_REQUIRE_REAL_DB: "1" },
  },
  // eval.yml is manual-only (workflow_dispatch): a measured run is billed model spend.
  "eval-gate": {
    title: "AI eval gate",
    workflow: "eval.yml (manual dispatch only)",
    condition: (flags) =>
      flags.withEval
        ? null
        : "CI runs this only when someone dispatches eval.yml by hand (model spend) — pass --with-eval to run it here",
    commands: ["npm run eval:gate"],
  },
  // e2e-mobile.yml + customer-surface-monitor.yml: built app + seeded
  // database + Playwright browsers.
  "playwright-suites": {
    title: "Mobile E2E + a11y (customer-surface walks run in the same harness family)",
    workflow: "e2e-mobile.yml / customer-surface-monitor.yml",
    condition: (flags) =>
      flags.withE2e
        ? null
        : "needs the built app, a seeded database and Playwright browsers — pass --with-e2e in an environment that has them",
    commands: ["npm run test:e2e:mobile"],
  },
};

/** Why each not-reproducible leg cannot run here, and who owns it. */
const NOT_REPRODUCIBLE = {
  "codeql": "external scanner (GitHub CodeQL) — security.yml owns it",
  "trivy-image": "external scanner over a fresh container image — security.yml owns it",
  "trivy-fs": "external scanner (vuln/secret/misconfig) — security.yml owns it",
  "migrate-mirror-diff":
    "defined relative to the PR base SHA (migrate-mirror-check.yml); the local approximation is: if you touched migrations/*.sql you must also touch scripts/migrate.mjs — the content-level mirror itself is leg 4 of `npm run check`",
};

// ---------------------------------------------------------------------------
// Runner.
// ---------------------------------------------------------------------------

function assertLegTablesConsistent() {
  const listed = [...RUN_LEG_IDS, ...CONDITIONAL_LEG_IDS];
  const defined = Object.keys(LEGS);
  const problems = [];
  for (const id of listed) {
    if (!defined.includes(id)) problems.push(`leg "${id}" is listed but has no definition`);
  }
  for (const id of defined) {
    if (!listed.includes(id)) problems.push(`leg "${id}" is defined but appears in no leg list`);
  }
  for (const id of NOT_REPRODUCIBLE_LEG_IDS) {
    if (!NOT_REPRODUCIBLE[id]) problems.push(`not-reproducible leg "${id}" has no named reason`);
  }
  return problems;
}

function parseFlags(argv) {
  const flags = { failFast: false, withEval: false, withE2e: false, list: false, only: null, skip: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--fail-fast") flags.failFast = true;
    else if (arg === "--with-eval") flags.withEval = true;
    else if (arg === "--with-e2e") flags.withE2e = true;
    else if (arg === "--list") flags.list = true;
    else if (arg === "--only") flags.only = new Set((argv[++i] ?? "").split(",").filter(Boolean));
    else if (arg === "--skip") for (const id of (argv[++i] ?? "").split(",").filter(Boolean)) flags.skip.add(id);
    else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return flags;
}

function runCommands(leg) {
  for (const command of leg.commands) {
    console.log(`\n$ ${command}`);
    const result = spawnSync(command, {
      shell: true,
      stdio: "inherit",
      env: { ...process.env, ...(leg.env ?? {}) },
    });
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

function main() {
  const problems = assertLegTablesConsistent();
  if (problems.length > 0) {
    console.error("CI battery leg tables are inconsistent (the ciBatteryPin invariant):");
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(2);
  }

  const flags = parseFlags(process.argv.slice(2));

  if (flags.list) {
    console.log("Always run:      " + RUN_LEG_IDS.join(", "));
    console.log("Conditional:     " + CONDITIONAL_LEG_IDS.join(", "));
    console.log("Not reproduced:  " + NOT_REPRODUCIBLE_LEG_IDS.join(", "));
    return;
  }

  const results = [];
  const namedSkips = [];

  const runLeg = (id) => {
    const leg = LEGS[id];
    console.log(`\n=== [${id}] ${leg.title} — ${leg.workflow} ===`);
    const started = Date.now();
    const status = leg.run ? leg.run() : runCommands(leg);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    results.push({ id, status, seconds });
    if (status !== 0) {
      console.error(`--- [${id}] FAILED (exit ${status}, ${seconds}s) ---`);
      return false;
    }
    console.log(`--- [${id}] passed (${seconds}s) ---`);
    return true;
  };

  let failed = false;
  for (const id of RUN_LEG_IDS) {
    if (flags.only && !flags.only.has(id)) continue;
    if (flags.skip.has(id)) {
      namedSkips.push(`${id} — skipped by --skip (operator's explicit choice)`);
      continue;
    }
    if (!runLeg(id)) {
      failed = true;
      if (flags.failFast) break;
    }
  }

  if (!failed || !flags.failFast) {
    for (const id of CONDITIONAL_LEG_IDS) {
      if (flags.only && !flags.only.has(id)) continue;
      if (flags.skip.has(id)) {
        namedSkips.push(`${id} — skipped by --skip (operator's explicit choice)`);
        continue;
      }
      const reason = LEGS[id].condition(flags);
      if (reason) {
        namedSkips.push(`${id} — NOT RUN: ${reason}`);
        continue;
      }
      if (!runLeg(id)) {
        failed = true;
        if (flags.failFast) break;
      }
    }
  }

  console.log("\n================ CI BATTERY SUMMARY ================");
  for (const r of results) {
    console.log(`${r.status === 0 ? "PASS" : "FAIL"}  ${r.id} (${r.seconds}s)`);
  }
  if (namedSkips.length > 0) {
    console.log("\nNamed skips (conditional legs whose condition did not hold):");
    for (const s of namedSkips) console.log(`  - ${s}`);
  }
  console.log("\nNOT REPRODUCED LOCALLY (named, never silent — CI still gates on these):");
  for (const id of NOT_REPRODUCIBLE_LEG_IDS) {
    console.log(`  - ${id}: ${NOT_REPRODUCIBLE[id]}`);
  }
  console.log("=====================================================");

  if (failed) {
    console.error("\nCI battery: FAILED — at least one leg above failed.");
    process.exit(1);
  }
  console.log("\nCI battery: every leg that ran passed.");
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) main();
