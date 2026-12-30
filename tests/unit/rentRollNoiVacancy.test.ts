/**
 * MF-DEF-1 — rent-roll preview/import NOI double-subtracted vacancy.
 *
 * From seat 6's first multifamily journey walk (2026-12-01, build
 * 956ee305): a 6-unit roll — 4 occupied at $5,850.00/mo collected, 2 vacant
 * asking $3,000.00/mo — returned `noiMonthlyCents: 51000` and
 * `capRateAtAskingPct: 0.72` from BOTH POST /api/parcels/:id/rent-roll/
 * preview and .../import. The old arithmetic was
 * `collected − vacancyAdj − opex`: collected rent already excludes the
 * vacant units, so subtracting vacancyAdj (= grossPotential − collected)
 * removed the vacant rent a second time.
 *
 * CURE — one basis, vacancy subtracted once, in both cases:
 *   NOI = grossPotential − vacancyAdj − opEx
 *   · no explicit vacancyRate: vacancyAdj = grossPotential − collected,
 *     so NOI reduces exactly to collected − opEx (the walked hand-check).
 *   · explicit vacancyRate: vacancyAdj = round(grossPotential × rate),
 *     the assumed vacancy loss, subtracted once from gross potential.
 * The opEx rule is unchanged: operator-supplied if given, otherwise
 * 40% of actual collected rent, as the response labels it.
 * `vacancyAdjMonthlyCents` stays a response field — it is the vacancy
 * loss figure, subtracted exactly once in the formula above.
 *
 * On the old arithmetic every figure-pinning test below fails:
 * walked roll gave 51000 / 0.72 (not 351000 / 4.96), and the explicit-
 * rate roll gave 585000 − 44250 − 234000 = 306750 (not 606750).
 * The fully-occupied test passes on both old and new arithmetic — it
 * pins that the cure did not move the case that was already correct.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { computeNoi } from "../../server/routes-rent-roll-import";

const ASKING_CENTS = 85_000_000; // $850,000.00 — the walked property's value

type RollUnit = {
  unit: string;
  tenantFirst?: string;
  tenantLast?: string;
  rentCents: number;
  isVacant: boolean;
};

/** The walked roll exactly: 4 occupied ($5,850.00), 2 vacant ($3,000.00 asking). */
const WALKED_UNITS: RollUnit[] = [
  { unit: "1A", tenantFirst: "Maria", tenantLast: "Lopez", rentCents: 140_000, isVacant: false },
  { unit: "1B", tenantFirst: "James", tenantLast: "Carter", rentCents: 135_000, isVacant: false },
  { unit: "2A", tenantFirst: "Priya", tenantLast: "Nair", rentCents: 150_000, isVacant: false },
  { unit: "2B", rentCents: 145_000, isVacant: true },
  { unit: "3A", tenantFirst: "Hans", tenantLast: "Becker", rentCents: 160_000, isVacant: false },
  { unit: "3B", rentCents: 155_000, isVacant: true },
];

function roll(units: RollUnit[], extra: { vacancyRate?: number } = {}) {
  return { state: "TX", unitKind: "unit" as const, currentMonthRent: "owed" as const, units, ...extra };
}

describe("MF-DEF-1 — rent-roll NOI subtracts vacancy exactly once", () => {
  it("(a) the walked roll, no explicit vacancyRate: NOI = collected − opEx", () => {
    const noi = computeNoi(roll(WALKED_UNITS), ASKING_CENTS);
    expect(noi.unitCount).toBe(6);
    expect(noi.occupiedCount).toBe(4);
    expect(noi.vacantCount).toBe(2);
    expect(noi.grossPotentialRentMonthlyCents).toBe(885_000);
    expect(noi.collectedRentMonthlyCents).toBe(585_000);
    // Reported as information — the actual vacancy loss — not subtracted twice.
    expect(noi.vacancyAdjMonthlyCents).toBe(300_000);
    // 40% of collected, the labelled rule of thumb.
    expect(noi.opExpenseMonthlyCents).toBe(234_000);
    expect(noi.opExpenseBasis).toBe("rule_of_thumb");
    // The walked hand-check: 585000 − 234000 = 351000 (old code: 51000).
    expect(noi.noiMonthlyCents).toBe(351_000);
    expect(noi.noiAnnualCents).toBe(4_212_000);
    // 4212000 / 85000000 = 4.955% → 4.96 (old code: 0.72).
    expect(noi.capRateAtAskingPct).toBe(4.96);
  });

  it("(b) explicit vacancyRate: NOI = grossPotential − round(grossPotential × rate) − opEx", () => {
    const noi = computeNoi(roll(WALKED_UNITS, { vacancyRate: 0.05 }), ASKING_CENTS);
    expect(noi.grossPotentialRentMonthlyCents).toBe(885_000);
    expect(noi.collectedRentMonthlyCents).toBe(585_000);
    // Assumed vacancy loss at the stated rate: round(885000 × 0.05).
    expect(noi.vacancyAdjMonthlyCents).toBe(44_250);
    // opEx rule unchanged: 40% of actual collected rent.
    expect(noi.opExpenseMonthlyCents).toBe(234_000);
    // 885000 − 44250 − 234000 = 606750 (old code subtracted the adjustment
    // from collected instead: 585000 − 44250 − 234000 = 306750).
    expect(noi.noiMonthlyCents).toBe(606_750);
    expect(noi.noiAnnualCents).toBe(7_281_000);
    // 7281000 / 85000000 = 8.566% → 8.57.
    expect(noi.capRateAtAskingPct).toBe(8.57);
  });

  it("(c) fully occupied roll: vacancyAdj 0 and NOI unchanged from the old, correct behaviour", () => {
    const allOccupied = WALKED_UNITS.map((u) => ({ ...u, isVacant: false }));
    const noi = computeNoi(roll(allOccupied), ASKING_CENTS);
    expect(noi.occupiedCount).toBe(6);
    expect(noi.vacantCount).toBe(0);
    expect(noi.grossPotentialRentMonthlyCents).toBe(885_000);
    expect(noi.collectedRentMonthlyCents).toBe(885_000);
    expect(noi.vacancyAdjMonthlyCents).toBe(0);
    expect(noi.opExpenseMonthlyCents).toBe(354_000); // 40% of 885000
    // Old formula agreed here: 885000 − 0 − 354000.
    expect(noi.noiMonthlyCents).toBe(531_000);
    expect(noi.noiAnnualCents).toBe(6_372_000);
    expect(noi.capRateAtAskingPct).toBe(7.5); // 6372000 / 85000000 = 7.496% → 7.5
  });

  it("both surfaces — preview and import — use this same computeNoi", () => {
    // Route-level pin: the defect appeared identically on both endpoints
    // because both call the one shared snapshot function. If either
    // handler grows its own arithmetic, this fails.
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../server/routes-rent-roll-import.ts"),
      "utf8",
    );
    const previewAt = src.indexOf('app.post("/api/parcels/:id/rent-roll/preview"');
    const importAt = src.indexOf('app.post("/api/parcels/:id/rent-roll/import"');
    expect(previewAt).toBeGreaterThan(-1);
    expect(importAt).toBeGreaterThan(previewAt);
    expect(src.slice(previewAt, importAt)).toContain("computeNoi(parsed.data, askingCents)");
    expect(src.slice(importAt)).toContain("computeNoi(parsed.data, askingCents)");
    expect(src.match(/computeNoi\(parsed\.data, askingCents\)/g)).toHaveLength(2);
  });
});
