/**
 * A bought phone number is the one texts leave from, and a released one is
 * really released (2026-12-31).
 *
 * "Set default" set a flag nothing read. "Released" was said whatever Twilio
 * answered, and the customer went on paying for a number that had left the list.
 * Runs the real routes and the real sender lookup with Twilio's answers stubbed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SID = "AC" + "a".repeat(32);
const PN = "PN" + "b".repeat(32);
const h = vi.hoisted(() => ({ key: null as string | null, numbers: [] as Array<Record<string, unknown>> }));

vi.mock("../../server/services/byok/key-vault", () => ({
  getByokCredential: vi.fn(async () => h.key),
  lastConnectedTwilioNumber: vi.fn(async () => (h.key ? { accountSid: h.key.split(":")[0], phoneNumber: h.key.split(":")[2] } : null)),
  setByokCredential: vi.fn(async (args: { plaintext: string }) => { h.key = args.plaintext; }),
}));
vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/storage", () => ({
  db: {},
  storage: {
    getOrganizationIntegration: async () => undefined,
    createAuditLogEntry: async () => undefined,
    getProvisionedPhoneNumbers: async () => h.numbers,
    getProvisionedPhoneNumber: async (_org: number, id: number) => h.numbers.find((n) => n.id === id),
    createProvisionedPhoneNumber: async (n: Record<string, unknown>) => { h.numbers.push({ ...n, id: 9 }); return { ...n, id: 9 }; },
    updateProvisionedPhoneNumber: async (id: number, d: Record<string, unknown>) => ({ ...h.numbers.find((n) => n.id === id), ...d }),
    deleteProvisionedPhoneNumber: async (id: number) => { h.numbers = h.numbers.filter((n) => n.id !== id); },
  },
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: (q: { user?: unknown }, _s: unknown, n: () => void) => { q.user = { id: "u1" }; n(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (q: { organization?: unknown }, _s: unknown, n: () => void) => { q.organization = { id: 7, name: "Acme", subscriptionTier: "pro" }; n(); },
}));
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<object>()),
  requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));

let app: express.Express;
const calls: Array<{ url: string; method: string; body: string }> = [];
let answer: { status: number; body?: unknown } | "down";

beforeAll(async () => {
  vi.stubEnv("APP_URL", "https://app.example.test");
  app = express();
  app.use(express.json());
  (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
}, 120_000);
afterAll(() => { vi.unstubAllEnvs(); });

beforeEach(() => {
  calls.length = 0;
  answer = { status: 200, body: {} };
  h.key = `${SID}:tok:+15125550100`;
  h.numbers = [
    { id: 1, organizationId: 7, phoneNumber: "+15125550100", twilioSid: PN, friendlyName: "Old", status: "active", isDefault: false },
    { id: 2, organizationId: 7, phoneNumber: "+15125550222", twilioSid: PN.replace(/b/g, "c"), friendlyName: "New", status: "active", isDefault: true },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: String(init.body ?? "") });
    if (answer === "down") throw new Error("ECONNRESET secret-detail");
    return new Response(answer.status === 204 ? null : JSON.stringify(answer.body ?? {}), { status: answer.status });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const defaults = async () => (await request(app).get("/api/phone-numbers")).body.filter((n: { isDefault: boolean }) => n.isDefault).map((n: { id: number }) => n.id);
const sender = async () => (await import("../../server/services/comms/providers/twilio")).orgByoTwilioNumber(7);

describe("the default number", () => {
  it("is the one texts leave from, whatever our own flag says", async () => {
    expect(await defaults()).toEqual([1]);
    h.key = null;
    expect(await defaults()).toEqual([]);
  });

  it("set in Settings becomes the sender, and Twilio is told where replies go", async () => {
    const res = await request(app).patch("/api/phone-numbers/2").send({ isDefault: true });
    expect(res.status).toBe(200);
    expect(await sender()).toBe("+15125550222");
    expect(h.key).toBe(`${SID}:tok:+15125550222`);
    expect(await defaults()).toEqual([2]);
    expect(calls).toEqual([expect.objectContaining({ method: "POST", url: expect.stringContaining(`IncomingPhoneNumbers/${h.numbers[1].twilioSid}.json`) })]);
    expect(Object.fromEntries(new URLSearchParams(calls[0].body))).toEqual({ SmsUrl: "https://app.example.test/api/webhooks/twilio/sms", SmsMethod: "POST" });
  });

  it.each([
    [404, /isn't on the Twilio account you have connected/],
    [401, /didn't accept the saved login/],
    [503, /didn't answer/],
    [0, /didn't answer/],
  ])("stays the old one when Twilio answers %s", async (status, words) => {
    answer = status === 0 ? "down" : { status };
    const res = await request(app).patch("/api/phone-numbers/2").send({ isDefault: true });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(words);
    expect(res.body.message).toMatch(/texts still go out from the old/);
    expect(await sender()).toBe("+15125550100");
  });

  it("renaming a number does not touch the sender or Twilio", async () => {
    expect((await request(app).patch("/api/phone-numbers/2").send({ friendlyName: "Ranch line" })).body.friendlyName).toBe("Ranch line");
    expect(calls).toEqual([]);
    expect(await sender()).toBe("+15125550100");
  });
});

describe("a bought number", () => {
  it("is told where to deliver replies when it is bought", async () => {
    answer = { status: 201, body: { phone_number: "+15125550333", sid: PN, friendly_name: "x" } };
    expect((await request(app).post("/api/phone-numbers").send({ phoneNumber: "+15125550333" })).status).toBe(200);
    expect(new URLSearchParams(calls[0].body).get("SmsUrl")).toBe("https://app.example.test/api/webhooks/twilio/sms");
  });

  it.each([
    [400, /nothing was bought. It may have just been taken/],
    [401, /didn't accept the saved login, so nothing was bought/],
    // These settle nothing: Twilio may have sold it before the answer was lost.
    [408, /may have been bought. Check your Twilio account/],
    [500, /may have been bought. Check your Twilio account/],
    [502, /may have been bought. Check your Twilio account/],
    [504, /may have been bought. Check your Twilio account/],
  ])("that Twilio answers %s to is not added, and says what is known", async (status, words) => {
    answer = { status };
    const res = await request(app).post("/api/phone-numbers").send({ phoneNumber: "+15125550333" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(words);
    expect(h.numbers).toHaveLength(2);
  });
});

describe("a purchase whose ending is lost", () => {
  // Twilio may have sold the number by then. "Something went wrong" invites a
  // second try, and a second number on the customer's bill.
  const buy = async () => (await request(app).post("/api/phone-numbers").send({ phoneNumber: "+15125550333" }));
  const checkFirst = (res: { status: number; body: { message: string } }) => {
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/may have been bought. Check your Twilio account before you try again/);
    expect(res.body.message).not.toMatch(/secret-detail/);
  };

  it("because the connection dropped", async () => {
    answer = "down";
    checkFirst(await buy());
    expect(h.numbers).toHaveLength(2);
  });

  it("because the answer was cut short", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"sid":"PN', { status: 201 })));
    checkFirst(await buy());
    expect(h.numbers).toHaveLength(2);
  });

  it("because the number couldn't be added to our list", async () => {
    answer = { status: 201, body: { phone_number: "+15125550333", sid: PN, friendly_name: "x" } };
    const { storage } = await import("../../server/storage");
    const add = vi.spyOn(storage, "createProvisionedPhoneNumber").mockRejectedValueOnce(new Error("secret-detail"));
    checkFirst(await buy());
    add.mockRestore();
  });
});

describe("releasing a number", () => {
  it.each([[204, true], [404, false]])("takes it off the list when Twilio answers %s, called released: %s", async (status, released) => {
    answer = { status };
    const res = await request(app).delete("/api/phone-numbers/2");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, released });
    expect(h.numbers.map((n) => n.id)).toEqual([1]);
  });

  it.each([[401, /login/], [409, /refused/], [500, /didn't answer/], [0, /didn't answer/]])("keeps it, and says it still costs money, when Twilio answers %s", async (status, words) => {
    answer = status === 0 ? "down" : { status };
    const res = await request(app).delete("/api/phone-numbers/2");
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(words);
    expect(res.body.message).toMatch(/Twilio still bills you for it/);
    expect(res.body.message).not.toMatch(/secret-detail/);
    expect(h.numbers).toHaveLength(2);
  });

  it("keeps it when Twilio is no longer connected", async () => {
    h.key = null;
    const res = await request(app).delete("/api/phone-numbers/2");
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Twilio isn't connected/);
    expect(h.numbers).toHaveLength(2);
    expect(calls).toEqual([]);
  });
});
