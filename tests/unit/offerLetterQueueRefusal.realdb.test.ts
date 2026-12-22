/**
 * No route lets an offer letter into the mail queue that could not be mailed.
 *
 * The queue is real mail: a worker prints and charges for what is in it. Until
 * 2026-12-21 the send route queued a letter with no text, the worker bounced it
 * within minutes, and the customer saw it go back to Draft with no reason.
 *
 * Real routes over a real database, on this suite's own organizations. The
 * worker is NEVER run here, so nothing can be sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("offerLetterQueueRefusal.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/services/directMailService", () => ({
  sendLetter: vi.fn(async () => { throw new Error("a test must never send mail"); }),
  LetterAlreadySentError: class extends Error {},
}));

const tag = `olq-${Math.random().toString(36).slice(2, 10)}`;
const TEXT = "Dear {firstName}, I offer {offerPrice} for your land.";
let org = 0;
let otherOrg = 0;
let app: express.Express;
let actingOrg = 0;

describe.runIf(realDbAvailable)("the offer-letter queue refuses what cannot be mailed", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (const which of ["a", "b"]) {
      const [o] = await db.insert(organizations).values({ name: `${tag}-${which}`, slug: `${tag}-${which}`, ownerId: `${tag}-${which}` } as never).returning();
      if (which === "a") org = o.id; else otherOrg = o.id;
    }
    actingOrg = org;
    const { registerTeamMessagingRoutes } = await import("../../server/routes-team-messaging");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: actingOrg }, organizationId: actingOrg, user: { id: `${tag}-a` } });
      next();
    });
    registerTeamMessagingRoutes(app);
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, offerLetters } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    await db.delete(offerLetters).where(inArray(offerLetters.organizationId, [org, otherOrg]));
    await db.delete(organizations).where(inArray(organizations.id, [org, otherOrg]));
  });

  async function draft(fields: Record<string, unknown> = {}): Promise<number> {
    const res = await request(app).post("/api/offer-letters").send({ offerAmount: "25000", ...fields });
    expect(res.status, res.text).toBe(201);
    return res.body.id;
  }
  async function stored(id: number) {
    const rows = (await request(app).get("/api/offer-letters")).body as Array<{ id: number; status: string; letterContent: string | null }>;
    return rows.find((r) => r.id === id)!;
  }

  it.each([
    ["no text", {}, /no text yet/],
    ["blank text", { letterContent: "  \n " }, /no text yet/],
    ["a field nothing fills", { letterContent: "Dear {{owner_name}}," }, /\{\{owner_name\}\}.*print exactly like that/],
    ["email only", { letterContent: TEXT, deliveryMethod: "email" }, /doesn't email offer letters/],
  ])("%s: 400 with the reason from every door, and the letter stays a draft", async (_name, fields, reason) => {
    const id = await draft(fields);
    const viaSend = await request(app).post(`/api/offer-letters/${id}/send`).send({});
    const viaPut = await request(app).put(`/api/offer-letters/${id}`).send({ status: "queued" });
    const viaCreate = await request(app).post("/api/offer-letters").send({ offerAmount: "25000", ...fields, status: "queued" });
    for (const res of [viaSend, viaPut, viaCreate]) {
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(reason);
    }
    expect((await stored(id)).status).toBe("draft");
  });

  it("text can be saved on a draft, and then it queues", async () => {
    const id = await draft();
    const saved = await request(app).put(`/api/offer-letters/${id}`).send({ letterContent: TEXT });
    expect(saved.status, saved.text).toBe(200);
    expect(await stored(id)).toMatchObject({ status: "draft", letterContent: TEXT });
    const queued = await request(app).post(`/api/offer-letters/${id}/send`).send({});
    expect(queued.status, queued.text).toBe(200);
    expect(queued.body.status).toBe("queued");

    // Queued text is what gets printed, so it no longer changes.
    const late = await request(app).put(`/api/offer-letters/${id}`).send({ letterContent: "Something else" });
    expect(late.status).toBe(400);
    expect(late.body.message).toMatch(/Only a draft's letter text can be changed/);
    expect((await stored(id)).letterContent).toBe(TEXT);
  });

  it("another organization's letter can be neither written nor queued", async () => {
    const id = await draft({ letterContent: TEXT });
    actingOrg = otherOrg;
    try {
      expect((await request(app).put(`/api/offer-letters/${id}`).send({ letterContent: "x" })).status).toBe(404);
      expect((await request(app).post(`/api/offer-letters/${id}/send`).send({})).status).toBe(404);
    } finally {
      actingOrg = org;
    }
    expect(await stored(id)).toMatchObject({ status: "draft", letterContent: TEXT });
  });
});
