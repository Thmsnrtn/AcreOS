/**
 * Commission years, this month's rent and the income forecast follow the
 * customer's own calendar (2026-12-28). Real routes, real database.
 *
 * They started their months and years at UTC midnight, six in the evening in
 * Chicago: a deal closed that evening on December 31 counted toward NEXT year's
 * commission, tier and split cap, and rent received that day dropped out of
 * "this month". Everything below is asked for an office in Chicago and one in UTC.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { setSimulatedClockOffset } from "../../server/utils/clock";

useRealDb("commissionAndRentPeriods.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const ACTING = vi.hoisted(() => ({ org: {} as object }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (original) => ({
  ...(await original<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => {
    const org = ACTING.org as { id: number };
    Object.assign(req, { organization: org, organizationId: org.id, user: { id: "u1" }, permissionContext: { role: "owner" } });
    next();
  },
}));
vi.mock("../../server/utils/permissions", async (original) => ({
  ...(await original<typeof import("../../server/utils/permissions")>()),
  requireAdminOrAbove: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tag = `cmper${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const CHICAGO = "America/Chicago";
/** 7:30 pm on December 31 in Chicago; already January 1 in UTC. */
const EVENING = "2027-01-01T01:30:00Z";
const setNow = (at: string) => setSimulatedClockOffset(Date.parse(at) - Date.now());

describe.runIf(realDbAvailable)("the customer's own month and year — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let commissions: typeof import("../../server/services/commissionService");
  type Org = typeof import("@shared/schema").organizations.$inferSelect;
  const made: number[] = [];

  /** A fresh office with one agent on a yearly 3% rate that rises to 4% from the second deal. */
  async function office(timezone: string, trackingPeriod: "annual" | "quarterly" | "monthly" = "annual"): Promise<{ org: Org; agent: number }> {
    const key = `${tag}-${made.length}`;
    const [org] = await db.insert(s.organizations).values({ name: key, slug: key, ownerId: key, timezone }).returning();
    made.push(org.id);
    const [member] = await db.insert(s.teamMembers).values({ organizationId: org.id, userId: `${key}-a`, displayName: "Al Agent", role: "member" }).returning();
    await commissions.saveCommissionConfig(org.id, {
      trackingPeriod,
      tiers: [{ label: "First", minDeals: 0, ratePercent: 3 }, { label: "Second", minDeals: 1, ratePercent: 4 }],
    });
    ACTING.org = org;
    return { org, agent: member.id };
  }
  const get = async (path: string) => {
    const res = await request(app).get(path);
    expect(res.status, res.text).toBe(200);
    return res;
  };
  const dealsIn = async (year?: number) => (await get(`/api/commissions/summaries${year ? `?year=${year}` : ""}`)).body[0].ytdDeals;

  beforeAll(async () => {
    vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32)); // The commission store is sealed at rest.
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    commissions = await import("../../server/services/commissionService");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
  }, 120_000);
  afterEach(() => setSimulatedClockOffset(0));
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (made.length) await deleteOrgRows(db, made);
  }, 90_000);

  it.each([
    [CHICAGO, 2026, 2027],
    ["UTC", 2027, 2026],
  ])("a deal closed at 01:30 UTC on January 1 belongs to the year it was in %s", async (zone, itsYear, otherYear) => {
    const { org, agent } = await office(zone);
    setNow(EVENING);
    await commissions.recordDealCommission(org.id, agent, 1, 10_000_000, new Date(EVENING));
    expect(await dealsIn(itsYear)).toBe(1);
    expect(await dealsIn(otherYear)).toBe(0);
    // With no year asked, the year it is there now.
    expect(await dealsIn()).toBe(1);

    const statement = (await get(`/api/commissions/statement/${agent}`)).text;
    const day = zone === CHICAGO ? "Dec 31, 2026" : "Jan 1, 2027";
    expect(statement).toContain(`Year: ${itsYear}`);
    expect(statement).toContain(`Closed ${day}`);
    expect(statement).toContain(zone === CHICAGO ? "Generated: December 31, 2026" : "Generated: January 1, 2027");

    const { paxGetCommissionSummary } = await import("../../server/ai/commissionTools");
    expect(await paxGetCommissionSummary(org.id, {})).toMatchObject({
      ok: true,
      data: { year: itsYear, records: [{ closedAt: zone === CHICAGO ? "2026-12-31" : "2027-01-01" }] },
    });
  });

  it.each(["annual", "quarterly", "monthly"] as const)("the %s tier counts deals from the same period where the office is", async (period) => {
    for (const [zone, rate] of [[CHICAGO, 4], ["UTC", 3]] as const) {
      const { org, agent } = await office(zone, period);
      await commissions.recordDealCommission(org.id, agent, 1, 10_000_000, new Date("2026-12-10T18:00:00Z"));
      // Second deal of the period in Chicago; the first of a new one in UTC.
      const evening = await commissions.recordDealCommission(org.id, agent, 2, 10_000_000, new Date(EVENING));
      expect(evening.commissionRatePercent, zone).toBe(rate);
      // The next morning is a new period in both.
      const next = await commissions.recordDealCommission(org.id, agent, 3, 10_000_000, new Date("2027-01-01T18:00:00Z"));
      expect(next.commissionRatePercent, zone).toBe(zone === CHICAGO ? 3 : 4);
    }
  });

  it("a quarter is January to March, not the three months behind", async () => {
    const { org, agent } = await office(CHICAGO, "quarterly");
    const at = async (deal: number, closed: string) =>
      (await commissions.recordDealCommission(org.id, agent, deal, 10_000_000, new Date(closed))).commissionRatePercent;
    expect(await at(1, "2026-03-31T18:00:00Z")).toBe(3);
    expect(await at(2, "2026-04-01T18:00:00Z")).toBe(3);
    expect(await at(3, "2026-06-30T18:00:00Z")).toBe(4);
    expect(await at(4, "2026-07-01T18:00:00Z")).toBe(3);
  });

  it("monthly tiers start again each month, not once a year", async () => {
    const { org, agent } = await office(CHICAGO, "monthly");
    const at = async (deal: number, closed: string) =>
      (await commissions.recordDealCommission(org.id, agent, deal, 10_000_000, new Date(closed))).commissionRatePercent;
    expect(await at(1, "2026-04-10T18:00:00Z")).toBe(3);
    expect(await at(2, "2026-04-30T18:00:00Z")).toBe(4);
    expect(await at(3, "2026-05-01T18:00:00Z")).toBe(3);
    expect(await at(4, "2026-05-20T18:00:00Z")).toBe(4);
  });

  it("the year's split cap is not used up by last year's deal", async () => {
    for (const [zone, broker] of [[CHICAGO, 0], ["UTC", 100_000]] as const) {
      const { org, agent } = await office(zone);
      await commissions.saveSplitConfig(org.id, { agentSplitBps: 5000, annualCapCents: 100_000, transactionFeeCents: null, franchiseFeeBps: null });
      await commissions.recordDealCommission(org.id, agent, 1, 10_000_000, new Date("2026-12-10T18:00:00Z")); // Reaches the 2026 cap.
      const evening = await commissions.recordDealCommission(org.id, agent, 2, 10_000_000, new Date(EVENING));
      expect(evening.splitBrokerCents, zone).toBe(broker);
      // The forecast is asked about the year it is there.
      setNow(EVENING);
      expect((await get("/api/commissions/split")).body.perAgent[0].ytdOwedCents).toBeGreaterThan(0);
      setSimulatedClockOffset(0);
    }
  });

  it("this month's rent and this year's repairs are the landlord's month and year", async () => {
    for (const [zone, rent, repairs] of [[CHICAGO, 90_000, 5_000], ["UTC", 0, 700]] as const) {
      const { org } = await office(zone);
      const [property] = await db.insert(s.properties).values({
        organizationId: org.id, address: "1 Test St", city: "Austin", state: "TX", county: "Travis", apn: `${tag}-${org.id}`, status: "owned", sizeAcres: "1",
      }).returning();
      const [lease] = await db.insert(s.rentalLeases).values({
        organizationId: org.id, propertyId: property.id, state: "TX", startDate: "2026-01-01", monthlyRentCents: 90_000, status: "active",
      } as typeof s.rentalLeases.$inferInsert).returning();
      await db.insert(s.rentPayments).values({ organizationId: org.id, leaseId: lease.id, amountCents: 90_000, receivedAt: "2026-12-05" } as typeof s.rentPayments.$inferInsert);
      const ticket = (invoiceCents: number, completedAt: string) => ({
        organizationId: org.id, propertyId: property.id, leaseId: lease.id, title: "Fix", description: "Fix", status: "completed", invoiceCents, completedAt: new Date(completedAt),
      }) as typeof s.maintenanceTickets.$inferInsert;
      await db.insert(s.maintenanceTickets).values([ticket(5_000, "2026-03-01T18:00:00Z"), ticket(700, "2027-01-01T01:00:00Z")]);
      setNow(EVENING);
      const { body } = await get("/api/portfolio/landlord-stats");
      expect(body.mtdRentCollectedCents, zone).toBe(rent);
      expect(body.ytdMaintenanceInvoiceCents, zone).toBe(zone === CHICAGO ? repairs + 700 : repairs);
      // An evening repair on December 31 is not in the new year.
      setNow("2027-01-15T18:00:00Z");
      expect((await get("/api/portfolio/landlord-stats")).body.ytdMaintenanceInvoiceCents, zone).toBe(zone === CHICAGO ? 0 : 700);
      setSimulatedClockOffset(0);
    }
  });

  it("the income forecast starts with the customer's next month", async () => {
    for (const [zone, first] of [[CHICAGO, "Jan 27"], ["UTC", "Feb 27"]] as const) {
      await office(zone);
      setNow(EVENING);
      const { body } = await get("/api/finance/projections");
      expect(body.projectedIncome[0].month, zone).toBe(first);
      expect(body.projectedIncome).toHaveLength(12);
      setSimulatedClockOffset(0);
    }
  });
});
