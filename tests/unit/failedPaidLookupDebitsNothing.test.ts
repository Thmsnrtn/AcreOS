/**
 * A paid data lookup that did not answer costs the customer nothing.
 *
 * The support remediation map listed "paid data lookup failed → refund" as a
 * gap to confirm. Read against the code, the registry never takes the money
 * in the first place: `ProviderRegistry.lookup` debits the org's credit pool
 * only after a PAID, non-cached provider SUCCESS (the debit sits on the
 * success path, after `provider.lookup` resolved). The two callers that
 * pre-debit (residentialComps, countyLandSales) give the pre-debit back when
 * nothing billable happened — pinned in residentialComps.test.ts and
 * countyLandSalesForOrg.test.ts.
 *
 * The registry half had no pin: these tests hold it. A provider that throws,
 * or a ladder where every paid provider fails, debits nothing; the same
 * provider answering is debited (vacuity: the spy sees a real debit).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/byok/dataByok", () => ({
  getConnectedDataProviders: async () => new Set<string>(),
  resolveDataProviderKey: async () => null,
}));

let Registry: typeof import("../../server/services/providers/provider-registry");

beforeEach(async () => {
  vi.resetModules();
  Registry = await import("../../server/services/providers/provider-registry");
});

function paidProvider(name: string, behaviour: "answers" | "throws" | "rejects") {
  const answer = {
    provider: name,
    category: "parcel_data",
    confidence: 80,
    costCents: 5,
    fetchedAt: new Date(),
    cached: false,
    latencyMs: 5,
    data: { ok: true },
    source: "Regrid",
  };
  return {
    name,
    displayName: name,
    categories: ["parcel_data"],
    supportedInputTypes: ["coordinates" as const],
    tierRequired: "free" as const,
    costPerLookupCents: vi.fn().mockReturnValue(5),
    isConfigured: vi.fn().mockResolvedValue(true),
    lookup:
      behaviour === "answers"
        ? vi.fn().mockResolvedValue(answer)
        : behaviour === "throws"
          ? vi.fn(() => {
              throw new Error("vendor 503");
            })
          : vi.fn().mockRejectedValue(new Error("vendor timeout")),
    healthCheck: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 1, checkedAt: new Date() }),
  };
}

const input = { type: "coordinates" as const, latitude: 30.1, longitude: -97.7 };

function spyDebit(registry: unknown) {
  return vi
    .spyOn(registry as { debitPaidLookup: (...a: unknown[]) => Promise<void> }, "debitPaidLookup")
    .mockResolvedValue(undefined);
}

describe("a paid lookup that did not answer debits nothing", () => {
  it("vacuity: the same paid provider answering IS debited", async () => {
    const { providerRegistry } = Registry;
    const debit = spyDebit(providerRegistry);
    providerRegistry.register("parcel_data", paidProvider("paid-ok", "answers") as never, 10);
    const r = await providerRegistry.lookup("parcel_data", input, "free", 1000, 7);
    expect(r).not.toBeNull();
    expect(debit).toHaveBeenCalledTimes(1);
  });

  it("a provider whose lookup rejects is not debited", async () => {
    const { providerRegistry } = Registry;
    const debit = spyDebit(providerRegistry);
    const p = paidProvider("paid-rejects", "rejects");
    providerRegistry.register("parcel_data", p as never, 10);
    const r = await providerRegistry.lookup("parcel_data", input, "free", 1000, 7);
    expect(p.lookup).toHaveBeenCalled();
    expect(r).toBeNull();
    expect(debit).not.toHaveBeenCalled();
  });

  it("a provider whose lookup throws synchronously is not debited", async () => {
    const { providerRegistry } = Registry;
    const debit = spyDebit(providerRegistry);
    const p = paidProvider("paid-throws", "throws");
    providerRegistry.register("parcel_data", p as never, 10);
    const r = await providerRegistry.lookup("parcel_data", input, "free", 1000, 7);
    expect(p.lookup).toHaveBeenCalled();
    expect(r).toBeNull();
    expect(debit).not.toHaveBeenCalled();
  });

  it("when the first paid provider fails and the next answers, only the answer is debited", async () => {
    const { providerRegistry } = Registry;
    const debit = spyDebit(providerRegistry);
    const first = paidProvider("paid-first-fails", "rejects");
    providerRegistry.register("parcel_data", first as never, 10);
    providerRegistry.register("parcel_data", paidProvider("paid-second-ok", "answers") as never, 20);
    const r = await providerRegistry.lookup("parcel_data", input, "free", 1000, 7);
    expect(first.lookup, "the failing provider was tried first").toHaveBeenCalled();
    expect(r).not.toBeNull();
    expect(debit).toHaveBeenCalledTimes(1);
    expect((debit.mock.calls[0] as unknown[])[2]).toBe("paid-second-ok");
  });
});
