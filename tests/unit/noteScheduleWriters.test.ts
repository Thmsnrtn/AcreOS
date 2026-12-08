/**
 * Every writer of a seller-finance note's stored schedule
 * (`notes.amortizationSchedule`) is known, and the ones that BUILD a schedule
 * build it with `buildInstallmentSchedule`, whose installment 1 falls due on
 * the note's firstPaymentDate (LWALK-OBS-1).
 *
 * The behaviour is proven against a real database by
 * noteScheduleFirstPaymentDate.realdb.test.ts. This file guards the
 * POPULATION that test reads: it walks every server source file, finds every
 * assignment to `amortizationSchedule`, and fails on a writer it has not been
 * told about. A third copy of the old `startDate + i months` loop is exactly
 * how the two writers came to disagree with the note in the first place.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

const ROOT = join(__dirname, "../..");
const SERVER = join(ROOT, "server");

/** Writers that build a schedule from the note's terms. */
const BUILDERS = ["server/routes-finance.ts", "server/storage/noteRepo.ts"];
/** Writers that only flip the status of rows already stored. */
const STATUS_ONLY = ["server/services/borrower/portalPaymentPosting.ts"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

/** An assignment to the property: `amortizationSchedule: x` or `.amortizationSchedule = x`. Not `?:` (a type) and not `==`. */
const WRITE = /\bamortizationSchedule\s*(?::|=(?!=))/g;

const files = walk(SERVER);
const writers = new Map<string, string>();
for (const f of files) {
  const src = stripComments(readFileSync(f, "utf8"));
  if (WRITE.test(src)) writers.set(relative(ROOT, f), src);
  WRITE.lastIndex = 0;
}

describe("the stored note schedule has known writers, and the builders share one cadence", () => {
  vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

  it("reads the whole server tree", () => {
    expect(files.length).toBeGreaterThan(1500);
  });

  it("finds exactly the known writers — a new one must be added here and made to use the builder", () => {
    expect([...writers.keys()].sort()).toEqual([...BUILDERS, ...STATUS_ONLY].sort());
  });

  it.each(BUILDERS)("%s builds the schedule with buildInstallmentSchedule and keeps no loop of its own", (file) => {
    const src = writers.get(file) ?? "";
    expect(src.length).toBeGreaterThan(0);
    expect(src).toMatch(/buildInstallmentSchedule\(\{[\s\S]{0,200}?firstPaymentDate:\s*new Date\((noteData|note)\.firstPaymentDate\)/);
    // A row literal (`paymentNumber: i`) is the shape of a hand-built schedule.
    expect(src).not.toMatch(/paymentNumber:\s*i\b/);
  });

  it.each(STATUS_ONLY)("%s only changes the status of rows it already holds", (file) => {
    const src = writers.get(file) ?? "";
    expect(src.length).toBeGreaterThan(0);
    expect(src).not.toMatch(/paymentNumber:\s*i\b/);
    expect(src).not.toContain("buildInstallmentSchedule");
    const flips = src.match(/\{\s*\.\.\.s,\s*status:\s*"paid"\s*\}/g) ?? [];
    expect(flips.length).toBe(2);
  });

  it("the builder dates installment 1 on the first payment date, then one calendar month apart", async () => {
    const { buildInstallmentSchedule } = await import("../../server/services/notes/installmentSchedule");
    const rows = buildInstallmentSchedule({
      principal: 24000,
      annualRate: 9,
      termMonths: 36,
      monthlyPayment: 763.2,
      firstPaymentDate: new Date("2026-12-19T12:00:00.000Z"),
    });
    expect(rows.slice(0, 3).map((r) => r.dueDate.slice(0, 10))).toEqual(["2026-12-19", "2027-01-19", "2027-02-19"]);
    expect(rows).toHaveLength(36);
    expect(rows[0].interest).toBe(180);
    expect(rows[35].balance).toBe(0);

    const monthEnd = buildInstallmentSchedule({
      principal: 1000,
      annualRate: 0,
      termMonths: 4,
      monthlyPayment: 250,
      firstPaymentDate: new Date("2027-01-31T12:00:00.000Z"),
    });
    expect(monthEnd.map((r) => r.dueDate.slice(0, 10))).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
  });
});
