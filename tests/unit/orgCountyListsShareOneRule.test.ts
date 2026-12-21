/**
 * Every surface that lists "the counties this org holds" goes through one
 * rule, server/services/inventoryCounties.ts: live parcels only, one county
 * however its name was typed.
 *
 * Each surface used to run its own GROUP BY over the raw (state, county). The
 * Map door's "Your counties" and the monthly market report both listed
 * counties held only by deleted parcels, and both split "Travis" / "TRAVIS"
 * into separate entries. A third copy (prospectIntelligence's county scan)
 * padded each county with invented figures and had no caller; it is deleted.
 *
 * The population is every server file, not a list of the files fixed here: a
 * new surface that groups the org's own parcels by county without the rule is
 * the thing that fails.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const RULE_FILE = "server/services/inventoryCounties.ts";
const ADOPTERS = ["server/routes-market-heat.ts", "server/services/marketReportGenerator.ts"];

function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(full);
      } else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
        out.push(path.relative(ROOT, full));
      }
    }
  };
  walk(path.join(ROOT, "server"));
  return out.sort();
}

const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

/**
 * True when some query groups parcels by county (either argument order) AND
 * that same query scopes to ONE org. The unit is the query, not the file: a
 * file may hold a cross-org consent rollup grouped by county next to an
 * unrelated one-org read, and that is not this defect. A query runs from its
 * `db.select` / `db.selectDistinct` to the groupBy.
 */
function groupsOrgParcelsByCounty(src: string): boolean {
  const groupRe = /groupBy\(\s*properties\.(?:county|state)\b[^)]*properties\.(?:county|state)\b/g;
  const startRe = /\b(?:db|tx)\s*\.\s*select(?:Distinct)?\b/g;
  for (const g of src.matchAll(groupRe)) {
    let start = -1;
    for (const m of src.matchAll(startRe)) {
      if (m.index! < g.index!) start = m.index!;
      else break;
    }
    // A groupBy with no query start before it is a shape this gate cannot
    // bound: count it, never skip it.
    const span = start < 0 ? src.slice(0, g.index) : src.slice(start, g.index);
    if (/eq\(\s*properties\.organizationId\b/.test(span)) return true;
  }
  return false;
}

describe("org county lists share one rule", () => {
  it("reads the whole server tree", () => {
    const files = serverFiles();
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(RULE_FILE);
    for (const f of ADOPTERS) expect(files).toContain(f);
  });

  it("no server file groups ONE org's parcels by raw county outside the rule", () => {
    const offenders = serverFiles().filter((f) => f !== RULE_FILE && groupsOrgParcelsByCounty(read(f)));
    expect(offenders, "Group the org's counties through orgInventoryCounties (server/services/inventoryCounties.ts)").toEqual([]);
  });

  it("the predicate is not vacuous: the shape it forbids is recognised", () => {
    const shape = "db.select().from(properties).where(eq(properties.organizationId, orgId)).groupBy(properties.state, properties.county)";
    expect(groupsOrgParcelsByCounty(shape)).toBe(true);
    expect(groupsOrgParcelsByCounty(shape.replace("groupBy(properties.state, properties.county)", "groupBy(properties.county, properties.state)"))).toBe(true);
    // A cross-org consent rollup is a different question and stays legal...
    const crossOrg = shape.replace("eq(properties.organizationId, orgId)", "inArray(properties.organizationId, consenting)");
    expect(groupsOrgParcelsByCounty(crossOrg)).toBe(false);
    // ...even beside an unrelated one-org read in the same file, in either order.
    const oneOrgRead = "await db.select().from(properties).where(eq(properties.organizationId, orgId));";
    expect(groupsOrgParcelsByCounty(`${oneOrgRead}\n${crossOrg}`)).toBe(false);
    expect(groupsOrgParcelsByCounty(`${crossOrg}\n${oneOrgRead}`)).toBe(false);
    // A transaction-scoped query is still a query.
    expect(groupsOrgParcelsByCounty(shape.replace("db.select()", "tx.select()"))).toBe(true);
  });

  it("the rule itself folds case and spaces and leaves deleted parcels out", () => {
    const src = read(RULE_FILE);
    expect(src).toContain("upper(trim(${properties.state}))");
    expect(src).toContain("lower(trim(${properties.county}))");
    expect(src).toMatch(/ne\(\s*properties\.status,\s*"deleted"\s*\)/);
  });

  it("each surface that lists the org's counties calls the rule", () => {
    for (const f of ADOPTERS) {
      expect(read(f), `${f} lists the org's counties without the shared rule`).toMatch(/\borgInventoryCounties\(/);
    }
  });

  it("the invented county scan stays deleted", () => {
    const src = read("server/services/prospectIntelligence.ts");
    expect(src).not.toMatch(/scanOrganizationCounties/);
    expect(src).not.toMatch(/averagePricePerAcre:\s*2500/);
  });
});
