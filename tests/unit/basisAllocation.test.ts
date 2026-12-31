/**
 * The one split of a parcel's cost (founder decision 2026-12-30): cost follows
 * acres, the land not in a lot keeps its share, a typed or sold cost stands, and
 * the cents add up to the parcel's cost. Missing acres leave a cost unknown.
 */
import { describe, expect, it } from "vitest";
import { realizeCogs, splitParcelCost, type CostSplitLot } from "../../shared/subdivision/basisAllocation";

type Split = ReturnType<typeof splitParcelCost>;
const lot = (id: number, acres: number | null, over: Partial<CostSplitLot> = {}): CostSplitLot =>
  ({ id, name: `Lot ${id}`, acres, typedCostCents: null, soldCostCents: null, measure: null, ...over });
const lots = (count: number, acres: number, over: Partial<CostSplitLot> = {}) => Array.from({ length: count }, (_, i) => lot(i + 1, acres, over));
const split = (over: Partial<Parameters<typeof splitParcelCost>[0]>): Split =>
  splitParcelCost({ parcelCostCents: 20_000_000, parcelAcres: 100, method: "acreage", lots: lots(10, 6), ...over });
const costs = (s: Split) => s.lots.map((l) => l.costCents);
/** Lots, kept land and what is waiting always make the parcel's cost. */
const adds = (s: Split) => {
  expect(costs(s).reduce<number>((a, c) => a + (c ?? 0), 0) + (s.keptLand?.costCents ?? 0) + s.unplacedCents).toBe(s.parcelCostCents);
  return s;
};

describe("by acres", () => {
  it("ten 6-acre lots of 100 acres at $200,000: $12,000 each, $80,000 on the 40 kept", () => {
    const s = adds(split({}));
    expect(costs(s)).toEqual(Array(10).fill(1_200_000));
    expect(s.lots[0]).toMatchObject({ source: "split", how: "6 of 100 acres" });
    expect(s.keptLand).toEqual({ acres: 40, costCents: 8_000_000, how: "40 of 100 acres" });
    expect(s).toMatchObject({ lotsCostCents: 12_000_000, unplacedCents: 0, notes: [] });
  });

  it("the kept land takes the odd cents, so equal lots cost the same", () => {
    const s = adds(split({ parcelCostCents: 100, parcelAcres: 7, lots: lots(3, 1) }));
    expect(costs(s)).toEqual([14, 14, 14]);
    expect(s.keptLand?.costCents).toBe(58);
  });

  it("fully in lots: the lots carry every cent, by largest remainder", () => {
    expect(costs(adds(split({ parcelCostCents: 100, parcelAcres: 3, lots: lots(3, 1) })))).toEqual([33, 33, 34]);
    expect(costs(adds(split({ parcelCostCents: 101, parcelAcres: 6, lots: [lot(1, 1), lot(2, 2), lot(3, 3)] })))).toEqual([17, 34, 50]);
    // Big money over odd acres is past what a float product holds.
    const big = adds(split({ parcelCostCents: 9_876_543_210_987, parcelAcres: 1234.56, lots: [lot(1, 411.52), lot(2, 0.01), lot(3, 700.03)] }));
    expect(costs(big)[0]).toBe(3_292_181_070_329);
  });

  it("acres rounded to the hundredth are not land kept back, and a road strip is", () => {
    const thirds = split({ parcelCostCents: 1_000_000, parcelAcres: 10, lots: lots(3, 3.33) });
    expect(thirds.keptLand).toMatchObject({ acres: 0, costCents: 0 });
    expect(costs(adds(thirds))).toEqual([333_333, 333_333, 333_334]);
    const roads = adds(split({ parcelAcres: 100, lots: lots(10, 9.2) }));
    expect(roads.keptLand).toMatchObject({ acres: 8, costCents: 1_600_000 });
  });

  it("lots over the parcel's acres share its whole cost, and it says so", () => {
    const s = adds(split({ parcelAcres: 50, lots: lots(10, 6) }));
    expect(costs(s)).toEqual(Array(10).fill(2_000_000));
    expect(s.keptLand).toMatchObject({ acres: 0, costCents: 0 });
    expect(s.notes).toEqual(["The lots add up to 60 acres, more than the parcel's 50, so its whole cost is split across the lots."]);
  });
});

describe("what is missing is said, never guessed", () => {
  it("no purchase price, no parcel acres, no lots", () => {
    expect(split({ parcelCostCents: null })).toMatchObject({ keptLand: null, lotsCostCents: null, notes: [expect.stringContaining("purchase price")] });
    for (const parcelAcres of [null, 0, NaN]) {
      const s = adds(split({ parcelAcres }));
      expect(costs(s)).toEqual(Array(10).fill(null));
      expect(s).toMatchObject({ keptLand: null, unplacedCents: 20_000_000, notes: [expect.stringContaining("parcel's total acres")] });
    }
    expect(split({ lots: [] })).toMatchObject({ lots: [], keptLand: null, notes: [] });
  });

  it("a lot with no acres: the others keep their share, and the rest is left out by name", () => {
    const s = adds(split({ lots: [lot(1, 6), lot(2, null), lot(3, 6)] }));
    expect(costs(s)).toEqual([1_200_000, null, 1_200_000]);
    expect(s).toMatchObject({ keptLand: null, lotsCostCents: null, unplacedCents: 17_600_000 });
    expect(s.notes).toEqual(["Add the acres of Lot 2. Until then, what the land not in a lot costs isn't known, and $176,000.00 is left out."]);
  });

  it("a lot with its own cost and no acres leaves the rest unknown", () => {
    const s = adds(split({ lots: [lot(1, 6), lot(2, null, { typedCostCents: 5_000_000 })] }));
    expect(costs(s)).toEqual([null, 5_000_000]);
    expect(s).toMatchObject({ keptLand: null, unplacedCents: 15_000_000 });
  });

  it("nobody has picked a way to split: the kept land's part is known, the lots' costs are not", () => {
    const s = adds(split({ method: null }));
    expect(costs(s)).toEqual(Array(10).fill(null));
    expect(s).toMatchObject({ lotsCostCents: 12_000_000, unplacedCents: 12_000_000, keptLand: { acres: 40, costCents: 8_000_000 }, notes: [] });
  });
});

describe("costs that stand", () => {
  it("a typed cost wins, and the rest goes over the acres that are left", () => {
    const s = adds(split({ lots: [lot(1, 10, { typedCostCents: 2_900_000 }), ...lots(5, 6).map((l) => ({ ...l, id: l.id + 1 }))] }));
    // $171,000 over 90 acres is $1,900 an acre.
    expect(costs(s)).toEqual([2_900_000, ...Array(5).fill(1_140_000)]);
    expect(s.lots[0]).toMatchObject({ source: "typed", how: "Typed on the lot" });
    expect(s.lots[1].how).toBe("6 of 90 acres, after lots with their own cost");
    expect(s.keptLand).toMatchObject({ acres: 60, costCents: 11_400_000 });
  });

  it("a typed $0 is a cost, and typed wins over what a sale was shown with", () => {
    expect(costs(adds(split({ lots: [lot(1, 6, { typedCostCents: 0, soldCostCents: 2_000_000 })] })))).toEqual([0]);
  });

  it("typed costs past the parcel's are refused; under it with no land left, the gap is shown", () => {
    const over = adds(split({ lots: [lot(1, 6, { typedCostCents: 21_000_000 }), lot(2, 6)] }));
    expect(costs(over)).toEqual([21_000_000, null]);
    expect(over.notes[0]).toContain("$210,000.00, more than the parcel's $200,000.00");
    const under = adds(split({ parcelAcres: 6, lots: [lot(1, 6, { typedCostCents: 15_000_000 })] }));
    expect(under.unplacedCents).toBe(5_000_000);
    expect(under.notes[0]).toContain("$50,000.00 of the parcel's cost is on no lot");
  });

  it("a sale at today's share changes nothing; one shown at an older cost keeps it and the rest re-adds", () => {
    const same = adds(split({ lots: [lot(1, 6, { soldCostCents: 1_200_000 }), ...lots(10, 6).slice(1)] }));
    expect(costs(same)).toEqual(Array(10).fill(1_200_000));
    expect(same.lots[1].how).toBe("6 of 100 acres");
    // Sold when the whole $200,000 sat on ten lots: $180,000 is left over 94 acres.
    const older = adds(split({ lots: [lot(1, 6, { soldCostCents: 2_000_000 }), ...lots(10, 6).slice(1)] }));
    expect(costs(older)).toEqual([2_000_000, ...Array(9).fill(1_148_936)]);
    expect(older.lots[0]).toMatchObject({ source: "sale", how: "As recorded when it sold" });
  });
});

describe("the other methods divide the lots' part; the kept land's part stays by acres", () => {
  it.each([
    ["frontage", [100, 300], [600_000, 1_800_000], "100 of 400 road feet, from the lots' part"],
    ["appraisal", [30_000, 10_000], [1_800_000, 600_000], "$30,000.00 of $40,000.00 in value, from the lots' part"],
    ["override", [0.25, 0.75], [600_000, 1_800_000], "25%, from the lots' part"],
  ] as const)("%s", (method, measures, expected, how) => {
    const s = adds(split({ method, lots: measures.map((measure, i) => lot(i + 1, 6, { measure })) }));
    expect(costs(s)).toEqual(expected);
    expect(s.lots[0].how).toBe(how);
    expect(s.keptLand).toMatchObject({ acres: 88, costCents: 17_600_000 });
  });

  it("a sale doesn't move the kept land or the other lots", () => {
    const s = adds(split({ method: "frontage", lots: [lot(1, 6, { measure: 100, soldCostCents: 600_000 }), lot(2, 6, { measure: 300 })] }));
    expect(costs(s)).toEqual([600_000, 1_800_000]);
    expect(s.keptLand?.costCents).toBe(17_600_000);
  });

  it("a lot added since has no share, holds back its own acres' part, and is named", () => {
    const s = adds(split({ method: "frontage", lots: [lot(1, 6, { measure: 100 }), lot(2, 6, { measure: 300 }), lot(3, 8)] }));
    expect(costs(s)).toEqual([600_000, 1_800_000, null]);
    expect(s).toMatchObject({ unplacedCents: 1_600_000, keptLand: { acres: 80, costCents: 16_000_000 } });
    expect(s.notes).toEqual(["Lot 3 has no share yet. Split the cost again to include it."]);
  });

  it("a blank measure gets no cost rather than $0, and nothing at all is not the kept land's", () => {
    const s = adds(split({ method: "frontage", lots: [lot(1, 6, { measure: 100 }), lot(2, 6, { measure: 0 })] }));
    expect(costs(s)).toEqual([2_400_000, null]);
    expect(s.notes).toEqual(["Lot 2 had no road feet typed, so no cost was given to it."]);
    const none = adds(split({ method: "frontage", lots: [lot(1, 6, { measure: 0 }), lot(2, 6, { measure: 0 })] }));
    expect(none).toMatchObject({ unplacedCents: 2_400_000, keptLand: { costCents: 17_600_000 } });
  });
});

it("cents add up over many shapes", () => {
  let seed = 7;
  const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  for (let i = 0; i < 400; i++) {
    const method = (["acreage", "frontage", "appraisal", "override", null] as const)[next(5)];
    adds(split({
      method,
      parcelCostCents: next(50_000_000),
      parcelAcres: next(12) === 0 ? null : next(20_000) / 100,
      lots: Array.from({ length: 1 + next(12) }, (_, n) => lot(n + 1, next(15) === 0 ? null : next(3_000) / 100, {
        typedCostCents: next(8) === 0 ? next(3_000_000) : null,
        soldCostCents: next(6) === 0 ? next(3_000_000) : null,
        measure: next(9) === 0 ? null : next(500),
      })),
    }));
  }
});

describe("realizeCogs — inventory COGS = the lot's cost", () => {
  it("COGS is exactly the lot's cost; gain is sale − COGS, and a loss is a loss", () => {
    expect(realizeCogs({ allocatedBasisCents: 4_000_000, salePriceCents: 6_500_000 })).toEqual({ cogsCents: 4_000_000, gainCents: 2_500_000 });
    expect(realizeCogs({ allocatedBasisCents: 5_000_000, salePriceCents: 3_000_000 }).gainCents).toBe(-2_000_000);
  });
});
