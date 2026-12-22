/**
 * The first-value "done" reads on a REAL Postgres (skips without
 * ACREOS_REAL_DATABASE_URL): first certificate, first lease, first
 * underwritten deal. For each: a brand-new org has none; another org's row is
 * not this org's; a sample-book row does not count; a soft-deleted deal does
 * not count; a real row does. Plus the clock-role answer: a role the
 * redemption clock refuses gets null, never a CTA into a refusal.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("firstValue.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `fv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgs: number[] = [];
const ownerOf = new Map<number, string>();

describe.runIf(realDbAvailable)("first value (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  const schema = () => import("@shared/schema");
  const database = async () => (await import("../../server/db")).db;
  const svc = () => import("../../server/services/growth/firstValue");

  const member = async (org: number, userId: string, role: string, isActive = true) => {
    const db = await database();
    const { teamMembers } = await schema();
    await db.insert(teamMembers).values({ organizationId: org, userId, role, isActive });
  };
  const mkOrg = async (n: string) => {
    const db = await database();
    const { organizations } = await schema();
    const [o] = await db.insert(organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` }).returning();
    orgs.push(o.id);
    await member(o.id, `${tag}${n}-owner`, "owner");
    ownerOf.set(o.id, `${tag}${n}-owner`);
    return o.id;
  };
  // Everything goes through the one public entry the route calls, as the org's owner.
  const status = async (org: number) => {
    const { firstValueStatusForOrg } = await svc();
    return firstValueStatusForOrg(org, ownerOf.get(org)!);
  };
  const prop = async (org: number, apn: string) => {
    const db = await database();
    const { properties } = await schema();
    const [p] = await db.insert(properties).values({ organizationId: org, apn, county: "X", state: "TX", sizeAcres: "1" }).returning();
    return p.id;
  };
  const cert = async (org: number, apn: string, status: "active" | "redeemed" | "cancelled" = "active") => {
    const db = await database();
    const { taxCertificates } = await schema();
    await db.insert(taxCertificates).values({
      organizationId: org,
      state: "FL",
      county: "X",
      apn,
      saleType: "lien",
      saleDate: "2026-06-01",
      purchaseAmountCents: 100_00,
      redemptionDeadline: "2028-06-01",
      status,
    });
  };
  const lease = async (org: number, propertyId: number) => {
    const db = await database();
    const { rentalLeases } = await schema();
    await db.insert(rentalLeases).values({ organizationId: org, propertyId, state: "TX", startDate: "2026-07-01", monthlyRentCents: 1200_00 });
  };
  const deal = async (org: number, propertyId: number, offerAmount: string | null, deleted = false) => {
    const db = await database();
    const { deals } = await schema();
    const [row] = await db.insert(deals).values({ organizationId: org, propertyId, type: "acquisition", status: "negotiating", offerAmount }).returning();
    // Deleted the way the product deletes: bulkDeleteDeals sets status 'deleted'
    // and never writes deleted_at.
    if (deleted) await (await import("../../server/storage")).storage.bulkDeleteDeals(org, [row.id]);
  };

  afterAll(async () => {
    const db = await database();
    const { eq } = await import("drizzle-orm");
    const s = await schema();
    for (const o of orgs) {
      await db.delete(s.taxCertificates).where(eq(s.taxCertificates.organizationId, o)).catch(() => undefined);
      await db.delete(s.rentalLeases).where(eq(s.rentalLeases.organizationId, o)).catch(() => undefined);
      await db.delete(s.deals).where(eq(s.deals.organizationId, o)).catch(() => undefined);
      await db.delete(s.properties).where(eq(s.properties.organizationId, o)).catch(() => undefined);
      await db.delete(s.teamMembers).where(eq(s.teamMembers.organizationId, o)).catch(() => undefined);
      await db.delete(s.organizations).where(eq(s.organizations.id, o)).catch(() => undefined);
    }
  });

  describe("first certificate — the rows the redemption clock lists", () => {
    it("none on a new org; another org's and sample rows do not count; a real one does, in any status", async () => {
      const a = await mkOrg("ca");
      const b = await mkOrg("cb");
      expect((await status(a)).hasCertificate).toBe(false);
      await cert(b, `REAL-${tag}-c1`);
      expect((await status(a)).hasCertificate, "another org's certificate").toBe(false);
      expect((await status(b)).hasCertificate).toBe(true);
      await cert(a, `SAMPLE-${tag}-c2`);
      expect((await status(a)).hasCertificate, "a sample-book certificate").toBe(false);
      await cert(a, `REAL-${tag}-c3`, "cancelled");
      expect((await status(a)).hasCertificate, "a cancelled certificate was still added to the clock").toBe(true);
    });
  });

  describe("first lease — the rows /leases lists", () => {
    it("none on a new org; another org's and a lease on a sample parcel do not count; a real one does", async () => {
      const a = await mkOrg("la");
      const b = await mkOrg("lb");
      expect((await status(a)).hasLease).toBe(false);
      await lease(b, await prop(b, `REAL-${tag}-l1`));
      expect((await status(a)).hasLease, "another org's lease").toBe(false);
      expect((await status(b)).hasLease).toBe(true);
      await lease(a, await prop(a, `SAMPLE-${tag}-l2`));
      expect((await status(a)).hasLease, "a lease on a sample parcel").toBe(false);
      await lease(a, await prop(a, `REAL-${tag}-l3`));
      expect((await status(a)).hasLease).toBe(true);
    });
  });

  describe("first underwritten deal — a deal with its offer amount set", () => {
    it("unpriced, zero, soft-deleted, sample and another org's deals do not count; a priced real deal does", async () => {
      const a = await mkOrg("da");
      const b = await mkOrg("db");
      expect((await status(a)).hasUnderwrittenDeal).toBe(false);
      const realParcel = await prop(a, `REAL-${tag}-d1`);
      await deal(a, realParcel, null);
      await deal(a, realParcel, "0");
      expect((await status(a)).hasUnderwrittenDeal, "no offer number set").toBe(false);
      await deal(a, realParcel, "25000", true);
      expect((await status(a)).hasUnderwrittenDeal, "a soft-deleted deal").toBe(false);
      await deal(a, await prop(a, `SAMPLE-${tag}-d2`), "25000");
      expect((await status(a)).hasUnderwrittenDeal, "a deal on a sample parcel").toBe(false);
      await deal(b, await prop(b, `REAL-${tag}-d3`), "25000");
      expect((await status(a)).hasUnderwrittenDeal, "another org's deal").toBe(false);
      expect((await status(b)).hasUnderwrittenDeal).toBe(true);
      await deal(a, realParcel, "18500.50");
      expect((await status(a)).hasUnderwrittenDeal).toBe(true);
    });
  });

  describe("the endpoint's answer", () => {
    it("an owner/admin gets the certificate answer; a member, a viewer, an inactive admin or a non-member gets null", async () => {
      const { firstValueStatusForOrg } = await svc();
      const o = await mkOrg("ea");
      await member(o, `${tag}-owner`, "owner");
      await member(o, `${tag}-admin`, "admin");
      await member(o, `${tag}-member`, "member");
      await member(o, `${tag}-viewer`, "viewer");
      await member(o, `${tag}-gone`, "admin", false);
      expect(await firstValueStatusForOrg(o, `${tag}-owner`)).toEqual({ hasCertificate: false, hasLease: false, hasUnderwrittenDeal: false });
      expect((await firstValueStatusForOrg(o, `${tag}-admin`)).hasCertificate).toBe(false);
      for (const u of ["member", "viewer", "gone", "stranger"]) {
        expect((await firstValueStatusForOrg(o, `${tag}-${u}`)).hasCertificate, u).toBeNull();
      }
      await cert(o, `REAL-${tag}-e1`);
      expect((await firstValueStatusForOrg(o, `${tag}-owner`)).hasCertificate).toBe(true);
      // The other answers do not depend on the clock role.
      expect((await firstValueStatusForOrg(o, `${tag}-member`)).hasLease).toBe(false);
    });

    it("another org's member is not this org's admin", async () => {
      const { firstValueStatusForOrg } = await svc();
      const a = await mkOrg("fa");
      const b = await mkOrg("fb");
      await member(b, `${tag}-badmin`, "admin");
      expect((await firstValueStatusForOrg(a, `${tag}-badmin`)).hasCertificate).toBeNull();
      expect((await firstValueStatusForOrg(b, `${tag}-badmin`)).hasCertificate).toBe(false);
    });
  });
});
