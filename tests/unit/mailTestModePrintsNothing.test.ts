/**
 * "Test mode active. No actual mail will be sent or charged." (the campaign
 * send dialog) must be true for an org mailing on its OWN Lob key.
 *
 * DirectMailService picked the org's own client whatever the org's mode, so a
 * LIVE key printed and billed every "test" piece. Drives the real service:
 * only Lob, the vault and the lane's data reads are faked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const S = vi.hoisted(() => {
  process.env.LOB_TEST_API_KEY = "test_platform";
  delete process.env.LOB_LIVE_API_KEY;
  delete process.env.LOB_API_KEY;
  return { ownKey: "live_customer" as string | null, calls: [] as Array<{ kind: string; apiKey: string }> };
});

vi.mock("lob", () => ({
  default: class {
    apiKey: string;
    constructor(o: { apiKey: string }) { this.apiKey = o.apiKey; }
    postcards = { create: async () => (S.calls.push({ kind: "postcard", apiKey: this.apiKey }), { id: "psc_1", expected_delivery_date: "2027-01-05" }) };
    letters = { create: async () => (S.calls.push({ kind: "letter", apiKey: this.apiKey }), { id: "ltr_1", expected_delivery_date: "2027-01-05" }) };
  },
}));
vi.mock("../../server/services/trust/ownerSuppression", async () => (await import("../helpers/ownerSuppressionAllowAll")).ownerSuppressionAllowAll);
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: { getOrganization: async () => ({ id: 42, settings: {} }), createApiUsageLog: async () => undefined } }));
vi.mock("../../server/utils/simulationMode", () => ({ shouldSimulate: () => false, recordSimulatedAction: async () => ({ id: "sim_1" }) }));
vi.mock("../../server/services/byok/key-vault", () => ({ getByokCredential: async () => S.ownKey }));
vi.mock("../../server/services/mail/mailLane", async (orig) => ({
  ...(await orig<typeof import("../../server/services/mail/mailLane")>()),
  resolveMailLane: async (_o: number, spec: unknown) => ({ lane: "own_account", provider: "lob", spec }),
  assertSendableLane: async (l: unknown) => l,
}));

import { DirectMailService } from "../../server/services/directMail";

const who = { name: "Lee Owner", addressLine1: "2 Dirt Rd", city: "Llano", state: "TX", zip: "78643" };
const sendBoth = async (svc: DirectMailService, mode: "test" | "live") => [
  await svc.sendPostcard({ size: "4x6", front: "f", back: "b", to: who, from: who }, mode, 42),
  await svc.sendLetter({ file: "<p>x</p>", to: who, from: who }, mode, 42),
];

beforeEach(() => {
  S.ownKey = "live_customer";
  S.calls = [];
  process.env.LOB_TEST_API_KEY = "test_platform";
});

describe("the org's own test switch, on the org's own Lob key", () => {
  it("test mode never reaches a LIVE own key: both pieces go to the platform sandbox and say so", async () => {
    const results = await sendBoth(new DirectMailService(), "test");
    expect(S.calls).toEqual([
      { kind: "postcard", apiKey: "test_platform" },
      { kind: "letter", apiKey: "test_platform" },
    ]);
    for (const r of results) expect(r).toMatchObject({ isTestMode: true, credentialSource: "platform" });
  });

  it("with no sandbox configured, a test send is refused and nothing reaches Lob", async () => {
    delete process.env.LOB_TEST_API_KEY;
    const svc = new DirectMailService();
    await expect(svc.sendPostcard({ size: "4x6", front: "f", back: "b", to: who, from: who }, "test", 42)).rejects.toThrow(/test mode/i);
    await expect(svc.sendLetter({ file: "<p>x</p>", to: who, from: who }, "test", 42)).rejects.toThrow(/test mode/i);
    expect(S.calls).toEqual([]);
  });

  it("an own TEST key is still the one used in test mode", async () => {
    S.ownKey = "test_customer";
    await sendBoth(new DirectMailService(), "test");
    expect(S.calls.map((c) => c.apiKey)).toEqual(["test_customer", "test_customer"]);
  });

  it("live mode still prints on the org's own live key", async () => {
    const results = await sendBoth(new DirectMailService(), "live");
    expect(S.calls.map((c) => c.apiKey)).toEqual(["live_customer", "live_customer"]);
    for (const r of results) expect(r).toMatchObject({ isTestMode: false, credentialSource: "organization" });
  });
});
