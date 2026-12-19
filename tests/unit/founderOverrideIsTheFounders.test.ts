/**
 * "Did the founder override this decision?" has one answer, and a machine
 * stamp is never it.
 *
 * decisions_inbox_items.founder_override_action holds a founder's reversal,
 * rejection reason, custom action or chosen option, AND three machine stamps:
 * the executor's `[AUTO] …` / `[AUTO-REJECT] …` and the decision default's
 * `[DEFAULT after Nd] …`. Every reader asked "is it non-null?", so the model's
 * own decisions were counted, graded, taught and displayed as the founder's.
 *
 * This gate:
 *  1. derives the stamp templates from the WRITERS' own source, so a new stamp
 *     that `isFounderOverride` does not recognise turns it red;
 *  2. pins the SQL twin to the same prefix list (the real-DB twin of this file,
 *     founderOverrideSqlMatchesPredicate.realdb.test.ts, evaluates it);
 *  3. reads EVERY file under server/, shared/ and client/src that names the
 *     column, requires each to be classified below, and forbids the bare
 *     null-test shapes (including through a select alias) everywhere.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { stripComments } from "../helpers/stripComments";
import { isFounderOverride, MACHINE_RESOLUTION_STAMP_PREFIXES } from "../../shared/decisions/founderOverride";
import { founderOverrideRecorded } from "../../server/services/decisions/founderOverrideSql";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
// This gate walks server/, shared/ and client/src; under the coverage run that does
// not fit the suite's 30s default, and a killed gate reports nothing about what it guards.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === "node_modules" || name.startsWith(".")) continue;
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(p) && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

// The column by name (any casing, so the pax-traces projection
// `decisionFounderOverrideAction` counts), or a call of the canonical rule: a
// reader converted to the rule may no longer spell the column at all.
const COLUMN = /founderoverrideaction|founder_override_action|isFounderOverride|founderOverrideRecorded/i;

/**
 * Every file that names the column, and what it does with it. A file that
 * starts naming the column without being added here fails the population test.
 */
const CLASSIFIED: Record<string, "schema" | "writer" | "canonical" | "reader-specific"> = {
  "shared/schema/founder-intelligence.ts": "schema",
  "shared/decisions/founderOverride.ts": "canonical",
  "server/services/decisions/founderOverrideSql.ts": "canonical",
  // Writers. The executor and decisionsInbox write the machine stamps.
  "server/services/autonomousDecisionExecutor.ts": "writer",
  "server/services/decisionsInbox.ts": "writer",
  "server/services/decisionDefaults.ts": "writer",
  "server/services/solene/letterReply.ts": "writer",
  "server/routes-founder-intelligence.ts": "writer",
  // Readers that ask "did the founder override?": must use the canonical rule.
  "server/services/founderNarrative.ts": "canonical",
  "server/services/companyMind.ts": "canonical",
  "server/services/strategicProposals.ts": "canonical",
  "server/services/autonomyHealth.ts": "canonical",
  "server/services/promptEvolutionMetaAgent.ts": "canonical",
  "server/services/agentMemoryConsolidation.ts": "canonical",
  "server/services/systemTrends.ts": "canonical",
  "server/services/trustEvolution.ts": "canonical",
  "client/src/pages/founder-decisions.tsx": "canonical",
  "client/src/pages/founder/pax-traces.tsx": "canonical",
  // Readers that match one specific founder value, which no stamp can equal.
  "server/services/countySupply/countySupplyBoard.ts": "reader-specific", // includes("option:decline")
  "server/routes-pax-traces.ts": "reader-specific", // projects the raw value to pax-traces.tsx, which judges it
  "server/services/costDecisionCards.ts": "reader-specific", // names it in prose only
};

const FILES = [...walk("server"), ...walk("shared"), ...walk("client/src")];
const naming = new Map<string, string>();
for (const f of FILES) {
  const raw = readFileSync(f, "utf8");
  if (COLUMN.test(raw)) naming.set(f, raw);
}

describe("a machine stamp is never a founder override", () => {
  it("recognises every stamp template the writers actually write", () => {
    // Every template literal assigned to the column, read from the writers.
    const templates: string[] = [];
    for (const [file, raw] of naming) {
      if (CLASSIFIED[file] !== "writer") continue;
      const src = stripComments(raw);
      for (const m of src.matchAll(/founderOverrideAction\s*:\s*`([^`]*)`/g)) templates.push(m[1]);
    }
    expect(templates.length).toBeGreaterThanOrEqual(3);
    const stamps = templates.filter((t) => t.startsWith("["));
    expect(stamps.length).toBeGreaterThanOrEqual(3);
    for (const t of stamps) {
      // Fill each ${…} with a plausible value, including an empty one.
      for (const fill of ["", "approve the refund", "7"]) {
        const value = t.replace(/\$\{[^}]*\}/g, fill);
        expect(isFounderOverride(value), `${t} filled with "${fill}"`).toBe(false);
      }
    }
  });

  it("keeps every founder value a founder override", () => {
    for (const v of ["reverse", "reject", "option:a — Approve", "option:decline — No", "Too risky this quarter", "lower it to $400"]) {
      expect(isFounderOverride(v), v).toBe(true);
    }
    expect(isFounderOverride(null)).toBe(false);
    expect(isFounderOverride(undefined)).toBe(false);
    expect(isFounderOverride("")).toBe(false);
  });

  it("the SQL twin is built from the same prefix list", () => {
    const q = new PgDialect().sqlToQuery(founderOverrideRecorded(sql`v`));
    expect(q.params).toEqual([...MACHINE_RESOLUTION_STAMP_PREFIXES]);
    expect(q.sql.match(/NOT starts_with\(v, \$\d+\)/g)?.length).toBe(MACHINE_RESOLUTION_STAMP_PREFIXES.length);
    expect(q.sql).toContain("v IS NOT NULL AND v <> ''");
  });

  it("reads every file that names the column, and each is classified", () => {
    expect(FILES.length).toBeGreaterThan(1500);
    const unclassified = [...naming.keys()].filter((f) => !(f in CLASSIFIED));
    expect(unclassified).toEqual([]);
    const gone = Object.keys(CLASSIFIED).filter((f) => !naming.has(f));
    expect(gone).toEqual([]);
  });

  it("no file tests the column (or a select alias of it) for null or truthiness", () => {
    const offences: string[] = [];
    for (const [file, raw] of naming) {
      if (CLASSIFIED[file] === "canonical" && file.startsWith("shared/decisions")) continue;
      const src = stripComments(raw);
      const names = ["founderOverrideAction", "decisionFounderOverrideAction"];
      for (const m of src.matchAll(/(\w+)\s*:\s*decisionsInboxItems\.founderOverrideAction\b/g)) names.push(m[1]);
      for (const n of new Set(names)) {
        const shapes = [
          new RegExp(`isNotNull\\(\\s*[\\w.]*\\b${n}\\s*\\)`),
          new RegExp(`\\.${n}\\s*(?:!=|!==|==|===)\\s*(?:null|undefined)`),
          new RegExp(`\\.${n}\\s*&&`),
          new RegExp(`\\.${n}\\s*\\?(?![.?])`),
          new RegExp(`!\\s*[\\w.]*\\.${n}\\b`),
          new RegExp(`\\bif\\s*\\(\\s*[\\w.]*\\.${n}\\s*\\)`),
        ];
        for (const re of shapes) {
          const hit = src.match(re);
          if (hit) offences.push(`${file}: ${hit[0]}`);
        }
      }
      const rawSql = src.match(/founder_override_action\s+is\s+(?:not\s+)?null/i);
      if (rawSql) offences.push(`${file}: ${rawSql[0]}`);
    }
    expect(offences).toEqual([]);
  });

  it("every canonical reader actually consumes the rule", () => {
    const readers = Object.entries(CLASSIFIED).filter(([f, k]) => k === "canonical" && !f.includes("/decisions/founderOverride"));
    expect(readers.length).toBeGreaterThanOrEqual(10);
    for (const [file] of readers) {
      const src = stripComments(naming.get(file) ?? "");
      expect(src, file).toMatch(/\b(?:isFounderOverride|founderOverrideRecorded)\(/);
    }
  });
});
