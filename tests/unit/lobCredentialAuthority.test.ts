/**
 * One Lob credential resolver, BYOK-first (founder-approved consolidation,
 * 2026-08-16).
 *
 * THE DEFECT THIS PINS AGAINST: two live sendLetter paths disagreed on WHOSE
 * Lob account pays. `directMailService.getLobClient` resolved BYOK-first
 * (byok_credentials vault → legacy organization_integrations row → platform
 * key), while `mailProvider.getOrgMailCredentials` queried ONLY the legacy
 * organization_integrations row and fell straight to the platform default. An
 * org whose Lob key lived in the BYOK vault — the documented Universal-BYOK
 * path — therefore sent letters through mailProvider (the autopilot
 * send_letter hand) on ACREOS'S OWN Lob account, against the founder's
 * BYO-rails ruling (2026-07-29).
 *
 * The fix is not "mailProvider also checks the vault" — a THIRD copy of the
 * order is how the second one happened. mailProvider now obtains its client
 * THROUGH directMailService.getLobClient, the single authority. So this file
 * pins two things:
 *
 *   1. The resolution order itself, behaviorally, through the surface that
 *      was broken (mailProvider.sendLetter/sendPostcard): vault first, then
 *      the legacy row, then the platform key — and that earlier tiers
 *      short-circuit the later ones.
 *   2. That mailProvider contains NO independent credential resolution
 *      (source scan, comments stripped): no organization_integrations query,
 *      no vault read, no db import. The defect was a SECOND resolution order
 *      existing at all, so the pin is that one cannot exist.
 *
 * UPDATED 2026-10-17 (founder decision, docs/company/founder-decisions-2026-10-17.md):
 * the deferred "platform fallback" is superseded. The authority now splits in
 * two — `getOwnLobClient` (vault → legacy row, never the platform key) and
 * `getLobClientForLane` (the platform key only for a HOUSE lane, which
 * mail/mailLane.ts grants only under the org's verified sender identity and
 * charges in credits). The order pinned here is therefore
 * vault → legacy row → house lane.
 *
 * UPDATED P9-2b (2026-11-26): the legacy-row tier is REMOVED. getOwnLobClient
 * is vault-only; a lob key that exists only in organization_integrations is
 * invisible until the Stage-2 backfill (scripts/backfill-lob-credentials.ts)
 * copies it into the vault. The order pinned here is now
 * vault → house lane.
 *
 * UPDATED K7-2a (2026-11-26): mailProvider's send paths are RETIRED — the
 * autopilot send_letter hand now calls directMailService directly (org
 * sends) and its narrow org-less sendSystemLetter (system sends). The
 * behavioural pins below therefore run through directMailService's own
 * surface — the authority itself, no adapter in between — and the source
 * scan now pins that mailProvider carries NO send path at all (its
 * remaining surface is getProviderInfo / the MailProvider enum). The
 * canonical operation THROWS on failure where mailProvider returned
 * {success:false}; the hand maps the throw back to its result contract
 * (autopilotSendLetterHand.test.ts pins that mapping).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { fakeSafeFetch } from "../helpers/fakeSafeFetch";
vi.mock("../../server/services/mail/safeFetch", async () => (await import("../helpers/fakeSafeFetch")).fakeSafeFetchModule());
import { houseMail } from "../helpers/fakeHouseMailDb";
// W5a: the owner opt-out list is empty for this test (the guard is proven elsewhere).
vi.mock("../../server/services/trust/ownerSuppression", async () => (await import("../helpers/ownerSuppressionAllowAll")).ownerSuppressionAllowAll);
import fs from "node:fs";
import path from "node:path";

const state = {
  byokKey: null as string | null,
  legacyRow: null as { isEnabled: boolean; credentials: { apiKey?: string } } | null,
  platformKey: { apiKey: "test_platform_key", isTestKey: true } as
    | { apiKey: string; isTestKey: boolean }
    | null,
  /** Which credential tiers were consulted, in order. */
  probes: [] as string[],
  lobCreateCalls: [] as Array<{ kind: string; apiKey: string; params: unknown }>,
  identity: { id: 1, organizationId: 42, name: "Main", companyName: "Test Land Co", addressLine1: "1 Main St", city: "Austin", state: "TX", zipCode: "78701", status: "verified", isActive: true } as Record<string, unknown> | null,
  poolDebits: [] as string[],
  /** The platform live-send interlock. House mail needs it armed AND a live key. */
  armed: false,
};

vi.mock("lob", () => ({
  default: class MockLob {
    apiKey: string;
    letters = {
      create: async (params: unknown) => {
        state.lobCreateCalls.push({ kind: "letter", apiKey: this.apiKey, params });
        return { id: "ltr_1", url: "https://lob.test/ltr_1", expected_delivery_date: "2026-08-20" };
      },
    };
    postcards = {
      create: async (params: unknown) => {
        state.lobCreateCalls.push({ kind: "postcard", apiKey: this.apiKey, params });
        return { id: "psc_1", url: "https://lob.test/psc_1", expected_delivery_date: "2026-08-20" };
      },
    };
    constructor(opts: { apiKey: string }) {
      this.apiKey = opts.apiKey;
    }
  },
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/services/byok/key-vault", () => ({
  getByokCredential: async () => {
    state.probes.push("byok-vault");
    return state.byokKey;
  },
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getOrganizationIntegration: async () => {
      state.probes.push("legacy-row");
      return state.legacyRow;
    },
    getOrganization: async () => ({ id: 42, settings: {} }),
    getDefaultMailSenderIdentity: async () => state.identity ?? undefined,
  },
}));

vi.mock("../../server/services/creditCost", () => ({ creditCost: async () => 120 }));
// House mail (founder decisions 2026-10-17) is pre-paid from PURCHASED
// credits (mail/mailLane.ts chargeHouseMail), whose SQL is faked here
// (tests/helpers/fakeHouseMailDb); a poolDebit would be a defect and is recorded.
vi.mock("../../server/db", async () => (await import("../helpers/fakeHouseMailDb")).fakeHouseMailDbModule);
vi.mock("../../server/services/settings", () => ({ getSetting: async (_k: string, fallback: unknown) => fallback, getStringSetting: async () => null, getNumberSetting: async (_k: string, f: number) => f }));
vi.mock("../../server/services/creditPool", () => ({
  poolDebit: async (a: { action: string }) => {
    state.poolDebits.push(a.action);
    return { allowed: true, debitedCents: 120, remaining: 1, poolMonthly: 1, ledgerRowId: 1, overPool: false };
  },
  refundPoolDebit: async () => undefined,
}));

// integrationCredentials runs for real (it decides plaintext-vs-envelope);
// only the crypto beneath it is mocked. Rows in this file use the plaintext
// shape, which never reaches decrypt.
vi.mock("../../server/services/fieldEncryption", () => ({
  decryptJsonCredentials: () => ({}),
  encryptJsonCredentials: () => "enc:v1:mock",
}));

vi.mock("../../server/services/mail/liveSendInterlock", () => ({
  resolvePlatformLobKey: () => {
    state.probes.push("platform");
    if (!state.platformKey) throw new Error("Lob test key not configured.");
    return state.platformKey;
  },
  isLiveSendArmed: () => state.armed,
}));

// Static imports of directMailService that the client-resolution path never
// touches, mocked so the module loads without a database.
vi.mock("../../server/services/credits", () => ({
  creditService: {
    hasEnoughCredits: async () => true,
    getBalance: async () => 0,
    afterDebitCommitted: () => undefined,
  },
  usageMeteringService: {
    calculateCost: async () => 0,
    recordUsage: async () => undefined,
  },
}));

vi.mock("../../server/utils/simulationMode", () => ({
  shouldSimulate: () => false,
  recordSimulatedAction: async () => ({ id: "sim" }),
}));
vi.mock("../../server/services/byok/toggle", () => ({ isByokEnabled: async () => state.byokKey !== null }));
vi.mock("../../server/services/financial-ledger", () => ({ postOpexSpent: async () => undefined }));

import { sendLetter, sendPostcard, sendSystemLetter } from "../../server/services/directMailService";
import { stripComments } from "../helpers/stripComments";

const TO = { name: "Lee Owner", addressLine1: "2 Dirt Rd", city: "Llano", state: "TX", zip: "78643" };
const FROM = { name: "Test Land Co", addressLine1: "1 Main St", city: "Austin", state: "TX", zip: "78701" };
// A house letter must be CONFIRMED one page (founder decision 2026-10-18):
// a one-page PDF on an https URL, served by the safeFetch stand-in.
const LETTER_FILE = "https://files.example.com/letter.pdf";
const RECIPIENT = { line1: TO.addressLine1, city: TO.city, state: TO.state, zip: TO.zip };

/** An org letter through the canonical operation, as the send_letter hand sends it. */
function orgLetter() {
  return sendLetter({
    organizationId: 42,
    senderIdentity: state.identity as never,
    recipientName: TO.name,
    recipientAddress: RECIPIENT,
    htmlContent: LETTER_FILE,
  });
}

/** An org postcard through the canonical operation. */
function orgPostcard() {
  return sendPostcard({
    organizationId: 42,
    senderIdentity: state.identity as never,
    recipientName: TO.name,
    recipientAddress: RECIPIENT,
    frontHtml: "<h1>front</h1>",
    backHtml: "<h1>back</h1>",
  });
}

/** An org-less system letter — the retired mailProvider org-less path, preserved. */
function systemLetter() {
  return sendSystemLetter({
    recipientName: TO.name,
    recipientAddress: RECIPIENT,
    senderName: FROM.name,
    senderAddress: { line1: FROM.addressLine1, city: FROM.city, state: FROM.state, zip: FROM.zip },
    htmlContent: LETTER_FILE,
  });
}

beforeEach(() => {
  fakeSafeFetch.reset();
  state.armed = false;
  state.byokKey = null;
  state.legacyRow = null;
  state.platformKey = { apiKey: "test_platform_key", isTestKey: true };
  state.probes = [];
  state.lobCreateCalls = [];
  state.poolDebits = [];
  houseMail.reset();
  state.identity = { id: 1, organizationId: 42, name: "Main", companyName: "Test Land Co", addressLine1: "1 Main St", city: "Austin", state: "TX", zipCode: "78701", status: "verified", isActive: true };
  delete process.env.MAIL_MOCK;
  delete process.env.LOB_API_KEY;
});

describe("the canonical operation resolves Lob credentials through the single authority, vault-first", () => {
  it("BYOK vault wins over BOTH the legacy row and the platform key — the org's own account pays", async () => {
    state.byokKey = "live_vault_key";
    state.legacyRow = { isEnabled: true, credentials: { apiKey: "test_row_key" } };

    const result = await orgLetter();

    expect(result.lobId).toBe("ltr_1");
    expect(state.lobCreateCalls[0].apiKey).toBe("live_vault_key");
    // A live customer key is honestly live — the interlock governs only the
    // platform key, never an org's own.
    expect(result.testMode).toBe(false);
    // Vault answered; the later tiers must not even be consulted.
    expect(state.probes.length).toBeGreaterThan(0);
    expect(state.probes.every((p) => p === "byok-vault")).toBe(true);
    expect(state.poolDebits).toEqual([]);
  });

  it("legacy organization_integrations row is IGNORED (P9-2b) — a row-only key is no key until backfilled", async () => {
    state.legacyRow = { isEnabled: true, credentials: { apiKey: "test_row_key" } };

    // With only the TEST platform key available, house mail is refused — so
    // a row-only org is refused exactly like an org with nothing connected.
    // Before P9-2b this send printed on the row's key.
    await expect(orgLetter()).rejects.toThrow(/not available/);
    expect(state.lobCreateCalls).toHaveLength(0);
    expect(state.probes).not.toContain("legacy-row");
    expect(state.poolDebits).toEqual([]);
    expect(houseMail.charges).toEqual([]);
  });

  it("platform key is LAST and only as house mail — vault → house lane (credits)", async () => {
    // House mail runs only on RangeMeridian's LIVE account with the interlock armed.
    state.armed = true;
    state.platformKey = { apiKey: "live_platform_key", isTestKey: false };
    const result = await orgLetter();

    expect(result.lobId).toBe("ltr_1");
    expect(state.lobCreateCalls[0].apiKey).toBe("live_platform_key");
    expect(result.testMode).toBe(false);
    expect(state.probes[0]).toBe("byok-vault");
    expect(state.probes).not.toContain("legacy-row");
    expect(state.probes).toContain("platform");
    expect(state.poolDebits).toEqual([]); // never the monthly pool
    expect(houseMail.charges.map((c) => c.credits)).toEqual([120]); // pre-paid from purchased credits
  });

  it("no own key and only the TEST platform key: house mail refused — a test-env piece is never charged (audit 2026-10-18)", async () => {
    for (const armed of [false, true]) {
      state.armed = armed;
      await expect(orgLetter()).rejects.toThrow(/not available/);
    }
    expect(state.lobCreateCalls).toHaveLength(0);
    expect(houseMail.charges).toEqual([]);
  });

  it("no own key and no verified identity: refused — the platform key is never a silent fallback", async () => {
    state.identity = { ...state.identity, status: "draft" };

    await expect(orgLetter()).rejects.toThrow(/not verified/);
    expect(state.lobCreateCalls).toHaveLength(0);
    expect(state.probes).not.toContain("platform");
    expect(state.poolDebits).toEqual([]);
  });

  it("sendPostcard delegates through the same authority — a vault org's postcards ship on its own account", async () => {
    state.byokKey = "live_vault_key";

    const result = await orgPostcard();

    expect(result.lobId).toBe("psc_1");
    expect(state.lobCreateCalls[0]).toMatchObject({ kind: "postcard", apiKey: "live_vault_key" });
    expect(state.probes.every((p) => p === "byok-vault")).toBe(true);
  });

  it("org-less system mail (sendSystemLetter): platform path unchanged, and the vault is never consulted", async () => {
    const result = await systemLetter();

    expect(result.lobId).toBe("ltr_1");
    expect(result.credentialSource).toBe("platform");
    expect(state.lobCreateCalls[0].apiKey).toBe("test_platform_key");
    expect(state.probes).toEqual(["platform"]);
  });

  it("nothing configured anywhere: still refuses rather than fabricating a send", async () => {
    state.platformKey = null;

    await expect(orgLetter()).rejects.toThrow(/not available/);
    expect(state.lobCreateCalls).toHaveLength(0);
    expect(state.poolDebits).toEqual([]);

    // Org-less system mail with no platform key at all still refuses plainly,
    // with the retired path's exact message.
    await expect(systemLetter()).rejects.toThrow("mail provider not configured");
  });
});

// ─── No second resolution order can exist ────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");

describe("mailProvider carries no send path and no credential resolution (source scan, K7-2a)", () => {
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "server/services/mailProvider.ts"), "utf8"),
  );

  it("keeps its non-send surface (vacuity guard)", () => {
    // The billing/org routes consume exactly this — if it disappeared, every
    // "does not" assertion below could pass on an empty file.
    expect(src).toContain("export function getProviderInfo(");
    expect(src).toContain("export enum MailProvider");
  });

  it("has NO Lob send path left — no SDK, no create, no lane, no client resolution", () => {
    expect(src).not.toMatch(/\bnew\s+Lob\s*\(/);
    expect(src).not.toMatch(/\.\s*(?:letters|postcards)\s*(?:as\s+any\s*\))?\s*\.\s*create\s*\(/);
    expect(src).not.toContain("getLobClientForLane(");
    expect(src).not.toContain("resolveMailLane(");
    expect(src).not.toContain("resolvePlatformLobKey(");
    expect(src).not.toMatch(/export (?:async )?function send(?:Letter|Postcard)\b/);
  });

  it("never queries organization_integrations itself", () => {
    expect(
      /organization_?integrations/i.test(src),
      "mailProvider.ts references organization_integrations again — credential " +
        "resolution belongs to directMailService.getOwnLobClient, the single " +
        "authority (vault-only since P9-2b). A second resolution order is the " +
        "exact defect this pins shut.",
    ).toBe(false);
    expect(src).not.toContain("readIntegrationCredentials");
  });

  it("never reads the BYOK vault itself", () => {
    // Vault-reading here would be resolution-order copy number three.
    expect(src).not.toContain("getByokCredential");
    expect(src).not.toContain("byok/key-vault");
  });

  it("never imports the database", () => {
    expect(src).not.toMatch(/from\s+["']\.\.\/db["']/);
    expect(src).not.toMatch(/\bdb\s*\.\s*select\b/);
  });

  it("the authority resolves the org's own key from the vault ONLY (P9-2b), and never the platform key", () => {
    const dms = stripComments(
      fs.readFileSync(path.join(ROOT, "server/services/directMailService.ts"), "utf8"),
    );
    const start = dms.indexOf("export async function getOwnLobClient");
    const end = dms.indexOf("export async function getLobClientForLane");
    expect(start, "getOwnLobClient not found — renamed?").toBeGreaterThan(-1);
    expect(end, "getLobClientForLane not found — renamed?").toBeGreaterThan(start);
    const body = dms.slice(start, end);
    const vault = body.indexOf("getByokCredential");
    expect(vault, "vault tier missing from getOwnLobClient").toBeGreaterThan(-1);
    expect(body, "legacy-row tier returned to getOwnLobClient — P9-2b removed it").not.toContain("getOrganizationIntegration");
    expect(body, "legacy-row tier returned to getOwnLobClient — P9-2b removed it").not.toContain("readIntegrationCredentials");
    expect(body, "getOwnLobClient must never fall back to RangeMeridian's key").not.toContain("resolvePlatformLobKey");
    const lane = dms.slice(end, dms.indexOf("function getPlatformLobClient"));
    expect(lane).toContain("resolvePlatformLobKey");
  });
});
