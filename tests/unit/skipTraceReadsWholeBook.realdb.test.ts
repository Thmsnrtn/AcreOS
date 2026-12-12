/**
 * DEFECT-0171 — skip tracing selects and counts over the WHOLE book, not the
 * newest 5000 leads.
 *
 * POST /api/skip-tracing/batch picked its next batch, and GET
 * /api/skip-tracing/stats counted, from storage.getLeads — capped at the
 * newest 5000 rows. Once the newest 5000 were traced the batch answered
 * "Every lead already has a finished skip trace — nothing to run" over a book
 * still holding untraced leads, and the stats reported 5000 leads.
 *
 * This seeds 5000 fresh, already-traced leads in front of a handful of OLD
 * ones in every trace state, proves getLeads drops the old ones, and reads the
 * batch selection and the stats route back over the real tables. Every
 * expected number is counted by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/middleware/rateLimit", () => ({
  createRateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

useRealDb("skipTraceReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("skip tracing reads the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  const id: Record<string, number> = {};
  const t0 = Date.now();

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const org = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Skip book ${tag} ${suffix}`, slug: `skip-book-${tag}-${suffix}`, ownerId: `skip-book-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    orgId = await org("a");
    otherOrgId = await org("b");

    // OLD leads, one per trace state, each a day apart (newest last).
    const names = ["untraced1", "untraced2", "failed", "pending", "completed", "noResults", "deleted"];
    for (const [i, name] of names.entries()) {
      const [l] = await db
        .insert(schema.leads)
        .values({
          organizationId: orgId,
          firstName: "Old",
          lastName: name,
          type: "seller",
          status: "new",
          createdAt: new Date(Date.UTC(2020, 0, 1 + i)),
          ...(name === "deleted" ? { deletedAt: new Date() } : {}),
        })
        .returning();
      id[name] = l.id;
    }
    const trace = (organizationId: number, leadId: number, status: string) => ({ organizationId, leadId, status });
    await db.insert(schema.skipTraces).values([
      trace(orgId, id.failed, "failed"), // retryable: still untraced
      trace(orgId, id.pending, "pending"), // unfinished: still untraced
      trace(orgId, id.completed, "completed"), // traced + found
      trace(orgId, id.noResults, "no_results"), // traced, not found
      // ANOTHER org's finished trace naming this org's lead: not this org's trace.
      trace(otherOrgId, id.untraced1, "completed"),
    ]);

    // 5000 FRESH leads, newer than all of the above, every one already
    // traced (completed).
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      const rows = await db
        .insert(schema.leads)
        .values(gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", createdAt: at(g) })))
        .returning({ id: schema.leads.id });
      await db.insert(schema.skipTraces).values(rows.map((r: { id: number }) => trace(orgId, r.id, "completed")));
    }
  }, 240_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq, inArray } = drizzle;
    await db.delete(schema.skipTraces).where(inArray(schema.skipTraces.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  }, 120_000);

  it("the capped getter really does drop the old leads (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { firstName: string }) => l.firstName === "Fresh")).toBe(true);
  }, 60_000);

  it("the batch selects the untraced old leads, newest first, capped, and counts them all", async () => {
    const { untracedLeadsForSkipTrace } = await import("../../server/storage/skipTraceBook");
    // Untraced: untraced1, untraced2, failed, pending. Not the soft-deleted
    // one; not the two finished ones; not the 5000 fresh ones.
    const all = await untracedLeadsForSkipTrace(orgId, 100);
    expect(all.batch.map((l) => l.id)).toEqual([id.pending, id.failed, id.untraced2, id.untraced1]);
    expect(all.untracedTotal).toBe(4);

    const two = await untracedLeadsForSkipTrace(orgId, 2);
    expect(two.batch.map((l) => l.id)).toEqual([id.pending, id.failed]);
    expect(two.untracedTotal).toBe(4);
  }, 60_000);

  it("GET /api/skip-tracing/stats counts every lead", async () => {
    const { default: router } = await import("../../server/routes-skip-tracing");
    const app = express();
    app.use((req: any, _res, next) => {
      req.user = { id: "skip-book-user" };
      req.organization = { id: orgId, name: "Skip book" };
      req.organizationId = orgId;
      next();
    });
    app.use("/api/skip-tracing", router);
    const res = await request(app).get("/api/skip-tracing/stats");
    expect(res.status).toBe(200);
    // 5000 fresh + 6 old not deleted. Traced: 5000 fresh + completed +
    // no_results. Found: 5000 fresh + completed.
    expect(res.body).toMatchObject({
      totalLeads: 5006,
      tracedCount: 5002,
      untracedCount: 4,
      foundCount: 5001,
      foundRate: Math.round((5001 / 5002) * 100),
    });
  }, 60_000);

  it("another org's leads and traces are not counted", async () => {
    const { skipTraceLeadCounts, untracedLeadsForSkipTrace } = await import("../../server/storage/skipTraceBook");
    expect(await skipTraceLeadCounts(otherOrgId)).toEqual({ totalLeads: 0, tracedCount: 0, foundCount: 0 });
    expect(await untracedLeadsForSkipTrace(otherOrgId, 100)).toEqual({ batch: [], untracedTotal: 0 });
  }, 60_000);
});
