/**
 * DEFECT-0293 — a portfolio-health alert follows its condition.
 *
 * The job dedupes on the org's open alerts. A DISMISSED alert was not open, so
 * the next run (every Today load, every /api/alerts/active read) inserted it
 * again: dismissing never stuck. Nothing resolved an alert when its condition
 * cleared, and an open alert kept the count it was created with.
 *
 * Seeded on a real database. Each step runs the real job, and dismissal goes
 * through the real DELETE /api/portfolio-health/alerts/:id route. The rows are
 * read back from system_alerts.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("portfolioHealthAlertsTrackTheirCondition");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const OLD = new Date(Date.now() - 200 * 86_400_000);

describeReal("portfolio-health alerts track their condition (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let health: typeof import("../../server/services/portfolioHealth");
  let orgId = 0;
  let otherOrgId = 0;
  const staleLeadIds: number[] = [];
  let foreignAlertId = 0;
  let otherOrgAlertId = 0;

  const rows = async (org = orgId) =>
    db
      .select({ id: schema.systemAlerts.id, type: schema.systemAlerts.type, status: schema.systemAlerts.status, title: schema.systemAlerts.title, metadata: schema.systemAlerts.metadata })
      .from(schema.systemAlerts)
      .where(drizzle.eq(schema.systemAlerts.organizationId, org))
      .orderBy(schema.systemAlerts.id);
  const staleLeadRows = async () => (await rows()).filter((r: { type: string }) => r.type === "stale_leads");

  const app = () => {
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "PH", settings: {} };
      req.organizationId = orgId;
      next();
    });
    return a;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    health = await import("../../server/services/portfolioHealth");
    const org = async (tag: string) =>
      (await db.insert(schema.organizations).values({ name: `PH ${tag} ${suffix}`, slug: `ph-${tag}-${suffix}`, ownerId: `ph-${tag}-${suffix}` }).returning())[0].id as number;
    orgId = await org("a");
    otherOrgId = await org("b");
    for (let i = 0; i < 3; i++) {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Stale", lastName: `L${i}`, type: "seller", status: "new", updatedAt: OLD })
        .returning();
      staleLeadIds.push(l.id);
    }
    // An alert of a type this job does not own, and another org's stale-lead
    // alert: neither may be touched.
    foreignAlertId = (
      await db.insert(schema.systemAlerts).values({ organizationId: orgId, type: "delinquency_spike", title: "x", message: "x", status: "new" }).returning()
    )[0].id;
    otherOrgAlertId = (
      await db.insert(schema.systemAlerts).values({ organizationId: otherOrgId, type: "stale_leads", title: "other", message: "other", status: "new" }).returning()
    )[0].id;
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { inArray } = drizzle;
    await db.delete(schema.systemAlerts).where(inArray(schema.systemAlerts.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  }, 120_000);

  it("raises one alert for a present condition, however many reads race for it", async () => {
    await Promise.all(Array.from({ length: 8 }, () => health.runPortfolioHealthJob(orgId)));
    const stale = await staleLeadRows();
    expect(stale).toHaveLength(1);
    expect(stale[0].status).toBe("new");
    expect(stale[0].title).toBe("3 Leads With No Activity");
  }, 60_000);

  it("an open alert carries the current count, not the count it was raised with", async () => {
    const [l] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Stale", lastName: "L3", type: "seller", status: "new", updatedAt: OLD })
      .returning();
    staleLeadIds.push(l.id);
    await health.runPortfolioHealthJob(orgId);
    const stale = await staleLeadRows();
    expect(stale).toHaveLength(1);
    expect(stale[0].title).toBe("4 Leads With No Activity");
    // DEFECT-0243: the count is the fact; the ids are a bounded sample, lowest
    // first (all four fit under the cap here).
    expect(stale[0].metadata.count).toBe(4);
    expect(stale[0].metadata.sampleIds).toEqual([...staleLeadIds].sort((a, b) => a - b));
  }, 60_000);

  it("a dismissal holds while the condition persists", async () => {
    const [alert] = await staleLeadRows();
    const { default: router } = await import("../../server/routes-portfolio-health");
    const a = app();
    a.use("/api/portfolio-health", router);
    const res = await request(a).delete(`/api/portfolio-health/alerts/${alert.id}`);
    expect(res.status).toBe(200);

    for (let i = 0; i < 3; i++) await health.runPortfolioHealthJob(orgId);

    const stale = await staleLeadRows();
    expect(stale.map((r: { id: number; status: string }) => [r.id, r.status])).toEqual([[alert.id, "dismissed"]]);
    expect((await health.getActiveAlerts(orgId)).some((r: { type: string }) => r.type === "stale_leads")).toBe(false);
  }, 60_000);

  it("when the condition clears, the dismissed alert is resolved; a recurrence raises a fresh one", async () => {
    const { inArray } = drizzle;
    await db.update(schema.leads).set({ updatedAt: new Date() }).where(inArray(schema.leads.id, staleLeadIds));
    await health.runPortfolioHealthJob(orgId);
    const cleared = await staleLeadRows();
    expect(cleared).toHaveLength(1);
    expect(cleared[0].status).toBe("resolved");

    await db.update(schema.leads).set({ updatedAt: OLD }).where(inArray(schema.leads.id, staleLeadIds.slice(0, 2)));
    await health.runPortfolioHealthJob(orgId);
    const again = await staleLeadRows();
    expect(again.map((r: { status: string }) => r.status)).toEqual(["resolved", "new"]);
    expect(again[1].title).toBe("2 Leads With No Activity");
  }, 60_000);

  it("an open alert resolves when its condition clears", async () => {
    const { inArray } = drizzle;
    await db.update(schema.leads).set({ updatedAt: new Date() }).where(inArray(schema.leads.id, staleLeadIds));
    await health.runPortfolioHealthJob(orgId);
    expect((await staleLeadRows()).map((r: { status: string }) => r.status)).toEqual(["resolved", "resolved"]);
  }, 60_000);

  it("touches no alert of another type, and no other org's alert", async () => {
    const mine = await rows();
    expect(mine.find((r: { id: number }) => r.id === foreignAlertId)?.status).toBe("new");
    const theirs = await rows(otherOrgId);
    expect(theirs.map((r: { id: number; status: string; title: string }) => [r.id, r.status, r.title])).toEqual([[otherOrgAlertId, "new", "other"]]);
  }, 60_000);
});
