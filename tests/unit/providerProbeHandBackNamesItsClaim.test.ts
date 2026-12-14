/**
 * DEFECT-0258 (5) — the registry hands a probe back under the claim it was
 * granted. The breaker refuses a hand-back whose claim is not current (a probe
 * presumed lost, replaced, then reporting late), so a registry that named any
 * other claim would either lock out the live probe's release or — were the
 * check loosened — reopen the breaker under it.
 *
 * Behavioural, through `providerRegistry.lookup`: both exits between the gate
 * and the vendor call (a cache hit; a BYOK key that did not resolve with no
 * credits to fall back on). `providerProbeIsHandedBack.test.ts` enumerates
 * those exits from the source; this proves what each one passes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../server/services/byok/dataByok", () => ({
  getConnectedDataProviders: vi.fn(async () => new Set<string>()),
  resolveDataProviderKey: vi.fn(async () => null),
}));
vi.mock("../../server/services/providers/circuit-breaker-store", () => ({
  dbBreakerStore: { load: vi.fn(async () => null), save: vi.fn(async () => {}) },
}));

type Registry = (typeof import("../../server/services/providers/provider-registry"))["providerRegistry"];
interface RegistryInternals {
  breaker: {
    shouldAllow: (name: string) => Promise<unknown>;
    releaseProbe: (name: string, claim: number) => void;
  };
  readCache: (key: string) => Promise<unknown>;
}

const CLAIM = 4242;
const input = { type: "coordinates" as const, latitude: 33.4484, longitude: -112.074 };

function provider(name: string, cost: number) {
  return {
    name,
    displayName: name,
    categories: ["parcel_data"],
    supportedInputTypes: ["coordinates" as const],
    tierRequired: "free" as const,
    costPerLookupCents: vi.fn().mockReturnValue(cost),
    isConfigured: vi.fn().mockResolvedValue(true),
    lookup: vi.fn().mockRejectedValue(new Error("must not be called")),
    healthCheck: vi.fn().mockResolvedValue({ healthy: true, latencyMs: 1, checkedAt: new Date() }),
  };
}

describe("a claimed probe is handed back under its own claim (DEFECT-0258 (5))", () => {
  let registry: Registry;
  let internals: RegistryInternals;
  let release: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules();
    registry = (await import("../../server/services/providers/provider-registry")).providerRegistry;
    internals = registry as unknown as RegistryInternals;
    vi.spyOn(internals.breaker, "shouldAllow").mockResolvedValue({ allowed: true, probe: true, claim: CLAIM });
    release = vi.spyOn(internals.breaker, "releaseProbe");
  });

  it("cache hit", async () => {
    const p = provider("cached-vendor", 0);
    registry.register("parcel_data", p as never, 10);
    const hit = { provider: "cached-vendor", category: "parcel_data", confidence: 80, costCents: 0, fetchedAt: new Date(), cached: true, latencyMs: 0, data: {} };
    vi.spyOn(internals, "readCache").mockResolvedValue(hit);

    const out = await registry.lookup("parcel_data", input, "free", 0);
    expect(out).toBe(hit);
    expect(p.lookup).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("cached-vendor", CLAIM);
  });

  it("a BYOK key that did not resolve, with no credits to fall back on", async () => {
    const byok = await import("../../server/services/byok/dataByok");
    vi.mocked(byok.getConnectedDataProviders).mockResolvedValue(new Set(["byok-vendor"]));
    vi.mocked(byok.resolveDataProviderKey).mockResolvedValue(null);
    const p = provider("byok-vendor", 25);
    registry.register("parcel_data", p as never, 10);
    vi.spyOn(internals, "readCache").mockResolvedValue(null);

    await registry.lookup("parcel_data", input, "free", 0, 77);
    expect(p.lookup).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith("byok-vendor", CLAIM);
  });
});
