/**
 * DEFECT-0258 (2), founder ruling (b) — the server half, on the REAL routes
 * and a real database.
 *
 * The engine writes `completed_with_gaps` when a run reaches its end with a
 * step that did not execute. Nothing read it: `/api/workflows/analytics`
 * counted such a run in the total and in neither the success nor the failure
 * bucket, and `/api/workflows` carried no run at all, so the card could not
 * show one. Now:
 *   - analytics gives a gapped run its own bucket (`gappedCount` per
 *     workflow, `gappedRuns` in the summary), and never counts it a success;
 *   - every workflow in `/api/workflows` carries its latest run (`latestRun`,
 *     with the stored error and the count of steps that did not run), read
 *     through the workflow's org, so another org's run never appears.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("workflowGappedRunsServerTruth.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@workflow-gaps.test` };
      next();
    },
  };
});

const GAP_ERROR = "2 steps did not run: a2 (unavailable), a3 (blocked)";
const GAP_LOG = [
  { actionId: "a1", actionType: "create_task", status: "completed" },
  { actionId: "a2", actionType: "send_email", status: "unavailable" },
  { actionId: "a3", actionType: "run_agent_skill", status: "blocked" },
];

describe.runIf(realDbAvailable)("gapped workflow runs are server truth", () => {
  const tag = `wg${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerA = `${tag}-a`;
  const ownerB = `${tag}-b`;
  const as = (user: string) => ({ "x-test-user": user });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgIds: number[] = [];
  let gapped = 0; // workflow whose latest run completed with gaps
  let idle = 0; // workflow that never ran
  let pendingLatest = 0; // workflow whose newest run has not started yet
  let foreign = 0; // org B's workflow

  const mkOrg = async (owner: string) => {
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `${owner}-org`, slug: `${owner}-org`, ownerId: owner, subscriptionTier: "scale", seatCount: 5 } as never)
      .returning();
    orgIds.push(org.id);
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: owner, role: "owner", isActive: true } as never);
    return org.id;
  };
  const mkWorkflow = async (orgId: number, name: string) => {
    const [w] = await db
      .insert(schema.workflows)
      .values({ organizationId: orgId, name: `${tag}-${name}`, trigger: { event: "lead.created" }, actions: [], isActive: false } as never)
      .returning();
    return w.id;
  };
  const mkRun = async (workflowId: number, v: Record<string, unknown>) => {
    await db.insert(schema.workflowRuns).values({ workflowId, triggerData: {}, ...v } as never);
  };

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");

    app = express();
    app.use(express.json());
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);

    const orgA = await mkOrg(ownerA);
    const orgB = await mkOrg(ownerB);
    gapped = await mkWorkflow(orgA, "gapped");
    idle = await mkWorkflow(orgA, "idle");
    pendingLatest = await mkWorkflow(orgA, "pending");
    foreign = await mkWorkflow(orgB, "foreign");

    const t = (m: number) => new Date(Date.UTC(2026, 11, 12, 10, m));
    // Older clean run, then the newer gapped run: the gapped one is latest.
    await mkRun(gapped, { status: "completed", startedAt: t(0), completedAt: t(1), executionLog: [GAP_LOG[0]] });
    await mkRun(gapped, { status: "completed_with_gaps", startedAt: t(5), completedAt: t(6), executionLog: GAP_LOG, error: GAP_ERROR });
    // A failed run, then a run created later that has not started: latest is
    // the newest row even though its start time is null.
    await mkRun(pendingLatest, { status: "failed", startedAt: t(7), completedAt: t(8), error: "Action a1 failed: boom" });
    await mkRun(pendingLatest, { status: "pending", startedAt: null });
    // Org B's run is newer than all of org A's.
    await mkRun(foreign, { status: "completed_with_gaps", startedAt: t(30), completedAt: t(31), executionLog: GAP_LOG, error: GAP_ERROR });
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const orgId of orgIds) {
      const ids = (await db.select({ id: schema.workflows.id }).from(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId))).map((w) => w.id);
      if (ids.length) await db.delete(schema.workflowRuns).where(orm.inArray(schema.workflowRuns.workflowId, ids)).catch(() => undefined);
      await db.delete(schema.workflows).where(orm.eq(schema.workflows.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.teamMembers).where(orm.eq(schema.teamMembers.organizationId, orgId)).catch(() => undefined);
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("GET /api/workflows carries each workflow's latest run, gaps counted and error kept", async () => {
    const r = await request(app).get("/api/workflows").set(as(ownerA));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const byId = new Map<number, any>(r.body.map((w: any) => [w.id, w]));
    expect([...byId.keys()].sort()).toEqual([gapped, idle, pendingLatest].sort());

    const g = byId.get(gapped).latestRun;
    expect(g).toMatchObject({ status: "completed_with_gaps", gapCount: 2, error: GAP_ERROR });
    expect(g.startedAt).toBe("2026-12-12T10:05:00.000Z");

    expect(byId.get(idle).latestRun).toBeNull();

    const p = byId.get(pendingLatest).latestRun;
    expect(p).toMatchObject({ status: "pending", startedAt: null, gapCount: 0 });
  });

  it("another org's run never appears on this org's workflows", async () => {
    const a = await request(app).get("/api/workflows").set(as(ownerA));
    expect(a.body.some((w: any) => w.id === foreign)).toBe(false);
    const b = await request(app).get("/api/workflows").set(as(ownerB));
    expect(b.body.map((w: any) => w.id)).toEqual([foreign]);
    expect(b.body[0].latestRun).toMatchObject({ status: "completed_with_gaps", gapCount: 2 });
    // The reader itself is org-scoped, not just the route's lookup by id: a
    // second caller of it must not be handed another org's runs.
    const { latestRunsByWorkflow } = await import("../../server/storage/workflowLatestRuns");
    const keysA = [...(await latestRunsByWorkflow(orgIds[0])).keys()].sort();
    expect(keysA).toEqual([gapped, pendingLatest].sort());
  });

  it("analytics gives a gapped run its own bucket, and never counts it a success", async () => {
    const r = await request(app).get("/api/workflows/analytics").set(as(ownerA));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // Org A's four runs: completed, completed_with_gaps, failed, pending.
    expect(r.body.summary).toMatchObject({ totalRuns: 4, successfulRuns: 1, gappedRuns: 1, failedRuns: 1, overallSuccessRate: 25 });
    const w = r.body.workflows.find((x: any) => x.id === gapped);
    expect(w).toMatchObject({ runCount: 2, successCount: 1, gappedCount: 1, failureCount: 0, successRate: 50 });

    // A run ended because its workflow was turned off is neither (2026-12-31).
    await mkRun(gapped, { status: "stopped", startedAt: new Date(Date.UTC(2026, 11, 12, 9)) });
    const again = await request(app).get("/api/workflows/analytics").set(as(ownerA));
    expect(again.body.summary).toMatchObject({ totalRuns: 5, successfulRuns: 1, gappedRuns: 1, failedRuns: 1, stoppedRuns: 1 });
    expect(again.body.workflows.find((x: any) => x.id === gapped)).toMatchObject({ stoppedCount: 1, failureCount: 0 });
  });

  it("the builder's Pax skills come from the registry", async () => {
    const r = await request(app).get("/api/workflows/trigger-types").set(as(ownerA));
    expect(r.status).toBe(200);
    const { skillRegistry } = await import("../../server/services/agent-skills");
    expect(r.body.skills.length).toBeGreaterThan(0);
    for (const skill of r.body.skills) expect(skillRegistry.getSkillById(skill.id)?.name, skill.id).toBe(skill.name);
    expect(r.body.skills.find((s: any) => s.id === "scoreLead")).toMatchObject({ records: ["lead"], aliases: ["score_lead"] });
  });
});
