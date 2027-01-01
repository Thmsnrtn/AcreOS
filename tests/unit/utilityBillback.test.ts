/**
 * Utility pass-through billback engine (mobile_home Stage 1b) — the honesty of a
 * passed-through utility charge. Every rule that keeps it honest is pinned
 * behaviourally, not just asserted in source:
 *   • SUBMETER bills (current − prior) × rate, and REFUSES a missing read or a
 *     non-monotonic (rollback/swap) pair rather than bill fabricated usage;
 *   • RUBS REFUSES without a master bill or a basis, and its allocation
 *     CONSERVES — the shares sum EXACTLY to the master bill with a deterministic
 *     remainder absorbed by the last allocated pad;
 *   • a pad missing its basis input is DISCLOSED (coverageComplete=false), never
 *     assigned a guessed share.
 */
import { describe, it, expect } from "vitest";
import {
  computeUtilityBillback,
  isRateReadable,
  renderUtilityBillbackStatement,
} from "../../shared/rental/utilityBillback";
import { formatCents } from "../../shared/finance/cents";

describe("submeter — (current − prior) × rate, refuse the rest", () => {
  it("bills each pad's metered consumption at the rate", () => {
    const r = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 500,
      pads: [
        { unitId: "A", priorReading: 100, currentReading: 150 }, // 50 × 500
        { unitId: "B", priorReading: 200, currentReading: 260 }, // 60 × 500
      ],
    });
    expect(r.coverageComplete).toBe(true);
    expect(r.refusedReason).toBeNull();
    expect(r.perPad[0]).toMatchObject({ unitId: "A", basisAmount: 50, allocatedCents: 25_000 });
    expect(r.perPad[1]).toMatchObject({ unitId: "B", basisAmount: 60, allocatedCents: 30_000 });
    expect(r.allocatedCents).toBe(55_000);
  });

  it("REFUSES a pad with a missing read and discloses partial coverage", () => {
    const r = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 500,
      pads: [
        { unitId: "A", priorReading: 100, currentReading: 150 },
        { unitId: "B", priorReading: null, currentReading: 300 },
      ],
    });
    expect(r.perPad[0].allocatedCents).toBe(25_000);
    expect(r.perPad[1].allocatedCents).toBeNull();
    expect(r.perPad[1].refusedReason).toBeTruthy();
    expect(r.coverageComplete).toBe(false);
    // Only the billable pad contributes to the total.
    expect(r.allocatedCents).toBe(25_000);
  });

  it("REFUSES a non-monotonic (rollback/swap) read pair", () => {
    const r = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 500,
      pads: [{ unitId: "A", priorReading: 500, currentReading: 400 }],
    });
    expect(r.perPad[0].allocatedCents).toBeNull();
    expect(r.perPad[0].refusedReason).toMatch(/lower than the prior|rollback|swap/i);
    expect(r.coverageComplete).toBe(false);
  });

  it("REFUSES the whole billback with no rate", () => {
    const r = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: null,
      pads: [{ unitId: "A", priorReading: 100, currentReading: 150 }],
    });
    expect(r.refusedReason).toBeTruthy();
    expect(r.perPad).toHaveLength(0);
  });
});

describe("rubs — allocate the master bill, conserve to the cent", () => {
  it("splits equally with the remainder on the last pad (sum == master)", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "equal",
      pads: [{ unitId: "A", basisValue: null }, { unitId: "B", basisValue: null }, { unitId: "C", basisValue: null }],
    });
    // floor(100000/3) = 33333 for the first two; the last absorbs the remainder.
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([33_333, 33_333, 33_334]);
    expect(r.perPad.reduce((s, p) => s + (p.allocatedCents ?? 0), 0)).toBe(100_000);
    expect(r.allocatedCents).toBe(100_000);
    expect(r.coverageComplete).toBe(true);
  });

  it("weights by occupants and conserves exactly", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "occupants",
      pads: [
        { unitId: "A", basisValue: 2 }, // floor(100000*2/10) = 20000
        { unitId: "B", basisValue: 3 }, // floor(100000*3/10) = 30000
        { unitId: "C", basisValue: 5 }, // last: 100000 − 50000 = 50000
      ],
    });
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([20_000, 30_000, 50_000]);
    expect(r.perPad.reduce((s, p) => s + (p.allocatedCents ?? 0), 0)).toBe(100_000);
  });

  it("puts a rounding remainder on the last pad deterministically", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100,
      basis: "occupants",
      pads: [
        { unitId: "A", basisValue: 1 }, // floor(100/3) = 33
        { unitId: "B", basisValue: 1 }, // floor(100/3) = 33
        { unitId: "C", basisValue: 1 }, // last: 100 − 66 = 34
      ],
    });
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([33, 33, 34]);
    expect(r.perPad.reduce((s, p) => s + (p.allocatedCents ?? 0), 0)).toBe(100);
  });

  it("DISCLOSES partial coverage when a pad lacks the basis input, still conserving to master", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "occupants",
      pads: [
        { unitId: "A", basisValue: 2 },   // floor(100000*2/5) = 40000
        { unitId: "B", basisValue: 3 },   // last included: 100000 − 40000 = 60000
        { unitId: "C", basisValue: null }, // no occupant count → uncovered
      ],
    });
    expect(r.coverageComplete).toBe(false);
    const covered = r.perPad.filter((p) => p.refusedReason == null);
    const uncovered = r.perPad.filter((p) => p.refusedReason != null);
    expect(uncovered.map((p) => p.unitId)).toEqual(["C"]);
    // The included pads still absorb the WHOLE master bill (last absorbs remainder).
    expect(covered.reduce((s, p) => s + (p.allocatedCents ?? 0), 0)).toBe(100_000);
    expect(r.allocatedCents).toBe(100_000);
  });

  it("REFUSES the whole allocation without a master bill", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: null,
      basis: "equal",
      pads: [{ unitId: "A", basisValue: null }],
    });
    expect(r.refusedReason).toBeTruthy();
    expect(r.perPad).toHaveLength(0);
  });

  it("REFUSES the whole allocation without a basis", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: null,
      pads: [{ unitId: "A", basisValue: 2 }],
    });
    expect(r.refusedReason).toBeTruthy();
  });

  it("REFUSES when NO pad has a recorded basis (nothing to allocate by)", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "sqft",
      pads: [{ unitId: "A", basisValue: null }, { unitId: "B", basisValue: null }],
    });
    expect(r.refusedReason).toBeTruthy();
    expect(r.perPad).toHaveLength(0);
  });
});

describe("renderUtilityBillbackStatement", () => {
  const ctx = { utilityKind: "water" as const, periodStart: "2026-01-01", periodEnd: "2026-01-31" };

  it("caveats partial coverage and never renders a fabricated total on refusal", () => {
    const partial = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "occupants",
      pads: [
        { unitId: "A", basisValue: 2 },
        { unitId: "B", basisValue: null },
      ],
    });
    const md = renderUtilityBillbackStatement(partial, ctx);
    expect(md).toMatch(/PARTIAL|provisional/);

    const refused = computeUtilityBillback({
      method: "rubs",
      masterBillCents: null,
      basis: "equal",
      pads: [{ unitId: "A", basisValue: null }],
    });
    const refusedMd = renderUtilityBillbackStatement(refused, ctx);
    expect(refusedMd).toContain("could not be produced");
    expect(refusedMd).not.toContain("Allocated to pads");
  });
});

describe("formatCents — now imported from its canonical home", () => {
  // This module used to export a byte-identical private copy, and this test
  // pinned it. The copy is gone (formatCentsIsCanonical.test.ts holds the repo
  // to one definition); the INVARIANT is unchanged and still asserted, because
  // a pad's utility bill is money an operator passes through to a resident.
  it("formats with commas and a real minus sign", () => {
    expect(formatCents(100_000)).toBe("$1,000.00");
    expect(formatCents(-2_550)).toBe("−$25.50");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Split / billback (founder decision 2026-12-05, item 5): fixed share per pad,
// vacant pads absorbed by the operator, the rounding remainder on a NAMED pad,
// and the statement that says all of it plus "nothing was charged".
// ─────────────────────────────────────────────────────────────────────────────
import {
  renderPadStatement,
  type UtilityBillbackResult,
} from "../../shared/rental/utilityBillback";

const CTX = { utilityKind: "water" as const, periodStart: "2026-01-01", periodEnd: "2026-01-31" };
const sum = (r: UtilityBillbackResult) => r.perPad.reduce((s, p) => s + (p.allocatedCents ?? 0), 0);

describe("fixed share per pad", () => {
  const pads = (shares: Array<number | null>, vacant: number[] = []) =>
    shares.map((shareBps, i) => ({
      unitId: `u${i + 1}`,
      label: `Pad ${i + 1}`,
      occupied: !vacant.includes(i),
      shareBps,
    }));

  it("bills each occupied pad its share and the shares reconcile EXACTLY to the bill, remainder on a named pad", () => {
    // 3 equal-ish shares of $100.00: 33.33% + 33.33% + 33.34% — floors 3333, 3333, 3334 → no remainder here;
    // use a bill that leaves one: $100.01 = 10001¢ → floors 3333, 3333, 3334 (3333.33, 3333.33, 3334.33) → sum 10000, remainder 1.
    const r = computeUtilityBillback({ method: "fixed_share", masterBillCents: 10_001, pads: pads([3333, 3333, 3334]) });
    expect(r.refusedReason).toBeNull();
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([3_333, 3_333, 3_335]);
    expect(sum(r) + (r.operatorAbsorbedCents ?? 0)).toBe(10_001); // reconciles to the cent
    expect(r.remainderUnitId).toBe("u3");
    expect(r.remainderCents).toBe(1);
  });

  it("a vacant pad's share is ABSORBED BY THE OPERATOR, never moved onto a neighbour", () => {
    const r = computeUtilityBillback({ method: "fixed_share", masterBillCents: 100_000, pads: pads([5000, 3000, 2000], [2]) });
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([50_000, 30_000, null]);
    expect(r.perPad[2].vacant).toBe(true);
    expect(r.perPad[2].refusedReason).toBeNull(); // vacant is not a refusal
    expect(r.operatorAbsorbedCents).toBe(20_000);
    expect(sum(r) + (r.operatorAbsorbedCents ?? 0)).toBe(100_000);
    expect(r.coverageComplete).toBe(true);
  });

  it("REFUSES by name when a pad has no recorded share — vacant pads included", () => {
    const r = computeUtilityBillback({ method: "fixed_share", masterBillCents: 100_000, pads: pads([5000, null, 5000], [1]) });
    expect(r.refusedReason).toMatch(/Pad 2/);
    expect(r.perPad).toHaveLength(0);
  });

  it("REFUSES shares that do not total 100%, saying what they total", () => {
    const r = computeUtilityBillback({ method: "fixed_share", masterBillCents: 100_000, pads: pads([5000, 4000]) });
    expect(r.refusedReason).toMatch(/90\.00%/);
    expect(r.perPad).toHaveLength(0);
  });

  it("REFUSES with no master bill, and when every pad is vacant", () => {
    expect(computeUtilityBillback({ method: "fixed_share", masterBillCents: null, pads: pads([10_000]) }).refusedReason).toBeTruthy();
    expect(computeUtilityBillback({ method: "fixed_share", masterBillCents: 5_000, pads: pads([10_000], [0]) }).refusedReason).toMatch(/vacant/i);
  });
});

describe("vacant pads under the other methods — absorbed and named, never billed or refused", () => {
  it("equal share is split across OCCUPIED pads only; the vacant pad is listed, not charged", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100_000,
      basis: "equal",
      pads: [
        { unitId: "u1", label: "Pad 1", basisValue: null },
        { unitId: "u2", label: "Pad 2", basisValue: null, occupied: false },
        { unitId: "u3", label: "Pad 3", basisValue: null },
      ],
    });
    expect(r.perPad.filter((p) => !p.vacant).map((p) => p.allocatedCents)).toEqual([50_000, 50_000]);
    expect(r.perPad.find((p) => p.unitId === "u2")).toMatchObject({ vacant: true, allocatedCents: null, refusedReason: null });
    expect(r.coverageComplete).toBe(true);
    expect(sum(r) + (r.operatorAbsorbedCents ?? 0)).toBe(100_000);
  });

  it("a vacant pad with no meter reads is not refused under submeter; an OCCUPIED pad with none is, by name", () => {
    const r = computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents: 100,
      pads: [
        { unitId: "u1", label: "Pad 1", priorReading: 10, currentReading: 20 },
        { unitId: "u2", label: "Pad 2", priorReading: null, currentReading: null, occupied: false },
        { unitId: "u3", label: "Pad 3", priorReading: null, currentReading: null },
      ],
    });
    expect(r.perPad[1]).toMatchObject({ vacant: true, refusedReason: null });
    expect(r.perPad[2].refusedReason).toBeTruthy();
    expect(r.perPad[2].label).toBe("Pad 3");
    expect(r.coverageComplete).toBe(false); // only because Pad 3 is occupied and unread
    const md = renderUtilityBillbackStatement(r, CTX);
    expect(md).toMatch(/- Pad 3: not billed/);
    expect(md).toMatch(/Vacant pads: Pad 2/);
  });
});

describe("rounding remainder — deterministic, named, reconciling", () => {
  it("names the remainder pad and amount, and the statement says so", () => {
    const r = computeUtilityBillback({
      method: "rubs",
      masterBillCents: 100,
      basis: "equal",
      pads: [1, 2, 3].map((n) => ({ unitId: `u${n}`, label: `Pad ${n}`, basisValue: null })),
    });
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([33, 33, 34]);
    expect(r.remainderUnitId).toBe("u3");
    expect(r.remainderCents).toBe(1);
    const md = renderUtilityBillbackStatement(r, CTX);
    expect(md).toMatch(/\$0\.01 of rounding remainder is placed on Pad 3/);
    expect(renderPadStatement(r, "u3", CTX)).toMatch(/Includes \$0\.01 of rounding remainder/);
    expect(renderPadStatement(r, "u1", CTX)).not.toMatch(/rounding remainder/);
  });

  it("reconciles to the cent across many bills, pad counts and weights (allocated + absorbed = master)", () => {
    for (let bill = 1; bill <= 400; bill += 7) {
      for (let n = 1; n <= 9; n++) {
        const weights = Array.from({ length: n }, (_, i) => (i % 3) + 1);
        const r = computeUtilityBillback({
          method: "rubs",
          masterBillCents: bill,
          basis: "occupants",
          pads: weights.map((w, i) => ({ unitId: `u${i}`, label: `Pad ${i + 1}`, basisValue: w })),
        });
        expect(sum(r) + (r.operatorAbsorbedCents ?? 0), `bill ${bill}, ${n} pads`).toBe(bill);
      }
    }
  });
});

describe("the statement never claims a charge", () => {
  it("every statement and every pad statement says nothing was charged and no money moved", () => {
    const r = computeUtilityBillback({
      method: "rubs", masterBillCents: 9_000, basis: "equal",
      pads: [{ unitId: "u1", label: "Pad 1", basisValue: null }],
    });
    const notice = /RangeMeridian has not charged anyone and moved no money; you bill each pad on your own account, outside RangeMeridian\./;
    expect(renderUtilityBillbackStatement(r, CTX)).toMatch(notice);
    expect(renderPadStatement(r, "u1", CTX)).toMatch(notice);
  });

  it("a wholly refused billback has no pad statements at all", () => {
    const r = computeUtilityBillback({ method: "rubs", masterBillCents: null, basis: "equal", pads: [{ unitId: "u1", basisValue: null }] });
    expect(renderPadStatement(r, "u1", CTX)).toBeNull();
  });
});

describe("a rate below a cent (2026-12-31)", () => {
  const bill = (ratePerUnitCents: number, reads: Array<[number, number]>) =>
    computeUtilityBillback({
      method: "submeter",
      ratePerUnitCents,
      pads: reads.map(([priorReading, currentReading], i) => ({ unitId: `u${i}`, label: `Pad ${i + 1}`, priorReading, currentReading })),
    });

  it("bills $0.125 a unit exactly", () => {
    expect(bill(12.5, [[100, 1100]]).allocatedCents).toBe(12_500);
    expect(bill(0.4275, [[0, 10_000]]).allocatedCents).toBe(4_275); // $0.004275 a gallon
  });

  it("rounds each pad once, a half cent up, and the total is the sum of what the pads are billed", () => {
    // 1 × 12.5¢ = 12.5¢ → 13¢, three times over. Rounding the total instead would give 38¢.
    const r = bill(12.5, [[0, 1], [0, 1], [0, 1]]);
    expect(r.perPad.map((p) => p.allocatedCents)).toEqual([13, 13, 13]);
    expect(r.allocatedCents).toBe(39);
  });

  it("does not lose the half cent to floating point", () => {
    // 1.15 × 50 is 57.49999999999999 in floating point; the bill is 57.5¢ → 58¢.
    expect(bill(1.15, [[0, 50]]).allocatedCents).toBe(58);
    // 150.3 − 100.1 is 50.20000000000002 in floating point.
    expect(bill(100, [[100.1, 150.3]]).perPad[0]).toMatchObject({ basisAmount: 50.2, allocatedCents: 5_020 });
  });

  it("a whole-cent rate bills what it always did", () => {
    for (const rate of [0, 1, 5, 137, 500]) {
      for (const used of [0, 1, 37, 1_000, 98_765]) expect(bill(rate, [[10, 10 + used]]).allocatedCents).toBe(rate * used);
    }
  });

  it("prints the rate, so the resident can check the amount", () => {
    const r = bill(12.5, [[100, 1100]]);
    expect(renderUtilityBillbackStatement(r, CTX)).toContain("Rate: $0.125 per meter unit");
    expect(renderPadStatement(r, "u0", CTX)).toMatch(/Amount: \$125\.00\nMetered use: 1000\nRate: \$0\.125 per meter unit/);
    expect(renderPadStatement(bill(500, [[0, 1]]), "u0", CTX)).toContain("Rate: $5.00 per meter unit");
    expect(renderPadStatement(bill(0.0001, [[0, 1]]), "u0", CTX)).toContain("Rate: $0.000001 per meter unit");
  });

  it("reads four decimals of a cent and no more", () => {
    for (const ok of [0, 5, 12.5, 0.4275, 0.0001, 999_999.9999]) expect(isRateReadable(ok), String(ok)).toBe(true);
    for (const no of [0.00001, 12.34567, 1e-7, Number.NaN, Infinity]) expect(isRateReadable(no), String(no)).toBe(false);
  });
});
