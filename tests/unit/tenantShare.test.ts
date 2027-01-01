/** Whose the balance is on a lease a housing authority pays part of (server/services/rental/tenantShare.ts). */
import { describe, expect, it } from "vitest";
import { tenantShareOf, type SharedCharge } from "../../server/services/rental/tenantShare";

const rent = (over: Partial<SharedCharge> = {}): SharedCharge => ({
  chargeType: "base_rent", amountCents: 100_000, lateFeeCents: 0, paidCents: 0, hapPortionCents: 70_000, tenantPortionCents: 30_000, ...over,
});
const share = (charges: SharedCharge[], hapPaidCents = 0, isSection8 = true) => {
  const s = tenantShareOf({ isSection8, charges, hapPaidCents });
  // Every cent owed is on exactly one side, and no side is negative.
  expect(s.tenantCents + s.housingAuthorityCents + s.unassignedCents).toBe(s.balanceCents);
  expect(Math.min(s.tenantCents, s.housingAuthorityCents, s.unassignedCents)).toBeGreaterThanOrEqual(0);
  return [s.tenantCents, s.housingAuthorityCents, s.unassignedCents];
};

describe("whose the balance is", () => {
  it("a lease with no subsidy owes all of it itself", () => {
    const s = tenantShareOf({ isSection8: false, hapPaidCents: 0, charges: [rent({ hapPortionCents: null, tenantPortionCents: null, paidCents: 40_000 })] });
    expect(s).toMatchObject({ subsidised: false, balanceCents: 60_000, tenantCents: 60_000, housingAuthorityCents: 0 });
  });

  it("splits an unpaid month, and takes each side's payments off its own part", () => {
    expect(share([rent()])).toEqual([30_000, 70_000, 0]);
    expect(share([rent({ paidCents: 70_000 })], 70_000)).toEqual([30_000, 0, 0]);
    expect(share([rent({ paidCents: 30_000 })])).toEqual([0, 70_000, 0]);
    expect(share([rent({ paidCents: 80_000 })], 70_000)).toEqual([20_000, 0, 0]);
  });

  it("follows a housing-authority payment that cleared the tenant's older month", () => {
    // January: the authority's 700 landed, the tenant paid nothing. February's
    // 700 closed January's last 300 first, so only February is open.
    const jan = rent({ paidCents: 100_000 });
    const feb = rent({ paidCents: 40_000 });
    expect(share([jan, feb], 140_000)).toEqual([60_000, 0, 0]);
  });

  it("counts money of unclear origin as the tenant's, which asks for the least", () => {
    // The same 700, recorded without saying it came from the housing authority.
    expect(share([rent({ paidCents: 70_000 })], 0)).toEqual([0, 30_000, 0]);
  });

  it("never asks for more than the balance when the authority paid more than its part", () => {
    expect(share([rent({ paidCents: 80_000 })], 80_000)).toEqual([20_000, 0, 0]);
  });

  it("a late fee and a charge that isn't rent are the tenant's", () => {
    expect(share([rent({ lateFeeCents: 5_000 }), rent({ chargeType: "utility_billback", amountCents: 4_000, hapPortionCents: null, tenantPortionCents: null })])).toEqual([39_000, 70_000, 0]);
  });

  it("a voided month is nobody's, though its split is still written on it", () => {
    expect(share([rent({ amountCents: 0 }), rent()])).toEqual([30_000, 70_000, 0]);
  });

  it("works from one side when only one is recorded, and guesses neither when none is", () => {
    expect(share([rent({ tenantPortionCents: null })])).toEqual([30_000, 70_000, 0]);
    expect(share([rent({ hapPortionCents: null })])).toEqual([30_000, 70_000, 0]);
    expect(share([rent({ hapPortionCents: null, tenantPortionCents: null })])).toEqual([0, 0, 100_000]);
    expect(share([rent({ tenantPortionCents: 20_000 })])).toEqual([20_000, 70_000, 10_000]);
  });

  it("a split on the charge is enough, whatever the lease says", () => {
    expect(share([rent()], 0, false)).toEqual([30_000, 70_000, 0]);
  });
});
