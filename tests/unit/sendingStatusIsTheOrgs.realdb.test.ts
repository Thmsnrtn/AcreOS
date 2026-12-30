/**
 * "Can we send email and texts" is answered from the org's own accounts
 * (2026-12-30), and a domain nobody can check is not saved. Real routes, real
 * vault, real database; only SendGrid is stood in for.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sendingStatusIsTheOrgs.realdb.test.ts");
vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));
// The platform's own accounts, which carry no customer's mail.
vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAIOSFODNN7EXAMPLE"); // secret-scan:allow
vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret/for+tests");
vi.stubEnv("AWS_SES_FROM_EMAIL", "system@platform.test");
vi.stubEnv("TWILIO_ACCOUNT_SID", `AC${"2".repeat(32)}`);
vi.stubEnv("TWILIO_AUTH_TOKEN", "token");
vi.stubEnv("TWILIO_PHONE_NUMBER", "+15550001111");

const who = vi.hoisted(() => ({ org: null as unknown as { id: number }, user: "" }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: who.user }; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => {
    req.organization = who.org;
    req.organizationId = who.org.id;
    next();
  },
}));

const tag = `sends${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SES = JSON.stringify({ accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret/for+tests", region: "us-west-2", fromEmail: "me@sender.test" }); // secret-scan:allow

describe.runIf(realDbAvailable)("sending status — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  const realFetch = globalThis.fetch;
  let sendgrid: { status: number; body: unknown } | "down";

  const status = async () => (await request(app).get("/api/integrations/status")).body;
  const connect = (channel: string, plaintext: string) => request(app).post("/api/byok").send({ channel, plaintext, requireValidation: false });
  const add = (domain: string) => request(app).post("/api/email-domains").send({ domain });
  const saved = () => db.select().from(s.verifiedEmailDomains).where(eq(s.verifiedEmailDomains.organizationId, who.org.id));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    who.user = tag;
    [who.org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag, subscriptionTier: "pro", subscriptionStatus: "active" }).returning();
    await db.insert(s.teamMembers).values({ organizationId: who.org.id, userId: tag, role: "owner" });
    app = express();
    app.use(express.json());
    app.use("/api/byok", (req, _res, next) => { Object.assign(req, { user: { id: tag }, organization: who.org, organizationId: who.org.id }); next(); }, (await import("../../server/routes-byok")).default);
    (await import("../../server/routes-core-ai")).registerCoreAIRoutes(app);
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://api.sendgrid.com/")) return realFetch(input, init);
      if (sendgrid === "down") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(sendgrid.body), { status: sendgrid.status });
    });
  });
  beforeEach(async () => {
    sendgrid = { status: 201, body: { id: 91, dns: { dkim: { type: "cname", host: "s1._domainkey", data: "dkim.sendgrid.test", valid: false } } } };
    await db.delete(s.byokCredentials).where(eq(s.byokCredentials.organizationId, who.org.id));
    await db.delete(s.verifiedEmailDomains).where(eq(s.verifiedEmailDomains.organizationId, who.org.id));
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    // audit_log rows are append-only, and connecting a key writes one.
    if (who.org) await deleteOrgRows(db, [who.org.id]).catch(() => undefined);
    vi.unstubAllEnvs();
  });

  it("is no for both until the org connects its own, whatever the platform holds", async () => {
    expect(await status()).toEqual({ email: false, sms: false });
    expect((await connect("ses", SES)).status).toBe(200);
    expect(await status()).toEqual({ email: true, sms: false });
    expect((await connect("twilio", `AC${"1".repeat(32)}:token:+15551234567`)).status).toBe(200);
    expect(await status()).toEqual({ email: true, sms: true });
  });

  it("refuses a domain with no SendGrid account to check it, and saves nothing", async () => {
    const res = await add(`${tag}.test`);
    expect([res.status, res.body.message]).toEqual([400, "Connect your SendGrid account first, in Settings → Pax & connections → Open your keys."]);
    expect(await saved()).toEqual([]);
  });

  it("saves one SendGrid took, with the records to publish", async () => {
    expect((await connect("sendgrid", "SG.key-for-tests")).status).toBe(200);
    expect((await add(`${tag}.test`)).status).toBeLessThan(300);
    expect(await saved()).toMatchObject([{ domain: `${tag}.test`, status: "pending", sendgridDomainId: "91", dnsRecords: [{ host: "s1._domainkey", data: "dkim.sendgrid.test" }] }]);
  });

  it.each([
    ["refused it", { status: 400, body: { errors: [{ message: "bad" }] } }],
    ["did not answer", "down" as const],
  ])("saves nothing when SendGrid %s", async (_what, answer) => {
    expect((await connect("sendgrid", "SG.key-for-tests")).status).toBe(200);
    sendgrid = answer;
    const res = await add(`${tag}.test`);
    expect(res.status).toBe(502);
    expect(res.body.message).toContain("SendGrid did not accept this domain, so nothing was saved.");
    expect(await saved()).toEqual([]);
  });
});
