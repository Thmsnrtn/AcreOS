/**
 * Sample data is dated by the customer's own day (2027-01-01).
 *
 * It was dated by the server's, which in the US evening is already tomorrow. On
 * the last evening of a month the newest sample rent and expenses fell in a
 * month the customer's 12-month report had not reached, so the report came up
 * short by a month of taxes and insurance. Found on the evening of 31 December,
 * when it also broke every branch's checks.
 *
 * The clock is set, the seeder and the report are the real ones, and so
 * is the database.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sampleDataDays.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: vi.fn(async () => undefined) } }));

const tag = `sdd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("sample data added in the evening — real database", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  const orgIds: number[] = [];
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let setOffset: typeof import("../../server/utils/clock").setSimulatedClockOffset;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    ({ setSimulatedClockOffset: setOffset } = await import("../../server/utils/clock"));
  });
  afterEach(() => setOffset(0));
  afterAll(async () => { await deleteOrgRows(db, orgIds).catch(() => undefined); });

  /** An account in `timezone` that adds the sample set for `businessType` when the world's clock says `at`. */
  async function seededAt(at: string, timezone: string, businessType: string): Promise<number> {
    const slug = `${tag}-${orgIds.length}`;
    const [org] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug, timezone }).returning();
    orgIds.push(org.id);
    setOffset(new Date(at).getTime() - Date.now());
    const { seedSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    expect((await seedSampleDataForOrg(String(org.id), businessType)).seeded).toBe(true);
    return org.id;
  }

  const CLOCKS: Array<[string, string, string, string]> = [
    // what, the world's clock, the account's zone, the account's month
    ["the last evening of a month in New York", "2027-02-01T02:00:00Z", "America/New_York", "2027-01"],
    ["the last evening of a year in Honolulu", "2028-01-01T08:30:00Z", "Pacific/Honolulu", "2027-12"],
    ["the same moment for an account already in the new month", "2027-02-01T02:00:00Z", "UTC", "2027-02"],
    ["midday in the middle of a month", "2027-03-15T16:00:00Z", "America/Chicago", "2027-03"],
  ];

  it.each(CLOCKS)("%s: a year of sample rent and every sample expense is in the 12-month report", async (_what, at, zone, month) => {
    const orgId = await seededAt(at, zone, "buy_and_hold");
    const { buildSampleFixtures } = await import("../../server/services/onboarding/sampleSeeder");
    const fx = buildSampleFixtures(orgId, "buy_and_hold");
    const expenses = await db.select().from(s.propertyExpenses).where(eq(s.propertyExpenses.organizationId, orgId));
    expect(expenses).toHaveLength(fx.propertyExpenses!.length);
    expect(expenses.map((e) => String(e.incurredOn).slice(0, 7)).sort().at(-1)).toBe(month);

    const { t12ForProperty } = await import("../../server/routes-investor-analytics");
    const t12 = await t12ForProperty(orgId, expenses[0].propertyId!);
    expect(t12.months.at(-1)!.month).toBe(month);
    expect(t12.totals.operatingExpenseCents).toBe(fx.propertyExpenses!.reduce((sum, e) => sum + e.amountCents, 0));
    const history = fx.rentalUnits![0].rentHistory!;
    // The last full month is the newest one billed, counted from the account's month.
    const monthBack = (n: number) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)) - 1 - n, 1)).toISOString().slice(0, 7);
    const charges = await db.select().from(s.rentCharges).where(eq(s.rentCharges.organizationId, orgId));
    expect(charges.map((c) => c.dueDate.slice(0, 7)).sort().at(-1)).toBe(monthBack(history.lastMonthsAgo));
    const payments = await db.select().from(s.rentPayments).where(eq(s.rentPayments.organizationId, orgId));
    expect(payments.map((p) => p.receivedAt.slice(0, 7)).sort()[0]).toBe(monthBack(history.firstMonthsAgo));
    const paid = history.firstMonthsAgo - history.lastMonthsAgo + 1 - history.openMonthsAgo.length;
    expect(t12.totals.incomeCents).toBe(paid * fx.rentalUnits![0].leaseMonthlyRentCents!);
  });

  it("the last evening of a month: sample stays, a rehab, permits and shared-cost periods are counted from that evening's date", async () => {
    const dayAfter = (days: number) => new Date(Date.UTC(2027, 0, 31 + days)).toISOString().slice(0, 10);
    const { buildSampleFixtures } = await import("../../server/services/onboarding/sampleSeeder");

    const stays = await seededAt("2027-02-01T02:00:00Z", "America/New_York", "short_term_rental");
    const booked = await db.select().from(s.reservations).where(eq(s.reservations.organizationId, stays));
    const wanted = buildSampleFixtures(stays, "short_term_rental").reservations!;
    expect(booked.map((r) => `${r.checkIn} ${r.checkOut}`).sort())
      .toEqual(wanted.map((w) => `${dayAfter(w.checkInOffsetDays)} ${dayAfter(w.checkInOffsetDays + w.nights)}`).sort());

    const flip = await seededAt("2027-02-01T02:00:00Z", "America/New_York", "fix_and_flip");
    const [rehab] = await db.select().from(s.rehabs).where(eq(s.rehabs.organizationId, flip));
    expect(rehab.startedAt).toBe(dayAfter(-21));

    const land = await seededAt("2027-02-01T02:00:00Z", "America/New_York", "developer");
    const gates = await db.select().from(s.permitGates).where(eq(s.permitGates.organizationId, land));
    expect(gates.find((g) => g.gateKey === "pre_application_meeting")).toMatchObject({ submittedAt: dayAfter(-34), completedAt: dayAfter(-20) });
    expect(gates.find((g) => g.gateKey === "preliminary_plat_submitted")).toMatchObject({ submittedAt: dayAfter(-12), expectedReturnAt: dayAfter(14) });

    const shop = await seededAt("2027-02-01T02:00:00Z", "America/New_York", "commercial");
    const [pool] = await db.select().from(s.camExpensePools).where(eq(s.camExpensePools.organizationId, shop));
    expect(pool).toMatchObject({ periodStart: "2026-02-01", periodEnd: "2027-01-31" });
    const leases = await db.select().from(s.rentalLeases).where(eq(s.rentalLeases.organizationId, shop));
    expect(new Set(leases.map((l) => `${l.startDate} ${l.endDate}`))).toEqual(new Set(["2025-11-10 2030-11-10"]));
  });
});
