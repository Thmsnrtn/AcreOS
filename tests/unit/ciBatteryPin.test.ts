/**
 * The CI battery must BE the CI gate set, not an approximation of it.
 *
 * `scripts/run-ci-battery.mjs` exists because `npm run check` is not what
 * CI runs (gate-integrity audit, 2026-12-01): check is the 36-leg
 * typecheck/ratchet chain, and CI additionally gates on ESLint, the
 * truth-engine audits, sitemap freshness, the build, both bundle
 * budgets, route closure, coverage, schema-column validation, and the
 * npm-audit gate — plus conditional and not-locally-reproducible legs.
 * Before the battery existed, every local run was a hand-rolled subset,
 * which is how the 2026-11-15 #584 failure happened: a leg that only
 * fires inside CI's chain is invisible to a partial local battery.
 *
 * This file pins the battery's SHAPE, the same way ghostFieldGate.test.ts
 * pins that gate's shape. The drift it exists to catch is silent: a leg
 * added to the battery (or dropped from it) without a matching,
 * deliberate edit here; a `check` chain leg the battery stops covering;
 * a not-reproducible leg losing its named reason and becoming a silent
 * skip. Counts and timings are not pinned — the leg SET is.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const BATTERY = fs.readFileSync(path.join(ROOT, "scripts/run-ci-battery.mjs"), "utf8");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

/** The CI-only legs the battery adds on top of the `check` chain.
 *  Changing the battery's run list without changing this list — in the
 *  same commit, on purpose — is exactly the drift this pin exists to
 *  make loud. */
const PINNED_CI_ONLY_LEGS = [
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

/** Conditional legs: locally reproducible only with extra environment,
 *  so the battery names them (with the reason) whenever they don't run. */
const PINNED_CONDITIONAL_LEGS = ["db-tests", "eval-gate", "playwright-suites"];

/** Legs no local run can reproduce. The battery must NAME each one, with
 *  the workflow that owns it, in every run's output. */
const PINNED_NOT_REPRODUCIBLE_LEGS = ["codeql", "trivy-image", "trivy-fs", "migrate-mirror-diff"];

function extractIdList(source: string, name: string): string[] {
  const match = source.match(new RegExp(`export const ${name} = (\\[[\\s\\S]*?\\]);`));
  if (!match) throw new Error(`${name} not found in scripts/run-ci-battery.mjs`);
  // The battery's arrays are JS literals and may carry a trailing comma;
  // strip it so the list parses as JSON.
  return JSON.parse(match[1].replace(/,(\s*\])/, "$1")) as string[];
}

function extractBlock(source: string, startMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`${startMarker} not found in scripts/run-ci-battery.mjs`);
  const end = source.indexOf("\n};", start);
  if (end < 0) throw new Error(`${startMarker} block is not terminated`);
  return source.slice(start, end);
}

const RUN_LEG_IDS = extractIdList(BATTERY, "RUN_LEG_IDS");
const CONDITIONAL_LEG_IDS = extractIdList(BATTERY, "CONDITIONAL_LEG_IDS");
const NOT_REPRODUCIBLE_LEG_IDS = extractIdList(BATTERY, "NOT_REPRODUCIBLE_LEG_IDS");

const chainLegs: string[] = (PKG.scripts.check as string).split("&&").map((part: string) => {
  const m = part.trim().match(/^npm run (\S+)$/);
  if (!m) throw new Error(`unparseable check-chain leg: ${part}`);
  return m[1];
});

describe("the battery is wired", () => {
  it("is the check:full npm script", () => {
    // A battery nothing runs by name is a file, not an entrypoint.
    expect(PKG.scripts["check:full"]).toBe("node scripts/run-ci-battery.mjs");
  });

  it("inherits the check chain wholesale, never re-enumerated", () => {
    // The battery's first leg must be `npm run check` itself. A battery
    // that re-lists the chain's legs would drift from the chain the
    // first time a leg is added to package.json and not to the battery —
    // the precise failure this fix exists to prevent.
    expect(RUN_LEG_IDS[0]).toBe("check");
    expect(BATTERY).toContain('commands: ["npm run check"]');
  });
});

describe("the battery's leg set equals the check chain plus the named CI-only legs", () => {
  it("expands to exactly chain ∪ CI-only, no more and no less", () => {
    const expanded = new Set([...chainLegs, ...RUN_LEG_IDS.filter((id) => id !== "check")]);
    const expected = new Set([...chainLegs, ...PINNED_CI_ONLY_LEGS]);
    expect([...expanded].sort()).toEqual([...expected].sort());
  });

  it("covers every leg of the check chain", () => {
    // Redundant with the expansion equality while the chain is inherited
    // wholesale — and deliberately so: if a future edit ever replaces
    // the wholesale `npm run check` leg with an enumeration, this is the
    // assertion that names the uncovered leg.
    for (const leg of chainLegs) {
      expect(PKG.scripts[leg], `check-chain leg ${leg} is not an npm script`).toBeDefined();
    }
    expect(chainLegs.length).toBeGreaterThan(0);
  });

  it("references only npm scripts that exist", () => {
    const legsBlock = extractBlock(BATTERY, "const LEGS = {");
    const commands = [...legsBlock.matchAll(/"npm run ([a-z0-9:./-]+)"/g)].map((m) => m[1]);
    expect(commands.length).toBeGreaterThan(0);
    for (const script of commands) {
      expect(PKG.scripts[script], `battery invokes npm run ${script}, which does not exist`).toBeDefined();
    }
  });

  it("defines exactly the legs its lists name", () => {
    const legsBlock = extractBlock(BATTERY, "const LEGS = {");
    const defined = [...legsBlock.matchAll(/^\s*"([^"]+)":\s*\{/gm)].map((m) => m[1]);
    const listed = [...RUN_LEG_IDS, ...CONDITIONAL_LEG_IDS];
    expect([...defined].sort()).toEqual([...listed].sort());
  });
});

describe("legs that do not run are named, never silently skipped", () => {
  it("pins the conditional leg set", () => {
    expect([...CONDITIONAL_LEG_IDS].sort()).toEqual([...PINNED_CONDITIONAL_LEGS].sort());
  });

  it("pins the not-reproducible leg set, each with a reason naming its owning workflow", () => {
    expect([...NOT_REPRODUCIBLE_LEG_IDS].sort()).toEqual([...PINNED_NOT_REPRODUCIBLE_LEGS].sort());
    const reasonsBlock = extractBlock(BATTERY, "const NOT_REPRODUCIBLE = {");
    const reasoned = [...reasonsBlock.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);
    expect([...reasoned].sort()).toEqual([...PINNED_NOT_REPRODUCIBLE_LEGS].sort());
    // A reason that does not name the owning workflow is a skip with
    // better manners — the reader still cannot find the real gate.
    // (Segment-based, not line-based: a reason may wrap across lines.)
    for (const id of PINNED_NOT_REPRODUCIBLE_LEGS) {
      const start = reasonsBlock.indexOf(`"${id}":`);
      expect(start, `${id} has no reason entry`).toBeGreaterThanOrEqual(0);
      const rest = reasonsBlock.slice(start);
      const nextKey = rest.indexOf("\n  \"", 1);
      const segment = nextKey > 0 ? rest.slice(0, nextKey) : rest;
      expect(segment, `${id}'s reason does not name its owning workflow`).toContain(".yml");
    }
  });

  it("prints its skips and its not-reproduced legs in every run's summary", () => {
    expect(BATTERY).toContain("NOT RUN:");
    expect(BATTERY).toContain("NOT REPRODUCED LOCALLY (named, never silent");
  });
});
