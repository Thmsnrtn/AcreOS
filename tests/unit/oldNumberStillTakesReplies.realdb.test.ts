/**
 * A text to the number a customer used before still reaches them (2026-12-31).
 *
 * The number saved with the Twilio login is how an incoming text finds its
 * organization. Changing it lost the old one: a reply to it was refused, and so
 * was a STOP, after which the app would text that person again from the new
 * number. There are three ways to change it, and each is tried here through the
 * real vault, the real tables and the real incoming-text route. Only Twilio's
 * answers are stood in for.
 */
import crypto from "crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("oldNumberStillTakesReplies.realdb.test.ts");
vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));

const tag = `oldnum${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const org = { id: 0, name: tag, subscriptionTier: "pro" };
vi.mock("../../server/auth", () => ({ isAuthenticated: (q: { user?: unknown }, _s: unknown, n: () => void) => { q.user = { id: tag }; n(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (q: { organization?: unknown }, _s: unknown, n: () => void) => { q.organization = org; n(); },
}));

const ACCOUNT = "AC" + crypto.randomBytes(16).toString("hex");
const OTHER_ACCOUNT = "AC" + crypto.randomBytes(16).toString("hex");
const TOKEN = "obviously-fake-token";
// Its own exchange per run: the route looks across every organization's numbers.
const line = (n: number) => `+1512${String(Date.now()).slice(-6)}${n}`;
const OLD = line(1), NEW = line(2), PERSON = line(3);
const NEW_SID = "PN" + "c".repeat(32), OLD_SID = "PN" + "d".repeat(32);

describe.runIf(realDbAvailable)("after the sending number changes — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let leadId = 0;
  let onAccount: Array<{ sid: string; phone_number: string }>;
  let listAnswers: number;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    const [row] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag, subscriptionTier: "pro", subscriptionStatus: "active" }).returning();
    org.id = row.id;
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: tag, role: "owner" });
    app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use((req, _res, next) => { Object.assign(req, { user: { id: tag }, organization: row, organizationId: row.id }); next(); });
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    app.use("/api/byok", (await import("../../server/routes-byok")).default);
    const misc = await import("../../server/routes-misc");
    await misc.registerTwilioWebhookRoutes(app);
    await misc.registerMiscRoutes(app);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await deleteOrgRows(db, [org.id]).catch(() => undefined);
  });

  beforeEach(async () => {
    onAccount = [{ sid: OLD_SID, phone_number: OLD }, { sid: NEW_SID, phone_number: NEW }];
    listAnswers = 200;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      if (u.pathname.endsWith("/IncomingPhoneNumbers.json") && (init.method ?? "GET") === "GET") {
        const wanted = u.searchParams.get("PhoneNumber");
        return Response.json({ incoming_phone_numbers: onAccount.filter((n) => n.phone_number === wanted) }, { status: listAnswers });
      }
      return Response.json({});
    }));
    await db.delete(s.provisionedPhoneNumbers).where(eq(s.provisionedPhoneNumbers.organizationId, org.id));
    await db.insert(s.provisionedPhoneNumbers).values({ organizationId: org.id, phoneNumber: NEW, twilioSid: NEW_SID, status: "active" });
    await db.delete(s.byokCredentials).where(eq(s.byokCredentials.organizationId, org.id));
    const { setByokCredential } = await import("../../server/services/byok/key-vault");
    await setByokCredential({ organizationId: org.id, channel: "twilio", plaintext: `${ACCOUNT}:${TOKEN}:${OLD}` });
    const [lead] = await db.insert(s.leads).values({ organizationId: org.id, firstName: "Ana", lastName: "Ruiz", phone: PERSON, tcpaConsent: true }).returning();
    leadId = lead.id;
  });

  const numbers = async () => (await db.select().from(s.provisionedPhoneNumbers).where(eq(s.provisionedPhoneNumbers.organizationId, org.id)));
  const sender = async () => (await import("../../server/services/comms/providers/twilio")).orgByoTwilioNumber(org.id);

  /** Text STOP to `to`, signed the way Twilio signs it, and say what became of the person. */
  async function stopTo(to: string): Promise<{ status: number; optedOut: boolean | null }> {
    const params: Record<string, string> = { From: PERSON, To: to, Body: "STOP", MessageSid: `SM${crypto.randomBytes(16).toString("hex")}`, AccountSid: ACCOUNT };
    const signed = "https://acreos.test/api/webhooks/twilio/sms" + Object.keys(params).sort().map((k) => k + params[k]).join("");
    const res = await request(app).post("/api/webhooks/twilio/sms")
      .set("x-forwarded-proto", "https").set("x-forwarded-host", "acreos.test")
      .set("x-twilio-signature", crypto.createHmac("sha1", TOKEN).update(signed).digest("base64"))
      .type("form").send(params);
    const [lead] = await db.select().from(s.leads).where(and(eq(s.leads.id, leadId), eq(s.leads.organizationId, org.id)));
    return { status: res.status, optedOut: lead.doNotContact };
  }

  const setDefault = async () => {
    const id = (await numbers()).find((n) => n.phoneNumber === NEW)!.id;
    return (await request(app).patch(`/api/phone-numbers/${id}`).send({ isDefault: true })).status;
  };
  const retypeTheKey = async () => (await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${ACCOUNT}:${TOKEN}:${NEW}` })).status;
  const smsSettings = async () => (await request(app).post("/api/sms/config").send({ accountSid: ACCOUNT, authToken: TOKEN, fromPhoneNumber: NEW })).status;
  const WAYS = [["Set default", setDefault], ["typing the key again", retypeTheKey], ["the texting form", smsSettings]] as const;

  it.each(WAYS)("%s: a STOP to the old number still opts the person out, and so does one to the new", async (_way, change) => {
    expect(await change()).toBe(200);
    expect(await sender()).toBe(NEW);
    expect(await stopTo(OLD)).toEqual({ status: 200, optedOut: true });
    await db.update(s.leads).set({ doNotContact: false, optOutDate: null }).where(eq(s.leads.id, leadId));
    expect(await stopTo(NEW)).toEqual({ status: 200, optedOut: true });
  });

  it("the old number is on the list once, and can be chosen again", async () => {
    await setDefault();
    const old = (await numbers()).filter((n) => n.phoneNumber === OLD);
    expect(old).toHaveLength(1);
    expect(old[0].twilioSid).toBe(OLD_SID);
    expect((await request(app).patch(`/api/phone-numbers/${old[0].id}`).send({ isDefault: true })).status).toBe(200);
    expect(await sender()).toBe(OLD);
    expect(await numbers()).toHaveLength(2);
  });

  it.each(WAYS)("%s: nothing changes while Twilio can't say whether the old number is theirs", async (_way, change) => {
    listAnswers = 503;
    expect(await change()).toBe(400);
    expect(await sender()).toBe(OLD);
    expect(await stopTo(OLD)).toEqual({ status: 200, optedOut: true });
  });

  /** Settings → disconnect, the same button for both forms below. */
  const disconnect = async () => (await request(app).delete("/api/byok/twilio")).status;
  const RECONNECTS = [["the key form", retypeTheKey], ["the texting form", smsSettings]] as const;

  it.each(RECONNECTS)("disconnected first, then connected with a new number in %s: a STOP to the old one still arrives", async (_form, connect) => {
    expect(await disconnect()).toBe(200);
    expect(await sender()).toBeNull();
    expect(await connect()).toBe(200);
    expect(await sender()).toBe(NEW);
    expect(await stopTo(OLD)).toEqual({ status: 200, optedOut: true });
  });

  it("only the last connection counts: reconnecting the same number lists nothing, and another account claims nothing", async () => {
    await disconnect();
    expect((await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${ACCOUNT}:${TOKEN}:${OLD}` })).status).toBe(200);
    expect((await numbers()).map((n) => n.phoneNumber)).toEqual([NEW]);
    await disconnect();
    expect((await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${OTHER_ACCOUNT}:${TOKEN}:${NEW}` })).status).toBe(200);
    expect((await numbers()).map((n) => n.phoneNumber)).toEqual([NEW]);
  });

  // 2026-12-31: only the very last connection was looked at, so a visit to
  // another account in between lost the first account's number.
  it.each(RECONNECTS)("another account in between, then back with a new number in %s: a STOP to the first number still arrives", async (_form, connect) => {
    expect((await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${OTHER_ACCOUNT}:${TOKEN}:${line(4)}` })).status).toBe(200);
    expect(await connect()).toBe(200);
    expect(await sender()).toBe(NEW);
    expect((await numbers()).map((n) => n.phoneNumber).sort()).toEqual([OLD, NEW].sort());
    expect(await stopTo(OLD)).toEqual({ status: 200, optedOut: true });
  });

  it("the same form saved several times at once lists the old number once", async () => {
    expect(await Promise.all([retypeTheKey(), retypeTheKey(), retypeTheKey(), smsSettings()])).toEqual([200, 200, 200, 200]);
    expect((await numbers()).map((n) => n.phoneNumber).sort()).toEqual([OLD, NEW].sort());
  });

  it("a number is on the list once however many times it is added, and again after it was released", async () => {
    const { storage } = await import("../../server/storage");
    const add = () => storage.createProvisionedPhoneNumber({ organizationId: org.id, phoneNumber: OLD, twilioSid: OLD_SID, status: "active" });
    expect(new Set((await Promise.all([add(), add(), add(), add()])).map((n) => n.id)).size).toBe(1);
    await db.update(s.provisionedPhoneNumbers).set({ status: "released" }).where(eq(s.provisionedPhoneNumbers.organizationId, org.id));
    await add();
    // Given up in Twilio and bought again: the record there is a new one.
    await storage.createProvisionedPhoneNumber({ organizationId: org.id, phoneNumber: OLD, twilioSid: NEW_SID, status: "active" });
    expect((await numbers()).find((n) => n.phoneNumber === OLD && n.status === "active")!.twilioSid).toBe(NEW_SID);
    expect((await numbers()).filter((n) => n.phoneNumber === OLD).map((n) => n.status).sort()).toEqual(["active", "released"]);
  });

  it("earlier connections are told as an account and a number, newest first, never the login", async () => {
    await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${OTHER_ACCOUNT}:${TOKEN}:${NEW}` });
    await disconnect();
    const { getByokCredential, connectedTwilioNumbers } = await import("../../server/services/byok/key-vault");
    expect((await connectedTwilioNumbers(org.id)).slice(0, 2)).toEqual([{ accountSid: OTHER_ACCOUNT, phoneNumber: NEW }, { accountSid: ACCOUNT, phoneNumber: OLD }]);
    expect(await getByokCredential({ organizationId: org.id, channel: "twilio" })).toBeNull();
    expect(await connectedTwilioNumbers(-1)).toEqual([]);
  });

  it("looking at the saved login without using it doesn't mark it as used", async () => {
    const { getByokCredential } = await import("../../server/services/byok/key-vault");
    const lastUsed = async () => {
      await new Promise((r) => setTimeout(r, 150));
      const rows = await db.select({ at: s.byokCredentials.lastUsedAt, revoked: s.byokCredentials.revokedAt }).from(s.byokCredentials).where(eq(s.byokCredentials.organizationId, org.id));
      return rows.find((r) => !r.revoked)!.at;
    };
    expect(await getByokCredential({ organizationId: org.id, channel: "twilio" }, { touchLastUsed: false })).toContain(ACCOUNT);
    expect(await lastUsed()).toBeNull();
    await getByokCredential({ organizationId: org.id, channel: "twilio" });
    expect(await lastUsed()).not.toBeNull();
  });

  it("a number the account no longer has is not put on the list", async () => {
    onAccount = onAccount.filter((n) => n.phone_number !== OLD);
    expect(await setDefault()).toBe(200);
    expect((await numbers()).map((n) => n.phoneNumber)).toEqual([NEW]);
  });

  it("connecting a different Twilio account does not claim the old account's number", async () => {
    expect((await request(app).post("/api/byok").send({ channel: "twilio", plaintext: `${OTHER_ACCOUNT}:${TOKEN}:${NEW}` })).status).toBe(200);
    expect((await numbers()).map((n) => n.phoneNumber)).toEqual([NEW]);
  });
});
