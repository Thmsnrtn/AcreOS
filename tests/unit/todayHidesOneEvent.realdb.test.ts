/**
 * Done and Dismiss on Today hide the event in front of the person, and no later
 * one. The saved id used to name only the record, so a bought note whose
 * February payment was handled never came back when July was missed.
 *
 * Also here: alerts leave deleted deals and properties out, an offer row claims
 * no expiry the deal doesn't hold, a landlord's rent figures, and the
 * first-deal card's end. Real router, real database.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

// Sign-in is not under test: each request says who and which account.
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (original) => ({
  ...(await original<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

useRealDb("todayHidesOneEvent.realdb.test.ts");

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const iso = (d: Date) => d.toISOString().slice(0, 10);

describe.runIf(realDbAvailable)("Today hides one event, not the record", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
  let db: typeof import("../../server/db")["db"];
  let S: typeof import("@shared/schema");
  let app: express.Express;
  const orgIds: number[] = [];
  let current: { id: number; timezone: string | null; persona: string } = { id: 0, timezone: "UTC", persona: "note_investor" };

  const makeOrg = async (persona = "note_investor") => {
    const tag = `today-event-${randomUUID().slice(0, 8)}`;
    const [org] = await db.insert(S.organizations).values({ name: tag, slug: tag, ownerId: tag, timezone: "UTC" } as typeof S.organizations.$inferInsert).returning();
    orgIds.push(org.id);
    current = { ...org, persona };
    return org.id;
  };
  const makeProperty = async (orgId: number, over: Record<string, unknown> = {}) =>
    (await db.insert(S.properties).values({ organizationId: orgId, apn: randomUUID().slice(0, 8), county: "Test", state: "TX", sizeAcres: "1", address: "1 Oak Rd", ...over } as typeof S.properties.$inferInsert).returning())[0].id;
  type Item = { id: string; title: string; description: string };
  const today = async () => (await request(app).get("/api/today").expect(200)).body as { queue: Item[]; cash: Record<string, any> };
  const queue = async (prefix: string) => (await today()).queue.filter((i) => i.id.startsWith(prefix));
  const press = (id: string, action = "done") => request(app).patch(`/api/today/queue/${encodeURIComponent(id)}`).send({ action }).expect(200);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    const { default: router } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    app.use((req: express.Request, _res, next) => {
      Object.assign(req, { organization: current, organizationId: current.id, user: { id: `u-${current.id}`, persona: current.persona } });
      next();
    });
    app.use("/api/today", router);
  });
  afterAll(async () => {
    if (orgIds.length) await deleteOrgRows(db, orgIds);
  });

  it("a bought note: February done, July missed is a new row", async () => {
    const org = await makeOrg();
    const [note] = await db.insert(S.acquiredNotes).values({
      organizationId: org, noteNumber: "N-12", payerName: "Ann", paymentDueDay: 1, nextPaymentDate: iso(ago(60)), firstPaymentDate: "2025-01-01",
      acquisitionDate: "2025-01-01", acquisitionPriceCents: 1, originalPrincipalCents: 1_000_000, currentBalanceCents: 900_000, interestRateBps: 900,
      termMonths: 60, paymentAmountCents: 20_000, originationDate: "2025-01-01", maturityDate: "2031-01-01",
    } as typeof S.acquiredNotes.$inferInsert).returning();
    const [first] = await queue("acquired-note-delinquent-");
    await press(first.id);
    expect(await queue("acquired-note-delinquent-")).toEqual([]);
    await db.update(S.acquiredNotes).set({ nextPaymentDate: iso(ago(20)) }).where(and(eq(S.acquiredNotes.id, note.id), eq(S.acquiredNotes.organizationId, org)));
    const [later] = await queue("acquired-note-delinquent-");
    expect(later.title).toContain("20 days past due");
  });

  it("a lead gone quiet: done stays done until they are contacted and go quiet again", async () => {
    const org = await makeOrg();
    const [lead] = await db.insert(S.leads).values({ organizationId: org, firstName: "Jo", lastName: "Park", type: "seller", status: "new", lastContactedAt: ago(90) }).returning();
    for (const prefix of ["stale-lead-", "ai-follow-up-", "suggest-stale-"]) {
      const [row] = await queue(prefix);
      expect(row.id, prefix).toContain(`${prefix}${lead.id}.`);
      await press(row.id, "dismiss");
      expect(await queue(prefix), prefix).toEqual([]);
    }
    await db.update(S.leads).set({ lastContactedAt: ago(40) }).where(and(eq(S.leads.id, lead.id), eq(S.leads.organizationId, org)));
    for (const prefix of ["stale-lead-", "ai-follow-up-", "suggest-stale-"]) expect(await queue(prefix), prefix).toHaveLength(1);
  });

  it("nobody who asked not to be contacted is suggested for a follow-up", async () => {
    const org = await makeOrg();
    await db.insert(S.leads).values({ organizationId: org, firstName: "No", lastName: "Thanks", type: "seller", status: "new", lastContactedAt: ago(90), doNotContact: true });
    expect(await queue("suggest-stale-")).toEqual([]);
  });

  it("a task given a new date, and a deal that moved on, come back", async () => {
    const org = await makeOrg();
    const [task] = await db.insert(S.tasks).values({ organizationId: org, title: "Call the county", dueDate: ago(3), status: "pending", priority: "high", createdBy: "u" } as typeof S.tasks.$inferInsert).returning();
    const propertyId = await makeProperty(org);
    const [deal] = await db.insert(S.deals).values({ organizationId: org, propertyId, type: "acquisition", status: "offer_sent", offerDate: ago(9) } as typeof S.deals.$inferInsert).returning();
    await press((await queue("task-"))[0].id);
    await press((await queue("ai-review-deal-"))[0].id);
    expect([...(await queue("task-")), ...(await queue("ai-review-deal-"))]).toEqual([]);
    await db.update(S.tasks).set({ dueDate: ago(1) }).where(and(eq(S.tasks.id, task.id), eq(S.tasks.organizationId, org)));
    await db.update(S.deals).set({ status: "negotiating" }).where(and(eq(S.deals.id, deal.id), eq(S.deals.organizationId, org)));
    expect(await queue("task-")).toHaveLength(1);
    expect((await queue("ai-review-deal-"))[0].description).toBe("In negotiation");
  });

  it("a standing prompt rests for a month, then returns", async () => {
    const org = await makeOrg("land_investor");
    await db.insert(S.leads).values({ organizationId: org, firstName: "Old", lastName: "Lead", type: "seller", status: "new", updatedAt: ago(200), lastContactedAt: ago(200) });
    const [alert] = (await today()).queue.filter((i) => i.title === "1 Lead With No Activity");
    const [prompt] = await queue("priority-follow-up");
    await press(alert.id);
    await press(prompt.id);
    const shown = async () => (await today()).queue.filter((i) => i.id === alert.id || i.id === prompt.id).length;
    expect(await shown()).toBe(0);
    await db.update(S.todayQueueState).set({ updatedAt: ago(29) }).where(eq(S.todayQueueState.organizationId, org));
    expect(await shown()).toBe(0);
    await db.update(S.todayQueueState).set({ updatedAt: ago(31) }).where(eq(S.todayQueueState.organizationId, org));
    expect(await shown()).toBe(2);
  });

  it("another note passing maturity is news; paying off the newest is not", async () => {
    const org = await makeOrg();
    const addNote = async (daysPast: number) =>
      (await db.insert(S.notes).values({
        organizationId: org, propertyId: await makeProperty(org), originalPrincipal: "1000", currentBalance: "900", interestRate: "9", termMonths: 12,
        monthlyPayment: "90", startDate: ago(400), firstPaymentDate: ago(370), maturityDate: ago(daysPast), status: "active", atrDeterminationCompleted: true,
      } as typeof S.notes.$inferInsert).returning())[0].id;
    const alertRow = async () => (await today()).queue.filter((i) => /Past Maturity/.test(i.title));
    await addNote(30);
    const second = await addNote(20);
    await press((await alertRow())[0].id);
    expect(await alertRow()).toEqual([]);
    await db.update(S.notes).set({ status: "paid_off" }).where(and(eq(S.notes.id, second), eq(S.notes.organizationId, org)));
    expect(await alertRow()).toEqual([]);
    await addNote(2);
    expect((await alertRow())[0].title).toBe("2 Notes Past Maturity");

    // Dismissed on the alerts page instead: held, until another note joins.
    const { dismissAlert, getActiveAlerts, runPortfolioHealthJob } = await import("../../server/services/portfolioHealth");
    const open = async () => {
      await runPortfolioHealthJob(org);
      return (await getActiveAlerts(org)).filter((a) => a.type === "note_overdue");
    };
    await dismissAlert(org, (await open())[0].id);
    expect(await open()).toEqual([]);
    await addNote(25);
    expect(await open(), "older than the newest one they saw").toEqual([]);
    await addNote(1);
    expect((await open())[0].title).toBe("4 Notes Past Maturity");
  });

  it("deleted deals and properties raise no alert", async () => {
    const org = await makeOrg();
    const gone = await makeProperty(org, { status: "deleted", updatedAt: ago(200) });
    for (const status of ["deleted", "closing"]) {
      await db.insert(S.deals).values({ organizationId: org, propertyId: gone, type: "acquisition", status, updatedAt: ago(200) } as typeof S.deals.$inferInsert);
    }
    const { getActiveAlerts, runPortfolioHealthJob } = await import("../../server/services/portfolioHealth");
    await runPortfolioHealthJob(org);
    expect(await getActiveAlerts(org)).toEqual([]);
    const live = await makeProperty(org, { status: "owned", updatedAt: ago(200) });
    await db.insert(S.deals).values({ organizationId: org, propertyId: live, type: "acquisition", status: "offer_sent", updatedAt: ago(200) } as typeof S.deals.$inferInsert);
    await runPortfolioHealthJob(org);
    expect((await getActiveAlerts(org)).map((a) => a.title).sort()).toEqual(["1 Deal Stuck in Pipeline", "1 Property Needs AVM Refresh"]);
  });

  it("an offer row says when it went out, and only while it waits for an answer", async () => {
    const org = await makeOrg();
    const propertyId = await makeProperty(org);
    const sent = ago(1);
    for (const status of ["offer_sent", "cancelled", "accepted"]) {
      await db.insert(S.deals).values({ organizationId: org, propertyId, type: "acquisition", status, offerDate: sent, offerAmount: "62000" } as typeof S.deals.$inferInsert);
    }
    const rows = await queue("offer-out-");
    expect(rows).toHaveLength(1);
    expect(rows[0].description).toMatch(/^Offer sent \w+ \d+, \d{4}\. No answer recorded yet\.$/);
    const { cash, queue: all } = await today();
    expect(JSON.stringify(all)).not.toMatch(/expires/i);
    expect(cash).toMatchObject({ openDealsCount: 2, agreedDealsCount: 1, openNotesCount: 0, rent: null, rentUnavailable: false });
  });

  it("a landlord's month: rent in, rent charged and what is late, without the sample lease", async () => {
    const org = await makeOrg("landlord");
    const { rentSnapshot } = await import("../../server/services/rental/rentSnapshot");
    expect(await rentSnapshot(org, iso(new Date()))).toBeNull();
    const month = `${iso(new Date()).slice(0, 7)}-01`;
    const lease = async (apn: string, late: number) => {
      const propertyId = await makeProperty(org, { apn, status: "owned" });
      const [l] = await db.insert(S.rentalLeases).values({ organizationId: org, propertyId, state: "TX", startDate: "2026-01-01", monthlyRentCents: 120_000, status: "active" } as typeof S.rentalLeases.$inferInsert).returning();
      const charge = (chargedForMonth: string, dueDate: string, balanceCents: number) => ({ organizationId: org, leaseId: l.id, chargedForMonth, dueDate, amountCents: 120_000, balanceCents, paidCents: 120_000 - balanceCents });
      await db.insert(S.rentCharges).values([charge(month, "2099-01-01", 120_000), charge("2026-02-01", "2026-02-01", late), charge("2026-03-01", "2026-03-01", late)] as (typeof S.rentCharges.$inferInsert)[]);
      await db.insert(S.rentPayments).values([
        { organizationId: org, leaseId: l.id, amountCents: 50_000, receivedAt: month, payorType: "tenant" },
        { organizationId: org, leaseId: l.id, amountCents: 70_000, receivedAt: "2026-02-03", payorType: "tenant" },
      ] as (typeof S.rentPayments.$inferInsert)[]);
    };
    await lease("REAL-1", 30_000);
    await lease("SAMPLE-BH-1", 10_000);
    const want = { activeLeases: 1, sampleLeases: 1, collectedCents: 50_000, billedCents: 120_000, lateCents: 60_000, lateLeases: 1 };
    expect((await today()).cash).toMatchObject({ rent: want, rentUnavailable: false });

    const rentals = express();
    rentals.use((req: express.Request, _res, next) => {
      Object.assign(req, { organization: current, organizationId: org, user: { id: "u" } });
      next();
    });
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    registerRentalRoutes(rentals);
    const dash = await request(rentals).get("/api/landlord/dashboard");
    expect(dash.body).toMatchObject({ hasData: true, activeLeases: 1, rent: want });
  });

  it("a lease or a tax certificate ends the first-deal card; a sample one doesn't", async () => {
    const { firstDealStepForOrg } = await import("../../server/services/growth/firstDealProgram");
    const org = await makeOrg("landlord");
    const lease = async (apn: string) =>
      db.insert(S.rentalLeases).values({ organizationId: org, propertyId: await makeProperty(org, { apn }), state: "TX", startDate: "2026-01-01", monthlyRentCents: 1, status: "active" } as typeof S.rentalLeases.$inferInsert);
    await lease("SAMPLE-BH-1");
    expect((await firstDealStepForOrg(org))?.step).toBe("import");
    await lease("REAL-1");
    expect(await firstDealStepForOrg(org)).toMatchObject({ step: "done", detail: "1 lease on file. The program is complete." });
    const taxOrg = await makeOrg("tax_delinquent");
    const certificate = (apn: string) =>
      db.insert(S.taxCertificates).values({
        organizationId: taxOrg, state: "FL", county: "X", apn, saleType: "lien", saleDate: "2026-06-01", purchaseAmountCents: 100_00,
        redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active",
      } as typeof S.taxCertificates.$inferInsert);
    await certificate("SAMPLE-TX-1");
    expect((await firstDealStepForOrg(taxOrg))?.step).toBe("import");
    await certificate("REAL-TX-1");
    expect(await firstDealStepForOrg(taxOrg)).toMatchObject({ step: "done", detail: "1 tax certificate on file. The program is complete." });
  });
});
