/**
 * An Inbox reply whose answer was lost (a dropped connection, a restart, 30
 * seconds) was reported as not sent, and pressing Send again mailed the seller
 * twice. Through the real route, the real once-only record and a real
 * database; only the step that hands the email to the mail company is a
 * stand-in, so nothing here can send.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const H = vi.hoisted(() => ({ org: null as { id: number } | null, userId: "", perform: vi.fn() }));

vi.mock("../../server/utils/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/utils/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: { id: H.userId } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: H.org, organizationId: H.org?.id }); next(); },
}));

useRealDb("inboxReplySendsOnce");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const tag = `iro${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const MAYBE = { error: "CONFLICT", message: "This reply may already have gone out, so it wasn't sent again.", details: { reason: "may_have_been_sent" } };

describe.runIf(realDbAvailable)("an Inbox reply goes out once (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let org: { id: number };
  let leadId = 0;
  let key = "";

  const send = (headers: Record<string, string> = { "Idempotency-Key": key }, text = "Noon works.") =>
    request(app).post("/api/send-email").set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").set(headers)
      .send({ to: "seller@example.test", subject: "Re: closing", text, html: `<p>${text}</p>`, leadId });
  const thread = () => db.select().from(schema.leadEmails).where(eq(schema.leadEmails.leadId, leadId));
  const history = async () => (await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.organizationId, org.id), eq(schema.auditLog.entityType, "email_send")))).length;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    org = (await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never).returning())[0];
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-owner`, role: "owner" } as never);
    const { emailService } = await import("../../server/services/emailService");
    Reflect.set(emailService, "performSend", H.perform);
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
  });

  beforeEach(async () => {
    H.org = org;
    H.userId = `${tag}-owner`;
    key = `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    H.perform.mockReset().mockImplementation(async () => ({ success: true, messageId: `m-${key}`, attempts: 1 }));
    leadId = (await db.insert(schema.leads).values({ organizationId: org.id, firstName: "Sam", lastName: tag, email: "seller@example.test" } as never).returning())[0].id;
  });

  afterAll(async () => {
    // The history of sends cannot be deleted, so the empty account stays.
    await deleteOrgRows(db, [org.id]).catch(() => undefined);
  });

  it("Send pressed again after a lost answer finds the first one: one email, one line on the thread, one in the history", async () => {
    const before = await history();
    const first = await send();
    const second = await send();
    expect([first.status, second.status], JSON.stringify([first.body, second.body])).toEqual([200, 200]);
    expect(second.body).toEqual({ success: true, messageId: `m-${key}` });
    expect(H.perform).toHaveBeenCalledTimes(1);
    expect(await thread()).toMatchObject([{ bodyText: "Noon works.", messageId: `m-${key}` }]);
    expect(await history()).toBe(before + 1);
  });

  it("a first try that went out but never reached the lead's thread is put there by the second press", async () => {
    await send();
    await db.delete(schema.leadEmails).where(and(eq(schema.leadEmails.leadId, leadId), eq(schema.leadEmails.organizationId, org.id)));
    expect((await send()).status).toBe(200);
    expect(H.perform).toHaveBeenCalledTimes(1);
    expect(await thread()).toHaveLength(1);
  });

  it("when nobody can say whether it went out, it says so and does not send again", async () => {
    H.perform.mockResolvedValue({ success: false, error: "socket hang up", errorType: "network_error", attempts: 1 });
    for (let press = 0; press < 2; press++) {
      const res = await send();
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject(MAYBE);
      expect(JSON.stringify(res.body)).not.toContain("Outward action");
    }
    expect(H.perform).toHaveBeenCalledTimes(1);
    expect(await thread()).toEqual([]);
  });

  it("a try the restart cut off counts as maybe sent", async () => {
    await send();
    await db.update(schema.outwardActions).set({ status: "in_flight", externalId: null })
      .where(and(eq(schema.outwardActions.organizationId, org.id), eq(schema.outwardActions.idempotencyKey, `inbox_reply:${key}`)));
    const res = await send();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject(MAYBE);
    expect(H.perform).toHaveBeenCalledTimes(1);
  });

  it("a send that was plainly refused says why, and can be pressed again once that is fixed", async () => {
    H.perform.mockResolvedValueOnce({ success: false, error: "Connect your email in Settings to send this.", errorType: "configuration_error", attempts: 1 });
    const refused = await send();
    expect([refused.status, refused.body.message]).toEqual([422, "Connect your email in Settings to send this."]);
    expect((await send()).status).toBe(200);
    expect(H.perform).toHaveBeenCalledTimes(2);
  });

  it("a second reply written on purpose goes out, with its own key or with none", async () => {
    await send();
    await send({ "Idempotency-Key": `${key}-2` });
    await send({});
    await send({});
    expect(H.perform).toHaveBeenCalledTimes(4);
  });

  it("refuses a key it could not keep", async () => {
    for (const bad of ["short", "x".repeat(101), "has a space"]) expect((await send({ "Idempotency-Key": bad })).status).toBe(400);
    expect(H.perform).not.toHaveBeenCalled();
  });
});
