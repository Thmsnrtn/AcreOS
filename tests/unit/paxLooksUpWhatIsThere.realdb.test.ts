/**
 * Pax answers from the record as it is, against a REAL database: a deleted
 * property has no parcel passport, paste text, stays or performance; a buyer's
 * "pre-approved" tick is never called proof of funds; and a date that does not
 * exist records no rent.
 *
 * SYNTHETIC data only; every run uses its own tagged organization.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("paxLooksUpWhatIsThere.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `plwt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("Pax looks up what is there — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let orgId = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never).returning();
    orgId = org.id;
  });
  afterAll(async () => {
    await deleteOrgRows(db, [orgId].filter(Boolean)).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  const property = async (status: string) =>
    (await db.insert(s.properties).values({
      organizationId: orgId, apn: `${tag}-${Math.random().toString(36).slice(2, 8)}`, county: "Navajo", state: "AZ", sizeAcres: "5", status,
    } as never).returning())[0];

  /** Every lookup that starts from one property. */
  const lookups: Record<string, (propertyId: number) => Promise<{ ok: boolean; refusal?: { what: string } }>> = {
    "the parcel passport": async (id) => (await import("../../server/ai/landTools")).paxGetParcelPassport(orgId, id) as never,
    "a listing's paste text": async (id) => {
      const [listing] = await db.insert(s.propertyListings).values({ organizationId: orgId, propertyId: id, title: "Five acres", askingPrice: "9000", status: "active" } as never).returning();
      return (await import("../../server/ai/landTools")).paxGetListingPasteText(orgId, listing.id) as never;
    },
    "the stays": async (id) => (await import("../../server/ai/strTools")).paxGetStrStays(orgId, { property_id: id }) as never,
    "the performance": async (id) =>
      (await import("../../server/ai/strTools")).paxGetStrPerformance(orgId, { property_id: id, window_start: "2026-06-01", window_end: "2026-07-01" }) as never,
  };
  it.each(Object.keys(lookups))("%s: answered for a property on file, refused for a deleted one", async (what) => {
    const live = await lookups[what]((await property("owned")).id);
    expect(live.ok, JSON.stringify(live)).toBe(true);
    const gone = await lookups[what]((await property("deleted")).id);
    expect([gone.ok, gone.refusal?.what]).toEqual([false, "No property with that number is in this account"]);
  });

  it("a pre-approved buyer is not said to have proof of funds", async () => {
    await db.insert(s.buyerProfiles).values({ organizationId: orgId, profileType: "investor", isActive: true, financialInfo: { preApproved: true, financingType: "cash" } } as never);
    const { paxGetWholesaleBuyers } = await import("../../server/ai/wholesaleTools");
    const answer = await paxGetWholesaleBuyers(orgId, {}) as unknown as { data: { buyers: Array<Record<string, unknown>> } };
    expect(answer.data.buyers[0]).toMatchObject({ markedPreApproved: true, financingType: "cash" });
    expect(Object.keys(answer.data.buyers[0])).not.toContain("proofOfFunds");
  });

  it("rent received on 31 February is refused in words, and nothing is recorded", async () => {
    const home = await property("owned");
    const [lease] = await db.insert(s.rentalLeases).values({
      organizationId: orgId, propertyId: home.id, status: "active", liabilityModel: "joint_and_several", startDate: "2025-01-01", endDate: null, monthlyRentCents: 90000, rentDueDayOfMonth: 1, state: "AZ",
    } as never).returning();
    const { paxRecordRentPayment } = await import("../../server/ai/buyHoldTools");
    const answer = await paxRecordRentPayment(orgId, null, { lease_id: lease.id, amount_cents: 90000, received_at: "2026-02-31" });
    expect(answer).toMatchObject({ ok: false, refusal: { what: "Nothing was recorded on the lease ledger", why: expect.stringContaining("the date it was received") } });
  });
});
