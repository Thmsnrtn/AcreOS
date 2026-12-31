/**
 * A new sequence and its steps are saved together or not at all (2026-12-31).
 * It was one request and then one more per step: a failure part-way left a
 * short sequence that was already on, and trying again made a second one.
 * The real route on a real database. SYNTHETIC data, own organization.
 */
import express from "express";
import request from "supertest";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("sequenceCreatedWhole.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 }, role: "owner" }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: "scw-user" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => { req.organization = h.org; req.organizationId = h.org.id; next(); },
}));

const tag = `scw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");

const step = (content: unknown, over: object = {}) => ({ delayDays: 2, channel: "email", subject: "Hello", content, conditionType: "always", conditionDays: null, ...over });
const create = (name: string, steps: unknown, key?: string) => {
  const r = request(app).post("/api/sequences");
  return (key ? r.set("Idempotency-Key", key) : r).send({ name, isActive: true, enrollmentTrigger: "manual", steps });
};
const named = (name: string) => db.select().from(s.campaignSequences).where(eq(s.campaignSequences.name, name));
const stepsOf = (id: number) => db.select().from(s.sequenceSteps).where(eq(s.sequenceSteps.sequenceId, id)).orderBy(asc(s.sequenceSteps.stepNumber));

describe.runIf(realDbAvailable)("creating a sequence", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: "scw-user" } as never).returning();
    h.org = { id: org.id };
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: "scw-user", role: "owner", isActive: true } as never);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    app.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: "INTERNAL" }); });
  });
  afterAll(async () => {
    for (const seq of await db.select({ id: s.campaignSequences.id }).from(s.campaignSequences).where(eq(s.campaignSequences.organizationId, h.org.id))) {
      await db.delete(s.sequenceSteps).where(eq(s.sequenceSteps.sequenceId, seq.id));
    }
    await deleteOrgRows(db, [h.org.id]);
    await db.delete(s.organizations).where(eq(s.organizations.id, h.org.id)).catch(() => undefined);
  });

  it("saves every step, numbered in order, under the caller's organization", async () => {
    const res = await create(`${tag} whole`, [step("one"), step("two", { channel: "sms", subject: null, conditionType: "no_response", conditionDays: 5 }), step("three", { id: 987_654 })]);
    expect(res.status, res.text).toBe(201);
    const [seq] = await named(`${tag} whole`);
    expect(seq).toMatchObject({ id: res.body.id, organizationId: h.org.id });
    expect((await stepsOf(seq.id)).map((x) => [x.stepNumber, x.content, x.channel, x.conditionDays]))
      .toEqual([[1, "one", "email", null], [2, "two", "sms", 5], [3, "three", "email", null]]);
  });

  it("a step the database refuses leaves no sequence behind", async () => {
    // Past the largest whole number the column holds: valid JSON, refused on insert.
    const res = await create(`${tag} half`, [step("one"), step("two", { delayDays: 2_147_483_648 })]);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await named(`${tag} half`)).toEqual([]);
    const { createSequenceWithSteps } = await import("../../server/storage/sequenceEdits");
    await expect(createSequenceWithSteps({ organizationId: h.org.id, name: `${tag} half` }, [step("one"), step(null)] as never)).rejects.toThrow();
    expect(await named(`${tag} half`)).toEqual([]);
  });

  it.each([["no steps", []], ["a step with no words", [step("one"), step(undefined)]], ["steps that are not a list", null]])("%s is refused before anything is saved", async (why, steps) => {
    expect((await create(`${tag} ${why}`, steps)).status).toBe(400);
    expect(await named(`${tag} ${why}`)).toEqual([]);
  });

  it("a double tap, and a retry after a lost answer, make one sequence", async () => {
    const name = `${tag} twice`;
    const both = await Promise.all([create(name, [step("one")], `${tag}-k`), create(name, [step("one")], `${tag}-k`)]);
    expect(both.map((r) => r.status)).toContain(201);
    const again = await create(name, [step("one")], `${tag}-k`);
    const rows = await named(name);
    expect(rows).toHaveLength(1);
    expect(again.body.id).toBe(rows[0].id);
    expect(await stepsOf(rows[0].id)).toHaveLength(1);
  });
});
