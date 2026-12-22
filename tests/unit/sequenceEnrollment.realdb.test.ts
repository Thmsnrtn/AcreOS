/**
 * Enrolling a lead, on the REAL route and a real database: what is written,
 * who is refused, and which enrollments the Enrollments tab can see.
 *
 * Nothing is sent: the processor is never run here (it reads every org's due
 * rows), and the enrollments are deleted at the end.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sequenceEnrollment.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (
      req: { header: (n: string) => string | undefined; user?: unknown },
      res: { status: (c: number) => { json: (b: unknown) => unknown } },
      next: () => void,
    ) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@enroll.test` };
      next();
    },
  };
});

describe.runIf(realDbAvailable)("POST /api/sequences/:id/enroll", () => {
  const tag = `enr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  const org: Record<"a" | "b", { id: number; owner: string; lead: number; sequence: number }> = {} as never;

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ storage } = await import("../../server/storage"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    for (const k of ["a", "b"] as const) {
      const owner = `${tag}-${k}`;
      const [o] = await db.insert(schema.organizations).values({ name: owner, slug: owner, ownerId: owner, subscriptionTier: "scale" } as never).returning();
      await db.insert(schema.teamMembers).values({ organizationId: o.id, userId: owner, role: "owner", isActive: true } as never);
      const [lead] = await db.insert(schema.leads).values({ organizationId: o.id, firstName: "Dana", lastName: "Reed", email: `${owner}@example.test` } as never).returning();
      const [seq] = await db.insert(schema.campaignSequences).values({ organizationId: o.id, name: `${owner} drip` }).returning();
      org[k] = { id: o.id, owner, lead: lead.id, sequence: seq.id };
    }
  }, 120_000);

  beforeEach(async () => {
    const ids = [org.a.sequence, org.b.sequence];
    await db.delete(schema.sequenceEnrollments).where(orm.inArray(schema.sequenceEnrollments.sequenceId, ids));
    await db.delete(schema.sequenceSteps).where(orm.inArray(schema.sequenceSteps.sequenceId, ids));
    await db.update(schema.campaignSequences).set({ isActive: true }).where(orm.inArray(schema.campaignSequences.id, ids));
    await db.insert(schema.sequenceSteps).values(ids.map((sequenceId) => ({ sequenceId, stepNumber: 1, delayDays: 2, channel: "email", content: "Hi" })));
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const ids = Object.values(org).map((o) => o.id);
    const seqs = Object.values(org).map((o) => o.sequence);
    if (ids.length) {
      await db.delete(schema.sequenceEnrollments).where(orm.inArray(schema.sequenceEnrollments.sequenceId, seqs));
      await db.delete(schema.sequenceSteps).where(orm.inArray(schema.sequenceSteps.sequenceId, seqs));
      await db.delete(schema.campaignSequences).where(orm.inArray(schema.campaignSequences.organizationId, ids));
      await db.delete(schema.leads).where(orm.inArray(schema.leads.organizationId, ids));
      await db.delete(schema.teamMembers).where(orm.inArray(schema.teamMembers.organizationId, ids));
      await db.delete(schema.organizations).where(orm.inArray(schema.organizations.id, ids)).catch(() => undefined);
    }
    await pool.end();
  });

  const enroll = (who: "a" | "b", sequence: number, leadId: number) =>
    request(app).post(`/api/sequences/${sequence}/enroll`).set({ "x-test-user": org[who].owner }).send({ leadId });
  const listed = async (who: "a" | "b") => {
    const r = await request(app).get("/api/enrollments/active").set({ "x-test-user": org[who].owner });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as Array<{ id: number; status: string; pauseReason: string | null }>;
  };
  const rows = () => db.select().from(schema.sequenceEnrollments).where(orm.eq(schema.sequenceEnrollments.sequenceId, org.a.sequence));

  it("enrolls the lead, due after the first step's delay", async () => {
    const r = await enroll("a", org.a.sequence, org.a.lead);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [row] = await rows();
    expect(row).toMatchObject({ leadId: org.a.lead, status: "active", currentStep: 0 });
    const days = (row.nextStepScheduledAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(1.9);
    expect(days).toBeLessThan(2.1);
  });

  it("a paused enrollment stays listed with its reason, resumes, and is not started over", async () => {
    const id = (await enroll("a", org.a.sequence, org.a.lead)).body.id as number;
    await storage.pauseEnrollment(org.a.id, id, "Lead responded");
    expect(await listed("a")).toMatchObject([{ id, status: "paused", pauseReason: "Lead responded" }]);
    expect(await listed("b")).toEqual([]);

    const again = await enroll("a", org.a.sequence, org.a.lead);
    expect(again.status).toBe(400);
    expect(again.body.message).toContain("paused (Lead responded). Resume it");
    expect(await rows()).toHaveLength(1);

    const resumed = await request(app).post(`/api/enrollments/${id}/resume`).set({ "x-test-user": org.a.owner });
    expect(resumed.status).toBe(200);
    expect(await listed("a")).toMatchObject([{ id, status: "active", pauseReason: null }]);
  });

  it("cancelled and completed enrollments are not listed, and the lead can be enrolled again", async () => {
    const id = (await enroll("a", org.a.sequence, org.a.lead)).body.id as number;
    await storage.cancelEnrollment(org.a.id, id);
    expect(await listed("a")).toEqual([]);
    expect((await enroll("a", org.a.sequence, org.a.lead)).status).toBe(201);
  });

  it("refuses a sequence that would send nothing: switched off, or no steps", async () => {
    await db.update(schema.campaignSequences).set({ isActive: false }).where(orm.eq(schema.campaignSequences.id, org.a.sequence));
    const off = await enroll("a", org.a.sequence, org.a.lead);
    expect(off.status).toBe(400);
    expect(off.body.message).toContain("switched off");
    await db.update(schema.campaignSequences).set({ isActive: true }).where(orm.eq(schema.campaignSequences.id, org.a.sequence));
    await db.delete(schema.sequenceSteps).where(orm.eq(schema.sequenceSteps.sequenceId, org.a.sequence));
    const empty = await enroll("a", org.a.sequence, org.a.lead);
    expect(empty.status).toBe(400);
    expect(empty.body.message).toContain("no steps");
    expect(await rows()).toEqual([]);
  });

  it("another organization's lead or sequence is not found", async () => {
    expect((await enroll("a", org.a.sequence, org.b.lead)).status).toBe(404);
    expect((await enroll("b", org.a.sequence, org.b.lead)).status).toBe(404);
    expect(await rows()).toEqual([]);
  });
});
