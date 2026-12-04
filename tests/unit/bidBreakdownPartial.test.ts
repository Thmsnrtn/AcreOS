/**
 * FF-DEF-1 — a bid's categoryBreakdown is a PARTIAL record.
 *
 * The walk's natural bid — {kitchen, bathroom, flooring} out of 23
 * categories — 422'd because z.record(z.enum(...)) in Zod 4 demands every
 * key and missing keys coerced to NaN (path ["categoryBreakdown",
 * "demolition"], expected number, received NaN). The exhaustive 23-key
 * workaround then polluted the bids GET matrix with ~20 all-zero rows.
 *
 * Pins:
 *   (a) a partial 3-category breakdown parses (the route answers 201 —
 *       the route-level leg lives in rehabVarianceRoutes.realdb.test.ts);
 *   (b) the side-by-side matrix lists only categories a bid actually
 *       priced — zero-valued and absent categories stay out;
 *   (c) a PROVIDED value that is not a valid non-negative number still
 *       rejects.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/fileUploadSecurity", () => ({
  createUploadMiddleware: () => ({ single: () => (_r: unknown, _s: unknown, next: () => void) => next() }),
  validateFileMiddleware: () => (_r: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/tax/landExit", () => ({ refuseRedeemableDeedSpend: async () => true }));

import { bidSchema, buildBidCategoryMatrix, cleanBidBreakdown } from "../../server/routes-bid-estimates";

const CONTRACTOR = "11111111-1111-4111-8111-111111111111";

describe("FF-DEF-1 — partial categoryBreakdown", () => {
  it("(a) a natural partial 3-category breakdown parses", () => {
    const parsed = bidSchema.safeParse({
      contractorId: CONTRACTOR,
      totalCents: 4_200_000,
      categoryBreakdown: { kitchen: 1_800_000, bathroom: 900_000, flooring: 700_000 },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.categoryBreakdown).toEqual({ kitchen: 1_800_000, bathroom: 900_000, flooring: 700_000 });
    }
  });

  it("(a) an omitted breakdown and an empty breakdown both parse", () => {
    expect(bidSchema.safeParse({ contractorId: CONTRACTOR, totalCents: 100 }).success).toBe(true);
    expect(bidSchema.safeParse({ contractorId: CONTRACTOR, totalCents: 100, categoryBreakdown: {} }).success).toBe(true);
  });

  it("(c) a provided-but-invalid value still rejects", () => {
    for (const bad of ["abc", -1, 1.5, Number.NaN]) {
      const parsed = bidSchema.safeParse({
        contractorId: CONTRACTOR,
        totalCents: 100,
        categoryBreakdown: { kitchen: bad },
      });
      expect(parsed.success, `kitchen=${String(bad)}`).toBe(false);
    }
  });

  it("(c) an unknown category key still rejects", () => {
    const parsed = bidSchema.safeParse({
      contractorId: CONTRACTOR,
      totalCents: 100,
      categoryBreakdown: { conservatory: 100 },
    });
    expect(parsed.success).toBe(false);
  });

  it("cleanBidBreakdown drops zero / absent categories, keeps priced ones", () => {
    expect(cleanBidBreakdown({ kitchen: 500, demolition: 0, flooring: 250 })).toEqual({ kitchen: 500, flooring: 250 });
    expect(cleanBidBreakdown({})).toEqual({});
    expect(cleanBidBreakdown(undefined)).toEqual({});
    expect(cleanBidBreakdown(null)).toEqual({});
  });

  it("(b) the matrix excludes not-bid and zero categories", () => {
    const names = new Map([
      ["c-1", "GC One"],
      ["c-2", "GC Two"],
    ]);
    const { categories, matrix } = buildBidCategoryMatrix(
      [
        // The natural partial bid.
        { id: "b-1", contractorId: "c-1", categoryBreakdown: { kitchen: 1_800_000, bathroom: 900_000, flooring: 700_000 } },
        // The old exhaustive workaround: 23 keys, zeros elsewhere.
        {
          id: "b-2",
          contractorId: "c-2",
          categoryBreakdown: { kitchen: 1_650_000, bathroom: 0, flooring: 0, demolition: 0, roof: 0, hvac: 0 },
        },
      ],
      names,
    );
    expect(categories).toEqual(["bathroom", "flooring", "kitchen"]);
    const kitchen = matrix.find((m) => m.category === "kitchen")!;
    expect(kitchen.cells).toEqual([
      { bidId: "b-1", contractorName: "GC One", cents: 1_800_000 },
      { bidId: "b-2", contractorName: "GC Two", cents: 1_650_000 },
    ]);
    expect(kitchen.minCents).toBe(1_650_000);
    expect(kitchen.maxCents).toBe(1_800_000);
    expect(kitchen.spreadCents).toBe(150_000);
    // A category only one bid priced shows null — not 0 — for the other.
    const bathroom = matrix.find((m) => m.category === "bathroom")!;
    expect(bathroom.cells[1].cents).toBeNull();
  });
});
