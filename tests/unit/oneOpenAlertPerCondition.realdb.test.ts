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

  // The rule sees a note only on its first late day, so from the second day its
  // check is quiet while the notes are later than ever.
  describe("notes that became late together", () => {
    const TYPE = "mass_delinquency";
    const HIGH_CREDITS = "5000";
    /** `n` open notes, one day late today. */
    const lateNotes = async (n: number): Promise<number[]> => {
      const rows = await db
        .insert(schema.notes)
        .values(
          Array.from({ length: n }, () => ({
            organizationId: orgId,
            borrowerId,
            originalPrincipal: "1000.00",
            currentBalance: "1000.00",
            interestRate: "6.00",
            termMonths: 120,
            monthlyPayment: "100.00",
            startDate: new Date(Date.now() - 400 * DAY),
            firstPaymentDate: new Date(Date.now() - 370 * DAY),
            nextPaymentDate: new Date(Date.now() - 2 * DAY),
            status: "active",
            daysDelinquent: 1,
            atrExemptionCode: "legacy",
          })) as any,
        )
        .returning();
      return rows.map((r: { id: number }) => r.id).sort((a: number, b: number) => a - b);
    };
    /** Overnight every late note is a day later; the check no longer sees it. */
    const nextDay = async () => {
      await db
        .update(schema.notes)
        .set({ daysDelinquent: drizzle.sql`${schema.notes.daysDelinquent} + 1` })
        .where(drizzle.and(drizzle.eq(schema.notes.organizationId, orgId), drizzle.gt(schema.notes.daysDelinquent, 0)));
      await aDayPasses();
    };
    const paid = (ids: number[]) =>
      db
        .update(schema.notes)
        .set({ daysDelinquent: 0, nextPaymentDate: new Date(Date.now() + 20 * DAY) })
        .where(drizzle.inArray(schema.notes.id, ids));
    const dismiss = () =>
      db
        .update(schema.systemAlerts)
        .set({ status: "dismissed" })
        .where(drizzle.and(drizzle.eq(schema.systemAlerts.organizationId, orgId), drizzle.eq(schema.systemAlerts.alertType, TYPE)));
    let borrowerId = 0;

    beforeEach(async () => {
      await db.delete(schema.notes).where(drizzle.eq(schema.notes.organizationId, orgId));
      await setCredits(orgId, HIGH_CREDITS);
      const [b] = await db
        .insert(schema.leads)
        .values({ organizationId: orgId, firstName: "Late", lastName: "Borrower", status: "closed" })
        .returning();
      borrowerId = b.id;
    });
    afterAll(async () => {
      if (db && orgId) await db.delete(schema.notes).where(drizzle.eq(schema.notes.organizationId, orgId));
    });

    it("stays open for days while they are late, says how many are left, and closes when none is", async () => {
      const ids = await lateNotes(6);
      await service.checkAlerts(orgId);
      const [raised] = await open(TYPE);
      expect([raised.severity, raised.status]).toEqual(["critical", "new"]);
      expect(raised.message).toContain("6 notes became delinquent today");

      for (let d = 0; d < 3; d++) {
        await nextDay();
        await service.checkAlerts(orgId);
        expect((await open(TYPE)).map((r) => r.id)).toEqual([raised.id]);
      }
      expect((await open(TYPE))[0].message).toContain("6 notes from this alert are still late");

      await paid(ids.slice(0, 5));
      await service.checkAlerts(orgId);
      const [left] = await open(TYPE);
      expect([left.id, left.message]).toEqual([raised.id, expect.stringContaining("1 note from this alert is still late")]);
      expect(left.metadata).toMatchObject({ noteIds: [ids[5]], count: 1 });

      await paid(ids.slice(5));
      await service.checkAlerts(orgId);
      expect((await alerts(TYPE)).map((r) => [r.id, r.status])).toEqual([[raised.id, "resolved"]]);
      expect(routeAlert.mock.calls).toEqual([[raised.id]]);
    });

    it("a second batch is news and carries the notes of the first that are still late", async () => {
      const first = await lateNotes(5);
      await service.checkAlerts(orgId);
      await nextDay();
      await paid(first.slice(0, 2));
      const second = await lateNotes(5);
      await service.checkAlerts(orgId);
      const live = await open(TYPE);
      expect(live).toHaveLength(1);
      expect(live[0].metadata).toMatchObject({ noteIds: [...first.slice(2), ...second], count: 8 });
      expect(live[0].message).toContain("5 notes became delinquent today, and 3 from earlier are still late");
      expect(routeAlert).toHaveBeenCalledTimes(2);
      // The same day again is not a third.
      await service.checkAlerts(orgId);
      expect((await open(TYPE)).map((r) => r.id)).toEqual([live[0].id]);
      expect(routeAlert).toHaveBeenCalledTimes(2);
    });

    it("a dismissal lasts while those notes are late, and does not silence a new batch", async () => {
      await lateNotes(5);
      await service.checkAlerts(orgId);
      await dismiss();
      await service.checkAlerts(orgId);
      await nextDay();
      await service.checkAlerts(orgId);
      expect((await alerts(TYPE)).map((r) => r.status)).toEqual(["dismissed"]);
      const second = await lateNotes(5);
      await service.checkAlerts(orgId);
      const live = (await alerts(TYPE)).filter((r) => r.status === "new");
      expect(live.map((r) => r.metadata)).toEqual([expect.objectContaining({ noteIds: second })]);
      expect(routeAlert).toHaveBeenCalledTimes(2);
    });

    it("folds the daily rule's copies into one that names every note still late", async () => {
      const a = await lateNotes(5);
      const b = await lateNotes(5);
      await nextDay();
      await seedOld(TYPE, 2, { severity: "critical", metadata: { noteIds: a, count: 5 } });
      await seedOld(TYPE, 1, { severity: "critical", metadata: { noteIds: b, count: 5 } });
      await paid(b.slice(0, 1));
      await service.checkAlerts(orgId);
      const live = await open(TYPE);
      expect(live).toHaveLength(1);
      expect(live[0].metadata).toMatchObject({ noteIds: [...a, ...b.slice(1)], count: 9 });
      expect(routeAlert).not.toHaveBeenCalled();
    });

    it("two passes at once raise one alert", async () => {
      await lateNotes(5);
      await Promise.all([service.checkAlerts(orgId), service.checkAlerts(orgId), service.checkAlerts(orgId)]);
      expect(await alerts(TYPE)).toHaveLength(1);
      expect(routeAlert).toHaveBeenCalledTimes(1);
    });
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
