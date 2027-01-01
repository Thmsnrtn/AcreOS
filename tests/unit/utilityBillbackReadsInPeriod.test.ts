/**
 * The read-period rule for a submeter utility billback (founder ruling
 * 2026-12-20, #1043 7888612269 item 1).
 *
 * The defect: the generate route paired each pad's two latest reads dated on
 * or before periodEnd. Nothing bound them to periodStart, so a pad with one
 * June read and one May read was billed for June from the May read: usage
 * from another month, on a statement headed with this month.
 *
 * The rule, in `pairPeriodReads` (shared/rental/utilityBillback.ts): BOTH reads
 * must be dated inside [periodStart, periodEnd], inclusive. The opening read
 * is the oldest in the window and the closing read the newest. Every read in
 * the window must be at least the one before it. Otherwise the pad is refused
 * by name.
 *
 * This file proves:
 *   1. the helper's semantics, boundaries included;
 *   2. the engine refuses a pad with the helper's reason, and a vacant pad
 *      is still not refused;
 *   3. POPULATION: every server read of `meter_reads` is enumerated with its
 *      purpose, and every caller of `computeUtilityBillback` also calls
 *      `pairPeriodReads`, so a second billing path cannot pair reads its own way.
 *
 * The route's SQL (both bounds) is pinned in utilityBillbackRoutes.test.ts,
 * and the drill shape (a May opening read for June) in
 * mobileHomeSupportDrills.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { computeUtilityBillback, pairPeriodReads } from "@shared/rental/utilityBillback";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const START = "2026-06-01";
const END = "2026-06-30";
const r = (readOn: string, reading: number) => ({ readOn, reading });

describe("pairPeriodReads — both reads inside [periodStart, periodEnd]", () => {
  it("pairs the oldest and newest reads in the window", () => {
    expect(pairPeriodReads([r("2026-06-01", 100), r("2026-06-30", 142)], START, END)).toEqual({
      priorReading: 100,
      currentReading: 142,
      priorReadOn: "2026-06-01",
      currentReadOn: "2026-06-30",
      readsRefusedReason: null,
    });
  });

  it("the boundaries are inclusive; the day before and the day after are outside", () => {
    const p = pairPeriodReads(
      [r("2026-05-31", 50), r("2026-06-01", 100), r("2026-06-30", 142), r("2026-07-01", 999)],
      START,
      END,
    );
    expect([p.priorReadOn, p.currentReadOn, p.priorReading, p.currentReading]).toEqual([
      "2026-06-01",
      "2026-06-30",
      100,
      142,
    ]);
  });

  it("a read from before the period never opens it: one June read and one May read is refused", () => {
    const p = pairPeriodReads([r("2026-06-19", 1042), r("2026-05-20", 1000)], START, END);
    expect(p.priorReading).toBeNull();
    expect(p.currentReading).toBeNull();
    expect(p.readsRefusedReason).toBe(
      "Needs two meter reads dated inside the billing period (2026-06-01 to 2026-06-30); found 1. " +
        "A read from outside the period is not used. Record the opening and closing reads for this period.",
    );
  });

  it("a read from after the period never closes it", () => {
    const p = pairPeriodReads([r("2026-06-02", 10), r("2026-07-03", 90)], START, END);
    expect(p.readsRefusedReason).toMatch(/found 1\./);
  });

  it("no reads at all names the count, zero", () => {
    expect(pairPeriodReads([], START, END).readsRefusedReason).toMatch(/found 0\./);
  });

  it("three reads bill the whole period (oldest to newest), not just the last stretch", () => {
    const p = pairPeriodReads([r("2026-06-30", 160), r("2026-06-15", 150), r("2026-06-01", 100)], START, END);
    expect([p.priorReading, p.currentReading]).toEqual([100, 160]);
  });

  it("input order does not matter", () => {
    const a = pairPeriodReads([r("2026-06-01", 100), r("2026-06-30", 142)], START, END);
    const b = pairPeriodReads([r("2026-06-30", 142), r("2026-06-01", 100)], START, END);
    expect(a).toEqual(b);
  });

  it("a rollback partway through the period refuses, even when the ends would look like usage", () => {
    const p = pairPeriodReads(
      [r("2026-06-01", 100), r("2026-06-10", 150), r("2026-06-20", 120), r("2026-06-30", 160)],
      START,
      END,
    );
    expect(p.priorReading).toBeNull();
    expect(p.readsRefusedReason).toMatch(
      /^The read on 2026-06-20 is lower than the read on 2026-06-10 before it \(a meter rollback or swap\)/,
    );
  });

  it("equal consecutive reads are zero usage, not a rollback", () => {
    const p = pairPeriodReads([r("2026-06-01", 100), r("2026-06-30", 100)], START, END);
    expect(p.readsRefusedReason).toBeNull();
    expect(p.currentReading! - p.priorReading!).toBe(0);
  });
});

describe("the engine uses the helper's reason", () => {
  it("an occupied pad with a reads refusal is refused with exactly that reason", () => {
    const pair = pairPeriodReads([r("2026-06-19", 1042), r("2026-05-20", 1000)], START, END);
    const out = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 150,
      pads: [{ unitId: "p1", label: "Lot 1", ...pair }],
    });
    expect(out.perPad[0].allocatedCents).toBeNull();
    expect(out.perPad[0].refusedReason).toBe(pair.readsRefusedReason);
    expect(out.coverageComplete).toBe(false);
    expect(out.allocatedCents).toBe(0);
  });

  it("a vacant pad is still not refused, whatever its reads", () => {
    const pair = pairPeriodReads([], START, END);
    const out = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 150,
      pads: [{ unitId: "p3", label: "Lot 3", occupied: false, ...pair }],
    });
    expect(out.perPad[0]).toMatchObject({ vacant: true, refusedReason: null, allocatedCents: null });
    expect(out.coverageComplete).toBe(true);
  });

  it("a pair inside the period bills (closing − opening) × rate", () => {
    const pair = pairPeriodReads([r("2026-06-01", 1000), r("2026-06-30", 1042)], START, END);
    const out = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 150,
      pads: [{ unitId: "p1", label: "Lot 1", ...pair }],
    });
    expect(out.perPad[0]).toMatchObject({ allocatedCents: 6_300, basisAmount: 42, refusedReason: null });
  });
});

// ── Population ──────────────────────────────────────────────────────────────
const REPO = resolve(__dirname, "..", "..");

function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(relative(REPO, abs));
    }
  };
  walk(join(REPO, "server"));
  return out.sort();
}

/**
 * Every server read of meter_reads, by file, with what it is for. A new
 * reader fails here until it is listed. If it feeds a bill, it must use
 * pairPeriodReads.
 */
const METER_READ_READERS: Record<string, { count: number; purpose: string }> = {
  "server/routes-rent-ledger.ts": {
    count: 2,
    purpose:
      "GET /api/rentals/units/:id/meter-reads lists a pad's reads for display; the billback " +
      "generate route reads the period's reads and pairs them with pairPeriodReads.",
  },
  // 2027-01-01: a reading typed wrong can be removed.
  "server/services/rental/recordRemoval.ts": {
    count: 2,
    purpose:
      "Finds the reading to remove, and the pad's readings beside it, to refuse one a saved statement " +
      "was billed from. Not billing.",
  },
  "server/storage/sampleSeedRepo.ts": {
    count: 1,
    purpose: "Finds which sample pads already have reads, so the sample seed is idempotent. Not billing.",
  },
};

describe("population — every meter-read reader and every billback caller", () => {
  const files = serverFiles();
  const sources = new Map(files.map((f) => [f, stripComments(readFileSync(join(REPO, f), "utf8"))]));

  it("scanned a real population", () => {
    expect(files.length).toBeGreaterThan(800);
  });

  it("every `.from(meterReads)` in server code is a listed reader, at its listed count", () => {
    const found: Record<string, number> = {};
    for (const [f, src] of sources) {
      const n = (src.match(/\.from\(\s*meterReads\s*\)/g) ?? []).length;
      if (n > 0) found[f] = n;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(METER_READ_READERS).map(([f, v]) => [f, v.count])));
  });

  it("no raw SQL reads meter_reads outside the listed readers", () => {
    for (const [f, src] of sources) {
      if (f in METER_READ_READERS) continue;
      expect(src, f).not.toMatch(/\bfrom\s+"?meter_reads"?/i);
    }
  });

  it("every file that names computeUtilityBillback also calls pairPeriodReads", () => {
    // NAMES, not calls: `import { computeUtilityBillback as x }` would hide a
    // call site from a `computeUtilityBillback(` scan, but the import still
    // names the engine.
    const callers = [...sources].filter(([, src]) => /\bcomputeUtilityBillback\b/.test(src)).map(([f]) => f);
    expect(callers.length, "the billback route must call the engine").toBeGreaterThan(0);
    for (const f of callers) expect(sources.get(f)!, f).toMatch(/\bpairPeriodReads\s*\(/);
  });

  it("the generate route passes the period to pairPeriodReads and the helper's reason to the engine", () => {
    const src = sources.get("server/routes-rent-ledger.ts")!;
    expect(src).toMatch(
      /pairPeriodReads\([\s\S]{0,200}parsed\.data\.periodStart,\s*parsed\.data\.periodEnd,?\s*\)/,
    );
    expect(src).toMatch(/readsRefusedReason:\s*pair\.readsRefusedReason/);
    expect(src).not.toMatch(/reads\[1\]\s*!=\s*null/);
  });
});
