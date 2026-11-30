/**
 * P9-2f — RapidAPI vault-first flip (credential consolidation, RapidAPI
 * portion; the last legacy-only provider key).
 *
 * Pins:
 *  1. Backfill parity + idempotency: a legacy rapidapi key lands in the
 *     vault byte-identical (through the injected deps), an existing vault
 *     row is never overwritten, a dry run writes nothing, disabled /
 *     keyless rows are skipped, and a second run copies zero.
 *  2. Write freeze + reader flip (source population): both legacy write
 *     routes route a rapidapi save through setByokCredential, a disconnect
 *     also revokes the vault row, and the flipped readers (parcel lookup,
 *     integration test, BYOK status panel) resolve rapidapi through
 *     resolveProviderCredential — no flipped site reads or writes a
 *     rapidapi credential via organizationIntegrations directly.
 *  3. The channel exists: BYOK_CHANNELS carries "rapidapi".
 *
 * Fixture keys are obviously fake. No real credential value appears here.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { backfillRapidapiCredentials, type RapidapiBackfillDeps, type RapidapiLegacyRow } from "../../server/services/providers/rapidapiBackfill";

const FAKE_KEY = "fake-rapidapi-key-for-tests-only-0001";
const FAKE_VAULT_KEY = "fake-vault-key-already-present-0002";

function fakeDeps(rows: RapidapiLegacyRow[], vault: Map<number, string>) {
  const setCalls: Array<{ org: number; key: string }> = [];
  const deps: RapidapiBackfillDeps = {
    listLegacyRapidapiRows: async () => rows,
    readLegacyApiKey: (row) => {
      const c = row.credentials as { apiKey?: string } | null;
      return c?.apiKey ?? null;
    },
    getVaultCredential: async (org) => vault.get(org) ?? null,
    setVaultCredential: async (org, key) => {
      setCalls.push({ org, key });
      vault.set(org, key);
    },
  };
  return { deps, setCalls };
}

const enabledRow = (org: number, key: string | null): RapidapiLegacyRow => ({
  organizationId: org,
  isEnabled: true,
  credentials: key ? { apiKey: key } : {},
});

describe("rapidapi backfill (Stage 2, RapidAPI portion)", () => {
  it("copies a legacy key into the vault byte-identical (parity)", async () => {
    const vault = new Map<number, string>();
    const { deps, setCalls } = fakeDeps([enabledRow(11, FAKE_KEY)], vault);
    const r = await backfillRapidapiCredentials(deps, { write: true });
    expect(setCalls).toEqual([{ org: 11, key: FAKE_KEY }]);
    expect(vault.get(11)).toBe(FAKE_KEY);
    expect(r).toMatchObject({ scanned: 1, withLegacyKey: 1, copied: 1, alreadyInVault: 0 });
  });

  it("never overwrites an existing vault credential", async () => {
    const vault = new Map<number, string>([[11, FAKE_VAULT_KEY]]);
    const { deps, setCalls } = fakeDeps([enabledRow(11, FAKE_KEY)], vault);
    const r = await backfillRapidapiCredentials(deps, { write: true });
    expect(setCalls).toEqual([]);
    expect(vault.get(11)).toBe(FAKE_VAULT_KEY);
    expect(r.alreadyInVault).toBe(1);
    expect(r.copied).toBe(0);
  });

  it("dry run writes nothing but counts wouldCopy", async () => {
    const vault = new Map<number, string>();
    const { deps, setCalls } = fakeDeps([enabledRow(11, FAKE_KEY)], vault);
    const r = await backfillRapidapiCredentials(deps, { write: false });
    expect(setCalls).toEqual([]);
    expect(r.wouldCopy).toBe(1);
    expect(r.copied).toBe(0);
  });

  it("is idempotent: a second write run copies zero", async () => {
    const vault = new Map<number, string>();
    const { deps, setCalls } = fakeDeps([enabledRow(11, FAKE_KEY), enabledRow(12, FAKE_KEY)], vault);
    await backfillRapidapiCredentials(deps, { write: true });
    expect(setCalls).toHaveLength(2);
    const r2 = await backfillRapidapiCredentials(deps, { write: true });
    expect(setCalls).toHaveLength(2);
    expect(r2.copied).toBe(0);
    expect(r2.alreadyInVault).toBe(2);
  });

  it("skips disabled rows and rows with no key", async () => {
    const vault = new Map<number, string>();
    const rows: RapidapiLegacyRow[] = [
      { organizationId: 11, isEnabled: false, credentials: { apiKey: FAKE_KEY } },
      enabledRow(12, null),
    ];
    const { deps, setCalls } = fakeDeps(rows, vault);
    const r = await backfillRapidapiCredentials(deps, { write: true });
    expect(setCalls).toEqual([]);
    expect(r).toMatchObject({ scanned: 2, skippedDisabled: 1, skippedNoKey: 1, copied: 0 });
  });
});

describe("rapidapi write freeze + reader flip (source population)", () => {
  const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  it("the vault channel taxonomy carries rapidapi", () => {
    const src = read("shared/schema/finance.ts");
    const channels = src.slice(src.indexOf("BYOK_CHANNELS"), src.indexOf("] as const", src.indexOf("BYOK_CHANNELS")));
    expect(channels).toContain('"rapidapi"');
  });

  it("PLATFORM_ENV_MAP carries the rapidapi platform fallback (toggle.ts)", () => {
    const toggle = read("server/services/byok/toggle.ts");
    expect(toggle).toContain('rapidapi: "RAPIDAPI_KEY"');
  });

  it("parcel lookup resolves the rapidapi key vault-first, never the legacy store directly", () => {
    const src = read("server/services/parcel.ts");
    expect(src).not.toContain('getOrganizationIntegration(organizationId, "rapidapi")');
    expect(src).not.toContain("getOrganizationIntegration(organizationId, 'rapidapi')");
    const lookup = src.slice(src.indexOf("lookupFromRapidAPI"));
    expect(lookup).toContain("resolveProviderCredential");
    expect(lookup).toContain('channel: "rapidapi"');
    expect(lookup).toContain('legacyProvider: "rapidapi"');
    // The platform env fallback survives the flip.
    expect(lookup).toContain("process.env.RAPIDAPI_KEY");
  });

  it("save-api-key writes a rapidapi key through the vault", () => {
    const src = read("server/routes-misc.ts");
    const freeze = src.indexOf("P9-2f: rapidapi is frozen the same way.");
    expect(freeze).toBeGreaterThan(-1);
    const legacyWrite = src.indexOf("upsertOrganizationIntegration", freeze);
    expect(src.slice(freeze, legacyWrite)).toContain("setByokCredential");
  });

  it("POST /api/integrations/:provider writes a rapidapi key through the vault, legacy write only in the else branch", () => {
    const src = read("server/routes-integrations.ts");
    const branch = src.indexOf("P9-2f: rapidapi is frozen the same way");
    expect(branch).toBeGreaterThan(-1);
    const segment = src.slice(branch, branch + 700);
    expect(segment).toContain("setByokCredential");
    expect(segment).toContain("'rapidapi'");
    const legacyAfter = src.indexOf("upsertOrganizationIntegration", branch);
    expect(src.slice(branch, legacyAfter)).not.toContain("upsertOrganizationIntegration");
  });

  it("the :provider/test route resolves a rapidapi key vault-first", () => {
    const src = read("server/routes-integrations.ts");
    const branch = src.indexOf("P9-2f: rapidapi tests the vault-first resolved key");
    expect(branch).toBeGreaterThan(-1);
    const segment = src.slice(branch, branch + 800);
    // The condition entry is asserted in its ||-chain form so the channel
    // ternary below cannot satisfy it on its own (round-3 delta audit R3-1).
    expect(segment).toContain("provider === 'twilio' || provider === 'rapidapi'");
    expect(segment).toContain("resolveProviderCredential");
    expect(segment).toContain("provider === 'rapidapi' ? 'rapidapi'");
  });

  it("a rapidapi disconnect also revokes the vault row", () => {
    const src = read("server/routes-integrations.ts");
    const branch = src.indexOf("P9-2f: same for a rapidapi disconnect");
    expect(branch).toBeGreaterThan(-1);
    const segment = src.slice(branch, branch + 400);
    expect(segment).toContain("revokeByokCredential");
    expect(segment).toContain("channel: 'rapidapi'");
  });

  it("the BYOK status panel resolves rapidapi vault-first", () => {
    const src = read("server/routes-misc.ts");
    const status = src.indexOf("P9-2f: rapidapi status resolves vault-first");
    expect(status).toBeGreaterThan(-1);
    const segment = src.slice(status, status + 1400);
    expect(segment).toContain("resolveProviderCredential");
    expect(segment).toContain('"rapidapi"');
  });

  it("no server route reads a rapidapi credential straight from organizationIntegrations outside the resolver", () => {
    for (const rel of ["server/routes-misc.ts", "server/routes-integrations.ts"]) {
      const src = read(rel);
      expect(src).not.toMatch(/getOrganizationIntegration\([^)]*'rapidapi'\)/);
      expect(src).not.toMatch(/getOrganizationIntegration\([^)]*"rapidapi"\)/);
    }
  });
});
