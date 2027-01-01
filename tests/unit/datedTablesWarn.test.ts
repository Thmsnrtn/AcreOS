/**
 * A dated table of rates warns the founder before it runs out.
 *
 * 2027-01-01: the Washington and Rhode Island transfer-tax brackets, and the
 * Tax page's checked years, all ended on 2026-12-31 and nothing had said so.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

import { datedTables } from "../../server/services/datedTables";
import { datedTablesDetector } from "../../server/services/audit/detectors/datedTablesDetector";
import { datedTransferTaxRules, transferTaxRuleFor } from "../../shared/regulatory/transferTax";
import { addDaysIso } from "../../shared/dates/calendar";
import { TAX_TABLE_YEARS } from "../../server/services/taxOptimizer";
import { SUPPORTED_TAX_YEARS } from "../../server/services/founder/taxRules";
import { setSimulatedClockOffset } from "../../server/utils/clock";

/** How long before the last day the warning opens. */
const LEAD_DAYS = 45;
const ROOT = path.resolve(__dirname, "../..");
const at = (day: string, time = "12:00:00Z") => setSimulatedClockOffset(Date.parse(`${day}T${time}`) - Date.now());
const keys = async () => (await datedTablesDetector.run()).map((f) => f.dedupeKey);
afterEach(() => setSimulatedClockOffset(0));

const table = async (key: string) => (await datedTables()).find((t) => t.key === key)!;

describe("a dated table warns before it runs out", () => {
  it("is quiet until the lead time, then open up to the last day and after it", async () => {
    for (const t of await datedTables()) {
      const key = `${t.key}:${t.lastDay}`;
      at(addDaysIso(t.lastDay, -LEAD_DAYS - 2));
      expect(await keys(), `${t.key} early`).not.toContain(key);
      at(addDaysIso(t.lastDay, -LEAD_DAYS + 1));
      expect(await keys(), `${t.key} inside the lead time`).toContain(key);
      at(addDaysIso(t.lastDay, 200));
      expect(await keys(), `${t.key} long after`).toContain(key);
    }
  });

  it("says 'run out' on the last day itself, and 'ran out' the day after", async () => {
    const t = await table("sales_tax_estimate");
    const title = async () => (await datedTablesDetector.run()).find((f) => f.dedupeKey.startsWith("sales_tax_estimate"))!.title;
    at(t.lastDay, "23:00:00Z");
    expect(await title()).toBe(`Tax page rates run out on ${t.lastDay}`);
    at(addDaysIso(t.lastDay, 1), "00:30:00Z");
    expect(await title()).toBe(`Tax page rates ran out on ${t.lastDay}`);
  });

  it("a list of years ends with its last year", async () => {
    expect((await table("sales_tax_estimate")).lastDay).toBe(`${Math.max(...TAX_TABLE_YEARS)}-12-31`);
    expect((await table("founder_tax_rules")).lastDay).toBe(`${Math.max(...SUPPORTED_TAX_YEARS)}-12-31`);
  });

  it("names the place, what stops and where the new figure comes from", async () => {
    const row = datedTransferTaxRules().find((r) => r.place === "WA");
    // Washington's row may be renewed or made undated; then there is nothing to word.
    if (!row) return;
    at(addDaysIso(row.effectiveThrough, 1));
    const f = (await datedTablesDetector.run()).find((x) => x.dedupeKey === `transfer_tax:WA:${row.effectiveThrough}`)!;
    expect(f).toMatchObject({ severity: "warn", domain: "compliance", title: `WA transfer-tax rates ran out on ${row.effectiveThrough}` });
    expect(f.detail).toContain("closings after that day in WA get no transfer-tax estimate");
    expect(f.detail).toContain(row.citation);
  });

  it("a renewed table is a new finding, so an old acknowledgement can't hide it", async () => {
    const found = await datedTables();
    at(addDaysIso(found.map((t) => t.lastDay).sort().at(-1)!, 1));
    expect((await keys()).sort()).toEqual(found.map((t) => `${t.key}:${t.lastDay}`).sort());
  });
});

describe("every dated table is in the warning", () => {
  // A row that has been renewed keeps the one before it, for closings dated
  // earlier (2027-01-01). Those have run out already and nobody has to act, so
  // they are read apart from the rows in force.
  const { rows, earlier } = (() => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "shared/regulatory/transferTax.ts"), "utf8"));
    const ends = (text: string) => [...text.matchAll(/effectiveThrough:\s*"(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]);
    const PREVIOUS = /\bprevious:[^\n]*/g;
    return { rows: ends(src.replace(PREVIOUS, "")), earlier: ends((src.match(PREVIOUS) ?? []).join("\n")) };
  })();

  it("each transfer-tax row with an end date", () => {
    expect(rows.length).toBeGreaterThan(0);
    expect(datedTransferTaxRules().map((r) => r.effectiveThrough).sort()).toEqual([...rows].sort());
    for (const r of datedTransferTaxRules()) {
      const [state, county] = r.place.split(/ (.*)/);
      expect(transferTaxRuleFor(state, county)?.effectiveThrough).toBe(r.effectiveThrough);
    }
  });

  it("and the row before a renewed one ends the day before it starts", () => {
    const ends = datedTransferTaxRules().flatMap((r) => {
      const [state, county] = r.place.split(/ (.*)/);
      const from = transferTaxRuleFor(state, county)?.effectiveFrom;
      const before = from && transferTaxRuleFor(state, county, addDaysIso(from, -1));
      if (!before || before.effectiveThrough === r.effectiveThrough) return [];
      expect(before.effectiveThrough).toBe(addDaysIso(from, -1));
      return [before.effectiveThrough];
    });
    expect(ends.sort()).toEqual([...earlier].sort());
  });

  /** A list of covered years, or a last day, written in a source file. */
  const DATED = /\b(?:readonly number\[\]\s*=\s*\[20\d\d|effectiveThrough\s*:\s*["']20\d\d-|validThrough\s*:\s*["']20\d\d-)/;
  const COVERED = ["server/services/founder/taxRules.ts", "server/services/taxOptimizer.ts", "shared/regulatory/transferTax.ts"];

  it("and no other file keeps a dated table this warning doesn't read", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(rel); }
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(rel);
      }
    };
    ["shared", "server", "client/src"].forEach(walk);
    expect(files.length).toBeGreaterThan(2_000);
    const dated = files.filter((f) => {
      const raw = fs.readFileSync(path.join(ROOT, f), "utf8");
      return DATED.test(raw) && DATED.test(stripComments(raw));
    });
    expect(dated.sort()).toEqual(COVERED);
  });

  it("the daily audit runs it", () => {
    const job = stripComments(fs.readFileSync(path.join(ROOT, "server/jobs/domainAuditJob.ts"), "utf8"));
    const list = job.slice(job.indexOf("runDomainAudits(["), job.indexOf("]);", job.indexOf("runDomainAudits([")));
    expect(list).toMatch(/\bdatedTablesDetector\b/);
  });
});
