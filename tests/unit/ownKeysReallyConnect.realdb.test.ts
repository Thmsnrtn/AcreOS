/**
 * A key the app shows as connected is one it can use (2026-12-28). Real route,
 * real vault, and the email sender's own reading of what was saved.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq, isNull } from "drizzle-orm";
import { BYOK_CHANNELS_NOT_BUILT } from "@shared/billing/byok-tiers";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("ownKeysReallyConnect.realdb.test.ts");
vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));

const amazon = vi.hoisted(() => ({ refusal: null as string | null, asked: 0 }));
vi.mock("@aws-sdk/client-ses", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/client-ses")>()),
  SESClient: class {
    async send() {
      amazon.asked++;
      if (amazon.refusal) throw Object.assign(new Error("refused"), { name: amazon.refusal });
      return {};
    }
  },
}));

const tag = `keys${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const good = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret/for+tests", region: "us-west-2", fromEmail: "me@sender.test" }; // secret-scan:allow

describe.runIf(realDbAvailable)("connecting your own accounts — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let org: typeof import("@shared/schema").organizations.$inferSelect;

  const save = (channel: string, value: unknown, requireValidation = false) =>
    request(app).post("/api/byok").send({ channel, plaintext: typeof value === "string" ? value : JSON.stringify(value), requireValidation });
  const connected = async (channel: string) =>
    (await db.select().from(s.byokCredentials).where(and(
      eq(s.byokCredentials.organizationId, org.id), eq(s.byokCredentials.channel, channel), isNull(s.byokCredentials.revokedAt),
    ))).length === 1;
  const mayEmail = async () =>
    (await import("../../server/services/emailService")).counterpartyEmailIdentityStatus(org.id);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag, subscriptionTier: "pro", subscriptionStatus: "active" }).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: tag, role: "owner" });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: tag }, organization: org, organizationId: org.id });
      next();
    });
    app.use("/api/byok", (await import("../../server/routes-byok")).default);
  });
  beforeEach(async () => {
    amazon.refusal = null;
    amazon.asked = 0;
    await db.delete(s.byokCredentials).where(eq(s.byokCredentials.organizationId, org.id));
    await db.delete(s.verifiedEmailDomains).where(eq(s.verifiedEmailDomains.organizationId, org.id));
  });
  afterAll(async () => {
    // audit_log rows are append-only, and connecting a key writes one.
    if (org) await deleteOrgRows(db, [org.id]).catch(() => undefined);
    vi.unstubAllEnvs();
  });

  // Founder decision 2026-12-30: texts and email go out only on the customer's
  // own accounts, so every paid plan may connect them.
  it("Starter connects its own email and texting, and can then send; Lob and data stay on Pro; Free gets none", async () => {
    const pro = org;
    try {
      org = { ...pro, subscriptionTier: "starter" };
      expect((await save("ses", good)).status).toBe(200);
      expect((await mayEmail()).canSend).toBe(true);
      expect((await save("twilio", `AC${"0".repeat(32)}:token:+15550001111`)).status).toBe(200);
      expect(await connected("twilio")).toBe(true);
      for (const channel of ["lob", "postgrid", "regrid", "attom", "batch_skiptracing", "rapidapi"]) {
        const res = await save(channel, "live_0000000000");
        expect(res.status, channel).toBe(403);
        expect(res.body.message, channel).toContain("needs the Pro plan or above");
        expect(await connected(channel), channel).toBe(false);
      }
      org = { ...pro, subscriptionTier: "free" };
      for (const channel of ["ses", "twilio", "sendgrid"]) {
        const res = await save(channel, channel === "ses" ? good : "AC:token:+1");
        expect(res.status, channel).toBe(403);
        expect(res.body.message, channel).toContain("on every paid plan");
      }
    } finally {
      org = pro;
    }
  });

  it("an Amazon key saved here is the one email goes out on", async () => {
    expect((await mayEmail()).canSend).toBe(false);
    const res = await save("ses", good);
    expect(res.status, res.text).toBe(200);
    // The end the customer can recognise, not the end of the stored string.
    expect(res.body.credential.fingerprint).toBe("MPLE");
    expect(await mayEmail()).toMatchObject({ canSend: true, ownSesCredentials: true });
  });

  it.each([
    ["the access key ID alone", good.accessKeyId, /secret access key/],
    ["no secret", { accessKeyId: good.accessKeyId, fromEmail: good.fromEmail }, /secret access key/],
    ["the two swapped", { ...good, accessKeyId: "secret/for+tests" }, /access key ID doesn't look right/],
    ["a region that is another host", { ...good, region: "evil.test/" }, /us-east-1/],
    ["an address that isn't one", { ...good, fromEmail: "me at sender" }, /isn't a valid email/],
    ["no address to send from", { ...good, fromEmail: undefined }, /Add the email address/],
  ])("refuses %s, with the key check off, and saves nothing", async (_what, value, says) => {
    const res = await save("ses", value);
    expect(res.status, res.text).toBe(400);
    expect(res.body.message).toMatch(says);
    expect(await connected("ses")).toBe(false);
  });

  it("needs no address once a sending domain is verified, and a domain still waiting doesn't count", async () => {
    const [domain] = await db.insert(s.verifiedEmailDomains)
      .values({ organizationId: org.id, domain: `${tag}.test`, status: "pending", fromEmail: `me@${tag}.test` }).returning();
    expect((await save("ses", { ...good, fromEmail: undefined })).status).toBe(400);
    await db.update(s.verifiedEmailDomains).set({ status: "verified" }).where(eq(s.verifiedEmailDomains.id, domain.id));
    expect((await save("ses", { ...good, fromEmail: undefined })).status).toBe(200);
    expect((await mayEmail()).ownSesCredentials).toBe(true);
  });

  it("asks Amazon about the key: a wrong one is refused, one allowed only to send is kept", async () => {
    amazon.refusal = "SignatureDoesNotMatch";
    const wrong = await save("ses", good, true);
    expect([wrong.status, wrong.body.message]).toEqual([400, "Amazon rejected the key"]);
    expect(await connected("ses")).toBe(false);
    amazon.refusal = "AccessDenied";
    expect((await save("ses", good, true)).status).toBe(200);
    expect(amazon.asked).toBe(2);
  });

  it("a badly written Twilio value is refused with the key check off too", async () => {
    const res = await save("twilio", "just-an-auth-token");
    expect([res.status, res.body.message]).toEqual([400, "Twilio key must be formatted accountSid:authToken:phoneNumber"]);
    expect((await save("twilio", `AC${"1".repeat(32)}:token:+15551234567`)).status).toBe(200);
  });

  it("offers no service that nothing uses, and one connected earlier can still be removed", async () => {
    expect(BYOK_CHANNELS_NOT_BUILT.length).toBeGreaterThan(0);
    const listed = async () => (await request(app).get("/api/byok")).body.channels.map((c: { channel: string }) => c.channel);
    for (const channel of BYOK_CHANNELS_NOT_BUILT) {
      expect(await listed()).not.toContain(channel);
      const res = await save(channel, "a-perfectly-good-key");
      expect([res.status, await connected(channel)], channel).toEqual([400, false]);

      const { setByokCredential } = await import("../../server/services/byok/key-vault");
      await setByokCredential({ organizationId: org.id, channel: channel as never, plaintext: "a-key-from-before" });
      expect(await listed()).toContain(channel);
      expect((await request(app).delete(`/api/byok/${channel}`)).status).toBe(200);
      expect(await listed()).not.toContain(channel);
    }
    expect(await listed()).toContain("ses");
  });
});
