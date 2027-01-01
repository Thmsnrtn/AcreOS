/**
 * County comps for one organization (server/services/countyLandSales.ts): the
 * route that used to call ATTOM directly on AcreOS's key, uncharged.
 *
 *  - Without a tap (confirmCharge) a pool-paid lookup is refused BEFORE any
 *    debit or vendor call: a page load never spends a customer's credits.
 *  - With a tap: the pool is debited through the fail-closed gate first; a
 *    refused debit means no vendor call.
 *  - The org's own ATTOM key: no debit, runs without a tap.
 *  - Nothing billable (no data / cache): the pre-debit is refunded.
 *  - The vendor is reached only via providerRegistry.lookup, ATTOM only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const state = { byok: false, platformKeyed: true, debitAllowed: true, result: null as any, lookupThrows: false, miss: "no_record" };

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/byok/dataByok", () => ({
  getConnectedDataProviders: async () => new Set(state.byok ? ["attom"] : []),
}));
vi.mock("../../server/services/providers/attom-provider", () => ({
  attomProvider: { isConfigured: async () => state.platformKeyed, costPerLookupCents: () => 20 },
}));
vi.mock("../../server/services/creditPool", () => ({
  poolDebit: async () => {
    calls.push("debit");
    return { allowed: state.debitAllowed, debitedCents: state.debitAllowed ? 20 : 0 };
  },
  refundPoolDebit: async () => {
    calls.push("refund");
  },
}));
vi.mock("../../server/services/providers/provider-registry", () => ({
  providerRegistry: {
    lookup: async (category: string, input: any, _tier: string, _bal: number, orgId: number, opts: any) => {
      calls.push(`lookup:${category}:${input.type}:${orgId}:${(opts?.allowProviders ?? []).join(",")}:${opts?.poolPreDebited ? "pre" : "byok"}`);
      if (state.lookupThrows) throw new Error("breaker store unreachable");
      if (!state.result) opts.onMiss({ category, kind: state.miss, sources: ["ATTOM"] });
      return state.result;
    },
  },
}));

import { fetchCountyLandSalesForOrg } from "../../server/services/countyLandSales";

const Q = { state: "TX", county: "Brewster", acreageMin: 10, acreageMax: 30, monthsBack: 18 };
const sale = { apn: "1", saleDate: "2026-06-01", salePrice: 20_000, acreage: 20, pricePerAcre: 1000, address: "" };

beforeEach(() => {
  calls.length = 0;
  Object.assign(state, { byok: false, platformKeyed: true, debitAllowed: true, result: { data: [sale], cached: false, costCents: 20 }, lookupThrows: false, miss: "no_record" });
});

describe("county land sales for an organization", () => {
  it("without a tap, a pool-paid lookup is refused before any debit or vendor call", async () => {
    const r = await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: false });
    expect(r).toMatchObject({ status: "unavailable", reason: "needs_confirmation" });
    expect(calls).toEqual([]);
  });

  it("with a tap: debit first, then the registry, ATTOM only", async () => {
    const r = await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true });
    expect(r).toMatchObject({ status: "ok", byok: false, costCents: 20 });
    expect(calls).toEqual(["debit", "lookup:comps:county:7:attom:pre"]);
  });

  it("a refused debit means no vendor call", async () => {
    state.debitAllowed = false;
    const r = await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true });
    expect(r).toMatchObject({ status: "unavailable", reason: "insufficient_credits" });
    expect(calls).toEqual(["debit"]);
  });

  it("the org's own key: no debit, no tap needed", async () => {
    state.byok = true;
    const r = await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: false });
    expect(r).toMatchObject({ status: "ok", byok: true, costCents: 0 });
    expect(calls).toEqual(["lookup:comps:county:7:attom:byok"]);
  });

  it("nothing billable: the pre-debit is refunded", async () => {
    state.result = null;
    expect(await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true })).toMatchObject({ status: "no_data" });
    expect(calls).toEqual(["debit", "lookup:comps:county:7:attom:pre", "refund"]);
  });

  it("ATTOM not answering is not 'no sales', and is refunded the same", async () => {
    state.result = null;
    state.miss = "unreachable";
    const r = await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true });
    expect(r).toMatchObject({ status: "unavailable", reason: "source_unreachable", message: expect.stringContaining("We couldn't get an answer from ATTOM just now") });
    expect(calls).toEqual(["debit", "lookup:comps:county:7:attom:pre", "refund"]);
  });

  it("a lookup that throws: the pre-debit is refunded and the error still propagates", async () => {
    state.lookupThrows = true;
    await expect(fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true })).rejects.toThrow("breaker store unreachable");
    expect(calls).toEqual(["debit", "lookup:comps:county:7:attom:pre", "refund"]);
  });

  it("the org's own key and a throwing lookup: no debit, so no refund", async () => {
    state.byok = true;
    state.lookupThrows = true;
    await expect(fetchCountyLandSalesForOrg(7, Q, { confirmCharge: false })).rejects.toThrow();
    expect(calls).toEqual(["lookup:comps:county:7:attom:byok"]);
  });

  it("no ATTOM anywhere: unavailable, nothing called", async () => {
    state.platformKeyed = false;
    expect(await fetchCountyLandSalesForOrg(7, Q, { confirmCharge: true })).toMatchObject({ reason: "attom_not_connected" });
    expect(calls).toEqual([]);
  });
});
