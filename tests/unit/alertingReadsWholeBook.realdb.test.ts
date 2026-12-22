/**
 * DEFECT-0171 — the org alert rules, the aging-lead list, the agent's
 * delinquency check and its digest read the WHOLE book, not the newest 5000.
 *
 * They read getNotes() / getLeads() / getDeals() / getProperties(), capped at
 * 5000 rows NEWEST first. Past 5000 the oldest rows were never looked at, and
 * for aging and delinquency the oldest rows are the ones that matter: an old
 * note one day delinquent, or a lead nobody has touched since 2020, was
 * invisible to every rule.
 *
 * This seeds 5000 fresh, healthy notes and leads in front of a handful of OLD
 * ones that each rule must find, proves the capped getter really does drop the
 * old ones, and reads every figure back from the whole-book readers. Every
 * expected number is counted by hand from the seed below.
 *
 * The aging ALERT job and the lead-insights panel read the same capped list
 * (DEFECT-0171 slice 14): the job graded only the newest 5000, so the leads
 * the aging list showed never raised an alert, and the panel's totalLeads
 * read 5000. Both are read back here over the same seed.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("alertingReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("alerting and the agent sweep read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let borrowerId = 0;
  const oldDelinquentNoteIds: number[] = [];
  const oldPaidOffNoteIds: number[] = [];
  const oldAgingLeadIds: number[] = [];
  let oldDeadLeadId = 0;
  let oldDeletedLeadId = 0;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Whole book ${suffix}`, slug: `whole-book-${suffix}`, ownerId: `whole-book-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const old = new Date("2020-01-15T12:00:00Z");
    // The OLD rows each rule must find — created long before the fresh 5000.
    const [borrower] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Old", lastName: "Borrower", status: "closed", createdAt: old })
      .returning();
    borrowerId = borrower.id;
    const noteBase = {
      organizationId: orgId,
      borrowerId,
      originalPrincipal: "1000.00",
      currentBalance: "1000.00",
      interestRate: "6.00",
      termMonths: 120,
      monthlyPayment: "100.00",
      startDate: old,
      firstPaymentDate: new Date("2020-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      createdAt: old,
    };
    for (let i = 0; i < 5; i++) {
      const [n] = await db
        .insert(schema.notes)
        .values({
          ...noteBase,
          status: "active",
          nextPaymentDate: new Date("2020-02-15T12:00:00Z"),
          daysDelinquent: 1,
          delinquencyStatus: "seriously_delinquent",
        } as any)
        .returning();
      oldDelinquentNoteIds.push(n.id);
    }
    for (let i = 0; i < 2; i++) {
      const [n] = await db
        .insert(schema.notes)
        .values({ ...noteBase, status: "paid_off", currentBalance: "0.00", updatedAt: new Date() } as any)
        .returning();
      oldPaidOffNoteIds.push(n.id);
    }
    for (let i = 0; i < 3; i++) {
      const [l] = await db
        .insert(schema.leads)
        .values({
          organizationId: orgId,
          firstName: `Aging${i}`,
          lastName: "Lead",
          status: "new",
          nurturingStage: "cold",
          createdAt: old,
          // The insights panel's scored and follow-up-due leads (none of the
          // fresh 5000 has either): mean of 10, 20, 60 is 30.
          score: [10, 20, 60][i],
          nextFollowUpAt: old,
        })
        .returning();
      oldAgingLeadIds.push(l.id);
    }
    [{ id: oldDeadLeadId }] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Dead", lastName: "Lead", status: "dead", nurturingStage: "dead", createdAt: old })
      .returning();
    [{ id: oldDeletedLeadId }] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Deleted", lastName: "Lead", status: "new", nurturingStage: "cold", createdAt: old, deletedAt: new Date() })
      .returning();

    // 5000 FRESH, healthy rows in front of them: active notes paying on time
    // (next payment far ahead, nothing delinquent) and warm leads contacted now.
    const t0 = Date.now();
    const at = (g: number) => new Date(t0 + g * 1000);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.notes).values(
        gs.map((g) => ({
          ...noteBase,
          startDate: new Date(t0),
          firstPaymentDate: new Date(t0 + 20 * 24 * 60 * 60 * 1000),
          status: "active",
          nextPaymentDate: new Date(t0 + 20 * 24 * 60 * 60 * 1000),
          daysDelinquent: 0,
          delinquencyStatus: "current",
          createdAt: at(g),
        })) as any,
      );
      await db.insert(schema.leads).values(
        gs.map((g) => ({
          organizationId: orgId,
          firstName: "Fresh",
          lastName: `Lead${g}`,
          status: "new",
          nurturingStage: "warm",
          lastContactedAt: new Date(t0),
          createdAt: at(g),
        })),
      );
    }

    // The digest's deals: one open, one closed, one cancelled.
    const [property] = await db
      .insert(schema.properties)
      .values({ organizationId: orgId, apn: `WB-${suffix}`, county: "Test", state: "TX", sizeAcres: "10" } as any)
      .returning();
    for (const status of ["negotiating", "closed", "cancelled"]) {
      await db.insert(schema.deals).values({ organizationId: orgId, propertyId: property.id, type: "acquisition", status } as any);
    }
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.systemAlerts).where(eq(schema.systemAlerts.organizationId, orgId));
    await db.delete(schema.deals).where(eq(schema.deals.organizationId, orgId));
    await db.delete(schema.properties).where(eq(schema.properties.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the capped getters really do drop the old rows (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const notes = await storage.getNotes(orgId);
    expect(notes).toHaveLength(5000);
    const seen = new Set(notes.map((n: { id: number }) => n.id));
    expect([...oldDelinquentNoteIds, ...oldPaidOffNoteIds].filter((id) => seen.has(id))).toEqual([]);
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    const seenLeads = new Set(leads.map((l: { id: number }) => l.id));
    expect(oldAgingLeadIds.filter((id) => seenLeads.has(id))).toEqual([]);
  }, 60_000);

  it("the note rules see the old notes", async () => {
    const a = await import("../../server/storage/bookAggregates");
    // mass_delinquency: the five old notes one day delinquent.
    expect(await a.noteIdsNewlyDelinquent(orgId)).toEqual(oldDelinquentNoteIds);
    // high_churn_risk: 5000 fresh + 5 old active; the 5 old are at risk, $1,000.00 each.
    expect(await a.noteRiskFigures(orgId)).toEqual({ activeCount: 5005, atRiskCount: 5, atRiskBalance: 5000 });
    // revenue_drop: the two old notes paid off this week, $100.00 a month each.
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    expect(await a.notesInactiveSince(orgId, weekAgo)).toEqual({ count: 2, monthlyPayment: 200 });
    // The agent's delinquency check: only the five old notes are late.
    // (2026-12-20, founder ruling 5: `lateOpenNotes` classifies each open note;
    // it replaced the active-only `activeNotesPastDue`.)
    const pastDue = await a.lateOpenNotes(orgId, new Date());
    expect(pastDue.map((n: { id: number }) => n.id)).toEqual(oldDelinquentNoteIds);
  }, 60_000);

  it("the lead rule and the aging list see the old leads", async () => {
    const a = await import("../../server/storage/bookAggregates");
    // conversion_drop: 5000 fresh + 3 old + 1 dead + the closed borrower = 5005
    // live leads (the soft-deleted one is not); cold or dead: 3 + 1.
    expect(await a.leadStageFigures(orgId)).toEqual({ total: 5005, coldOrDead: 4 });

    const { alertingService } = await import("../../server/services/alerting");
    const aging = await alertingService.getAgingLeads(orgId);
    // The three old open leads, untouched since 2020 — not the dead one, not
    // the deleted one, not the closed borrower, and none of the fresh 5000.
    expect(aging.map((l) => l.id).sort((x, y) => x - y)).toEqual(oldAgingLeadIds);
    expect(aging.every((l) => l.urgency === "info")).toBe(true);
    expect(aging.map((l) => l.id)).not.toContain(oldDeadLeadId);
    expect(aging.map((l) => l.id)).not.toContain(oldDeletedLeadId);
  }, 60_000);

  it("the aging ALERT job raises an alert for every old aging lead, and only once a day", async () => {
    const { and, eq, like } = drizzle;
    const { alertingService } = await import("../../server/services/alerting");
    const first = await alertingService.checkLeadAging(orgId);
    // The same three leads the aging list shows: the job and the list read
    // one grading, so they cannot disagree about who is aging.
    expect(first.agingLeads.map((l) => l.id).sort((x, y) => x - y)).toEqual(oldAgingLeadIds);
    expect(first.alertsCreated).toBe(3);
    const rows = (await db
      .select({ alertType: schema.systemAlerts.alertType, severity: schema.systemAlerts.severity })
      .from(schema.systemAlerts)
      .where(and(eq(schema.systemAlerts.organizationId, orgId), like(schema.systemAlerts.alertType, "lead_aging_%")))) as Array<{
      alertType: string;
      severity: string;
    }>;
    expect(rows.map((r) => r.alertType).sort()).toEqual(oldAgingLeadIds.map((id) => `lead_aging_${id}`).sort());
    expect(rows.every((r) => r.severity === "info")).toBe(true);
    // A second pass the same day finds the open alerts and raises none.
    const second = await alertingService.checkLeadAging(orgId);
    expect(second.alertsCreated).toBe(0);
  }, 120_000);

  it("the lead-insights panel tallies every live lead", async () => {
    const { leadNurturerService } = await import("../../server/services/leadNurturer");
    const insights = await leadNurturerService.getLeadInsights(orgId);
    expect(insights).toEqual({
      // 5000 fresh + 3 aging + the dead one + the closed borrower; not the deleted one.
      totalLeads: 5005,
      // The borrower has no stage set, so the column default `new` holds.
      byStage: { hot: 0, warm: 5000, cold: 3, dead: 1, new: 1 },
      // Only the three aging leads carry a score: (10 + 20 + 60) / 3.
      averageScore: 30,
      // Only the three aging leads have a follow-up due (2020).
      leadsNeedingAttention: 3,
      recentActivity: [],
    });
  }, 60_000);

  it("the digest counts the whole book, and a closed or cancelled deal is not active", async () => {
    const a = await import("../../server/storage/bookAggregates");
    expect(await a.digestCounts(orgId)).toEqual({
      totalLeads: 5005,
      // status new: 5000 fresh + 3 old (the dead, closed and deleted leads are not).
      activeLeads: 5003,
      totalProperties: 1,
      activeDeals: 1,
    });
  }, 60_000);
});
