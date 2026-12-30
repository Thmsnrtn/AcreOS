/**
 * Today does not greet a customer who has a book as a new one (2026-12-21).
 *
 * `hasAnyData` asked about leads, properties and deals only. A note investor
 * who had imported 40 notes, a tax-lien buyer with certificates and a landlord
 * with leases got "Ready to find your first deal?" in place of their decision
 * queue, where a note 40 days late was waiting.
 *
 * The real /api/today router, on a real Postgres. A second half: once the queue
 * shows, so do the headline and the cash strip, and they read only notes the
 * customer ORIGINATED. For an investor whose notes are all bought ones that
 * said "0 notes late or delinquent", so the bought book is now reported beside
 * it, under its own name.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("todayKnowsANoteOrLeaseBook.realdb.test.ts");
vi.mock("../../server/services/aiRouter", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  routeAITask: async () => { throw new Error("no provider (test)"); },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `tkb-${randomUUID().slice(0, 8)}`;
const DAY = 86_400_000;
/**
 * A UTC calendar day. Every customer here is kept in UTC (`newOrg`), because
 * Today counts days past due where the customer is: with the New York default,
 * the 40-day-late note was 39 days late from midnight UTC until midnight there,
 * and this file failed every night (2026-12-23).
 */
const day = (inDays: number) => new Date(Date.now() + inDays * DAY).toISOString().slice(0, 10);

describe.runIf(realDbAvailable)("Today and a book of notes, certificates or leases", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let pool: typeof import("../../server/db").pool;
  let s: typeof import("../../shared/schema");
  let persona: string | undefined;
  let current = 0;
  const orgs: number[] = [];

  /**
   * A customer of their own for each case; requests go out as the newest one.
   * In UTC (2026-12-23), because `day()` counts UTC days: on the default zone
   * these cases failed for the hours each night when its date is still yesterday.
   */
  async function newOrg(): Promise<number> {
    const name = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name, slug: name, ownerId: `${name}-o`, timezone: "UTC" } as never).returning();
    orgs.push(org.id);
    current = org.id;
    return org.id;
  }
  /** The server's clock, until the case ends. */
  const onDay = async (iso: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(iso) - Date.now());
  };
  const today = async () => {
    const res = await request(app).get("/api/today?tz=0");
    expect(res.status).toBe(200);
    return res.body;
  };
  const buyNote = (orgId: number, num: string, status: string, nextDue: string | null, paymentCents = 25_050) =>
    pool.query(
      `INSERT INTO acquired_notes (organization_id, note_number, original_principal_cents, current_balance_cents, interest_rate_bps,
         term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date, acquisition_date,
         acquisition_price_cents, status, payer_name, next_payment_date)
       VALUES ($1, $2, 1800000, 1000000, 800, 120, $3, 1, '2024-01-01', '2034-01-01', '2026-10-01', 1500000, $4, 'SYNTHETIC Payer', $5)`,
      [orgId, `${tag}-${num}`, paymentCents, status, nextDue],
    );
  type Bought = { balance?: number; rateBps?: number; escrow?: number | null; matures?: string; status?: string };
  /** A bought note asking $350 a month, next due January 15, 2027. */
  const buyNoteWith = async (orgId: number, over: Bought) => {
    await buyNote(orgId, "terms", over.status ?? "performing", "2027-01-15", 35_000);
    await pool.query(
      `UPDATE acquired_notes SET current_balance_cents = $2, interest_rate_bps = $3, payment_escrow_cents = $4, maturity_date = $5 WHERE organization_id = $1`,
      [orgId, over.balance ?? 1_500_000, over.rateBps ?? 800, over.escrow ?? null, over.matures ?? "2034-01-01"],
    );
  };
  const originateNote = (orgId: number, extra: Record<string, unknown> = {}) =>
    db.insert(s.notes).values({
      organizationId: orgId, originalPrincipal: "1000", currentBalance: "900", interestRate: "8", termMonths: 60, monthlyPayment: "20",
      startDate: new Date(Date.now() - 400 * DAY), firstPaymentDate: new Date(Date.now() - 370 * DAY),
      nextPaymentDate: new Date(Date.now() + 10 * DAY), status: "active", atrExemptionCode: "legacy", ...extra,
    } as never);

  beforeAll(async () => {
    ({ db, pool } = await import("../../server/db"));
    s = await import("../../shared/schema");
    const { default: router } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: current }, organizationId: current, user: { id: `${tag}-${current}`, persona } });
      next();
    });
    app.use("/api/today", router);
  });
  afterEach(async () => {
    persona = undefined;
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { inArray } = await import("drizzle-orm");
    if (orgs.length) await db.delete(s.organizations).where(inArray(s.organizations.id, orgs)).catch(() => undefined);
  });

  it("a new customer is still a new customer", async () => {
    await newOrg();
    const body = await today();
    expect(body.meta.hasAnyData).toBe(false);
    expect(body.brief).toBeNull();
  });

  const BOOKS: Record<string, (orgId: number) => Promise<unknown>> = {
    "a note they bought": (id) => buyNote(id, "only", "performing", day(5)),
    "a note they originated": (id) => originateNote(id),
    "a tax certificate": (id) => db.insert(s.taxCertificates).values({
      organizationId: id, state: "OH", county: "Test", apn: `${tag}-A`, saleType: "redeemable_deed", saleDate: "2024-06-01",
      purchaseAmountCents: 481_250, redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active",
    } as never),
    "a lease": async (id) => {
      const [p] = await db.insert(s.properties).values({ organizationId: id, apn: `${tag}-L`, county: "Test", state: "TX", sizeAcres: "1.00" } as never).returning();
      await db.insert(s.rentalLeases).values({ organizationId: id, propertyId: p.id, startDate: "2026-01-01", monthlyRentCents: 150_000, state: "TX" } as never);
      // The home itself was archived: the lease alone says they have a book.
      const { eq } = await import("drizzle-orm");
      await db.update(s.properties).set({ status: "deleted" }).where(eq(s.properties.id, p.id));
    },
  };
  for (const [what, add] of Object.entries(BOOKS)) {
    it(`${what}, and nothing else, is a book`, async () => {
      await add(await newOrg());
      expect((await today()).meta.hasAnyData).toBe(true);
      // Another customer's book is not this one's.
      await newOrg();
      expect((await today()).meta.hasAnyData).toBe(false);
    });
  }

  it("a note they deleted is not a book", async () => {
    await originateNote(await newOrg(), { deletedAt: new Date() });
    expect((await today()).meta.hasAnyData).toBe(false);
  });

  // (2026-12-30) Every payment due in the window counts, not one per note, so the
  // figures depend on the length of the months ahead: this case now runs on a
  // fixed day, January 10, whose 30 days end February 9 and 90 end April 10.
  it("the headline, the brief and the cash name the bought notes apart from the originated ones", async () => {
    const orgId = await newOrg();
    await onDay("2027-01-10T12:00:00Z");
    await buyNote(orgId, "late", "performing", "2026-12-01"); // missed Dec 1 and Jan 1; Feb, Mar and Apr 1 are coming
    await buyNote(orgId, "soon", "performing", "2027-01-15"); // Jan, Feb, Mar 15
    await buyNote(orgId, "today", "performing", "2027-01-10"); // Jan, Feb, Mar, Apr 10
    await buyNote(orgId, "later", "performing", "2027-03-11"); // Mar 11
    await buyNote(orgId, "undated", "performing", null);
    await buyNote(orgId, "done", "paid_off", "2026-12-01");
    persona = "note_investor";
    let body = await today();
    expect(body.queue.some((q: { title: string }) => /is 40 days past due/.test(q.title))).toBe(true);
    expect(body.cash).toMatchObject({
      lateCount: 0,
      pendingPayments30: 0,
      cashOnHand: 0,
      acquired: { activeNotes: 5, lateCount: 1, undeterminableCount: 1, pendingPayments30: 3 * 250.5, pendingPayments90: 11 * 250.5 },
    });
    expect(body.brief).toBe("Notes you bought: 1 past due, 1 with no due date to judge by, $752 scheduled over the next 30 days.");
    expect(body.briefCard.sections.needsYou).toContainEqual(expect.objectContaining({ id: "acquired-notes-late", text: "1 note you bought past due" }));

    await originateNote(orgId, { nextPaymentDate: new Date("2027-01-20T00:00:00Z") });
    body = await today();
    expect(body.brief).toBe(
      "Notes you bought: 1 past due, 1 with no due date to judge by, $752 scheduled over the next 30 days. " +
        "Notes you originated: 0 late or delinquent, $20 scheduled over the next 30 days.",
    );
    expect(body.cash).toMatchObject({ pendingPayments30: 20, cashOnHand: 60, acquired: { pendingPayments30: 3 * 250.5, pendingPayments90: 11 * 250.5 } });

    // Someone with no note persona is not told the morning is quiet either.
    persona = undefined;
    body = await today();
    expect(body.brief).toContain("1 note you bought is past due.");
    expect(body.brief).not.toContain("Quiet morning");
  });

  it("a payment due today, where the lender is, is coming due and not late, in both books", async () => {
    const orgId = await newOrg();
    await pool.query("UPDATE organizations SET timezone = 'America/Chicago' WHERE id = $1", [orgId]);
    await buyNote(orgId, "due-today", "performing", "2027-01-01");
    await originateNote(orgId, { nextPaymentDate: new Date("2027-01-01T00:00:00Z") });
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    const at = async (iso: string) => {
      setSimulatedClockOffset(Date.parse(iso) - Date.now());
      try { return (await today()).cash; } finally { setSimulatedClockOffset(0); }
    };
    // 9pm on January 1 in Chicago. UTC is already on the 2nd.
    expect(await at("2027-01-02T03:00:00Z")).toMatchObject({
      lateCount: 0, pendingPayments30: 20, acquired: { lateCount: 0, pendingPayments30: 250.5 },
    });
    // Past midnight there: both are late, and neither is still coming.
    // (2026-12-30) The $20 and $250.50 are February 1's, 30 days off. A note one
    // day late used to drop its later payments too.
    expect(await at("2027-01-02T07:00:00Z")).toMatchObject({
      lateCount: 1, pendingPayments30: 20, acquired: { lateCount: 1, pendingPayments30: 250.5 },
    });
  });

  it("90 days counts every payment due, in each book, and stops where the note does", async () => {
    await onDay("2027-01-10T12:00:00Z");
    const owed = async (own: Record<string, unknown> | null, bought: Bought | null) => {
      const orgId = await newOrg();
      if (own) await originateNote(orgId, { originalPrincipal: "20000", currentBalance: "15000", monthlyPayment: "350", nextPaymentDate: new Date("2027-01-15T00:00:00Z"), ...own });
      if (bought) await buyNoteWith(orgId, bought);
      const { cash } = await today();
      return own ? cash.cashOnHand : cash.acquired.pendingPayments90;
    };
    expect(await owed({}, null)).toBe(1050);
    expect(await owed(null, {})).toBe(1050);
    // $500 left at 0%: one whole payment, then the $150 that pays it off.
    expect(await owed({ currentBalance: "500", interestRate: "0" }, null)).toBe(500);
    expect(await owed(null, { balance: 50_000, rateBps: 0 })).toBe(500);
    // The escrow part of a bought note's payment stops with it: $300 + $50, then $200 + $50.
    expect(await owed(null, { balance: 50_000, rateBps: 0, escrow: 5_000 })).toBe(600);
    expect(await owed(null, { escrow: 5_000 })).toBe(1050);
    // The last payment falls on the day the note matures.
    expect(await owed({ maturityDate: new Date("2027-02-15T00:00:00Z") }, null)).toBe(700);
    expect(await owed(null, { matures: "2027-02-15" })).toBe(700);
    // Ended, not started, or in default: nothing is coming.
    for (const status of ["paid_off", "defaulted", "pending"]) expect(await owed({ status }, null), status).toBe(0);
    for (const status of ["paid_off", "sold", "foreclosed", "charged_off"]) expect(await owed(null, { status }), status).toBe(0);
  });

  it("counts the 90 days from the lender's day, not UTC's", async () => {
    const orgId = await newOrg();
    await pool.query("UPDATE organizations SET timezone = 'America/Chicago' WHERE id = $1", [orgId]);
    await originateNote(orgId, { nextPaymentDate: new Date("2027-01-11T00:00:00Z"), monthlyPayment: "20" });
    // 9pm on January 10 in Chicago: the 90 days end April 10, so April 11 is out.
    await onDay("2027-01-11T03:00:00Z");
    expect((await today()).cash.cashOnHand).toBe(60);
    // By Chicago's January 11 it is in.
    await onDay("2027-01-11T07:00:00Z");
    expect((await today()).cash.cashOnHand).toBe(80);
  });

  it("when the bought notes can't be read, Today says so instead of reporting none late", async () => {
    await buyNote(await newOrg(), "unread", "performing", day(-40));
    persona = "note_investor";
    const real = db.select.bind(db) as (fields?: Record<string, unknown>) => unknown;
    let failed = 0;
    const spy = vi.spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) =>
      fields && "payerName" in fields
        ? { from: () => ({ where: async () => { failed += 1; throw new Error("bought notes unreadable (test)"); } }) }
        : real(fields)) as never);
    const body = await today().finally(() => spy.mockRestore());
    expect(failed, "the failing read was reached").toBeGreaterThan(0);
    expect(body.meta.hasAnyData).toBe(true);
    expect(body.cash.acquired).toBeNull();
    expect(body.brief).toBeNull();
    expect(body.briefCard.sections.unreadable).toContain("needsYou");
  });
});
