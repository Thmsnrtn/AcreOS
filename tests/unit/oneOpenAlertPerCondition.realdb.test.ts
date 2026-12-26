/**
 * One lasting condition is one open alert.
 *
 * The daily alert job looked for a row created TODAY, so a condition that
 * lasted a month left a new open row every day, routed each one to the founder
 * as if it were news, and never closed any of them. This runs the job across
 * several days against a real Postgres (the bug is in the WHERE clause) and
 * reads the rows back.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("oneOpenAlertPerCondition");

const routeAlert = vi.hoisted(() => vi.fn(async (_id: number) => {}));
vi.mock("../../server/services/alertPolicy", () => ({ alertPolicyService: { routeAlert } }));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

describeReal("one open alert per lasting condition (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let service: typeof import("../../server/services/alerting").alertingService;
  let orgId = 0;
  let otherOrgId = 0;

  const alerts = async (type: string, org = orgId) =>
    (await db
      .select()
      .from(schema.systemAlerts)
      .where(drizzle.and(drizzle.eq(schema.systemAlerts.organizationId, org), drizzle.eq(schema.systemAlerts.alertType, type)))
      .orderBy(schema.systemAlerts.id)) as Array<typeof schema.systemAlerts.$inferSelect>;
  const open = async (type: string, org = orgId) => (await alerts(type, org)).filter((r) => r.status !== "resolved");
  const setCredits = (org: number, cents: string) =>
    db.update(schema.organizations).set({ creditBalance: cents }).where(drizzle.eq(schema.organizations.id, org));
  /** A row as the old daily rule left it: open, raised `daysAgo` days ago. */
  const seedOld = (type: string, daysAgo: number, over: Record<string, unknown> = {}) =>
    db.insert(schema.systemAlerts).values({
      type,
      alertType: type,
      severity: "warning",
      organizationId: orgId,
      title: "old",
      message: "old",
      status: "new",
      createdAt: new Date(Date.now() - daysAgo * DAY),
      ...over,
    });
  /** Every row so far was raised a day earlier: the next pass is tomorrow's. */
  const aDayPasses = () =>
    db
      .update(schema.systemAlerts)
      .set({ createdAt: drizzle.sql`${schema.systemAlerts.createdAt} - interval '1 day'` })
      .where(drizzle.inArray(schema.systemAlerts.organizationId, [orgId, otherOrgId]));

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ alertingService: service } = await import("../../server/services/alerting"));
    const rows = await db
      .insert(schema.organizations)
      .values(["a", "b"].map((k) => ({ name: `Alerts ${k} ${suffix}`, slug: `alerts-${k}-${suffix}`, ownerId: `alerts-${k}-${suffix}` })))
      .returning();
    [orgId, otherOrgId] = rows.map((r: { id: number }) => r.id);
  }, 60_000);

  beforeEach(async () => {
    routeAlert.mockClear();
    const { inArray } = drizzle;
    await db.delete(schema.systemAlerts).where(inArray(schema.systemAlerts.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, [orgId, otherOrgId]));
    await setCredits(orgId, "0");
    await setCredits(otherOrgId, "0");
  });

  afterAll(async () => {
    if (!db || !orgId) return;
    const { inArray } = drizzle;
    await db.delete(schema.systemAlerts).where(inArray(schema.systemAlerts.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  });

  it("a condition that lasts four days is one alert, routed once, with today's words", async () => {
    for (const cents of ["90", "60", "30", "10"]) {
      await setCredits(orgId, cents);
      await service.checkAlerts(orgId);
      await aDayPasses();
    }
    const rows = await alerts("low_credits");
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("new");
    expect(rows[0].message).toContain("0.10 remaining");
    expect(rows[0].metadata).toMatchObject({ balance: 10 });
    expect(routeAlert).toHaveBeenCalledTimes(1);
  });

  it("closes when the condition clears, and is news again if it comes back", async () => {
    await service.checkAlerts(orgId);
    await setCredits(orgId, "5000");
    await service.checkAlerts(orgId);
    const [closed] = await alerts("low_credits");
    expect(closed.status).toBe("resolved");
    expect(closed.resolvedAt).toBeInstanceOf(Date);

    await setCredits(orgId, "0");
    await service.checkAlerts(orgId);
    expect((await alerts("low_credits")).map((r) => r.status)).toEqual(["resolved", "new"]);
    expect(routeAlert).toHaveBeenCalledTimes(2);
  });

  it("folds the copies the daily rule left into the newest, routing nothing", async () => {
    for (const daysAgo of [5, 4, 3, 2, 1]) await seedOld("low_credits", daysAgo);
    const newest = (await alerts("low_credits")).at(-1)!;
    await service.checkAlerts(orgId);
    expect((await open("low_credits")).map((r) => r.id)).toEqual([newest.id]);
    expect((await alerts("low_credits")).filter((r) => r.status === "resolved" && r.resolvedAt === null)).toEqual([]);
    expect(routeAlert).not.toHaveBeenCalled();
  });

  it("a dismissed alert stays dismissed while the condition lasts", async () => {
    await service.checkAlerts(orgId);
    await db.update(schema.systemAlerts).set({ status: "dismissed" }).where(drizzle.eq(schema.systemAlerts.organizationId, orgId));
    await aDayPasses();
    await service.checkAlerts(orgId);
    expect((await alerts("low_credits")).map((r) => r.status)).toEqual(["dismissed"]);
    expect(routeAlert).toHaveBeenCalledTimes(1);
  });

  it("another org's alert is never read, updated or closed", async () => {
    await service.checkAlerts(otherOrgId);
    await service.checkAlerts(orgId);
    await setCredits(orgId, "5000");
    await service.checkAlerts(orgId);
    expect(await open("low_credits")).toEqual([]);
    expect(await open("low_credits", otherOrgId)).toHaveLength(1);
  });

  it("two passes at once raise one alert", async () => {
    await Promise.all([service.checkAlerts(orgId), service.checkAlerts(orgId), service.checkAlerts(orgId)]);
    expect(await alerts("low_credits")).toHaveLength(1);
    expect(routeAlert).toHaveBeenCalledTimes(1);
  });

  describe("aging leads", () => {
    const addLead = async (firstName: string, over: Record<string, unknown> = {}) => {
      const [row] = await db
        .insert(schema.leads)
        .values({
          organizationId: orgId,
          firstName,
          lastName: "Seller",
          status: "new",
          nurturingStage: "cold",
          lastContactedAt: new Date(Date.now() - 20 * DAY),
          createdAt: new Date(Date.now() - 30 * DAY),
          ...over,
        })
        .returning();
      return row.id as number;
    };
    const setLead = (id: number, patch: Record<string, unknown>) =>
      db.update(schema.leads).set(patch).where(drizzle.eq(schema.leads.id, id));

    it("one alert per lead however many days it waits, counted only when raised", async () => {
      const id = await addLead("Waiting");
      expect((await service.checkLeadAging(orgId)).alertsCreated).toBe(1);
      await aDayPasses();
      await setLead(id, { lastContactedAt: new Date(Date.now() - 21 * DAY) });
      expect((await service.checkLeadAging(orgId)).alertsCreated).toBe(0);
      const rows = await alerts(`lead_aging_${id}`);
      expect(rows).toHaveLength(1);
      expect(rows[0].message).toContain("21 days");
    });

    it("closes a contacted lead's alert and the old copies of one still waiting", async () => {
      const contacted = await addLead("Contacted");
      const waiting = await addLead("Waiting");
      for (const daysAgo of [3, 2, 1]) {
        await seedOld(`lead_aging_${contacted}`, daysAgo, { severity: "info" });
        await seedOld(`lead_aging_${waiting}`, daysAgo, { severity: "info" });
      }
      await setLead(contacted, { lastContactedAt: new Date() });
      expect((await service.checkLeadAging(orgId)).alertsCreated).toBe(0);
      expect(await open(`lead_aging_${contacted}`)).toEqual([]);
      expect(await open(`lead_aging_${waiting}`)).toHaveLength(1);
    });

    it("a lead that turns hot is news again, even after a dismissal", async () => {
      const id = await addLead("Turned");
      await service.checkLeadAging(orgId);
      await db.update(schema.systemAlerts).set({ status: "dismissed" }).where(drizzle.eq(schema.systemAlerts.organizationId, orgId));
      expect((await service.checkLeadAging(orgId)).alertsCreated).toBe(0);
      await setLead(id, { nurturingStage: "hot" });
      expect((await service.checkLeadAging(orgId)).alertsCreated).toBe(1);
      const live = await open(`lead_aging_${id}`);
      expect(live.map((r) => [r.severity, r.status])).toEqual([["critical", "new"]]);
    });
  });
});
