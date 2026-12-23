/**
 * Pax records a lot's sale — subdivider / developer bar item (c), the
 * record-change half (real database).
 *
 *   record_lot_sale is the Pax twin of POST /api/lots/:childId/realize-cogs.
 *   It sits in APPROVAL_REQUIRED_TOOLS: Pax's call only parks an ask, and the
 *   customer's tap replays it through the same executor the approval route
 *   uses (executeApprovedAsk). Proven here:
 *
 *   - twin: on two identical lots, the route and the approved tool leave the
 *     same allocation figures, the same sold status, price and date, and the
 *     same withdrawn listing;
 *   - an unapproved call writes NOTHING (the lot stays owned, the basis stays
 *     unrealized, the listing stays active);
 *   - stricter than the route, on purpose: an already-recorded sale is not
 *     overwritten, a lot under a redeemable tax position is refused, and a
 *     closing date must be a real calendar date;
 *   - a deleted lot, a lot with no basis allocation, and another account's
 *     lot are refused, and nothing changes.
 *
 * Every row is SYNTHETIC. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("paxRecordLotSale");

const tag = `lotsale_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const USER = `u-${tag}`;

describeReal("record_lot_sale — Pax records a lot's sale only on a tap (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org = 0;
  let otherOrg = 0;
  let orgRow: any;
  let parent = 0;
  let n = 0;

  const newProperty = async (orgId: number, extra: Record<string, unknown> = {}) =>
    (
      await db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn: `SYNTHETIC-${tag}-${++n}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned", ...extra } as any)
        .returning()
    )[0].id as number;

  /** A live lot with a $10,000 allocated basis and one active listing. */
  const lotWithBasis = async (orgId = org, parentId = parent, extra: Record<string, unknown> = {}) => {
    const id = await newProperty(orgId, { parentParcelId: parentId, childLotNumber: n, ...extra });
    await db.insert(schema.lotBasisAllocations).values({
      organizationId: orgId,
      parentParcelId: parentId,
      childParcelId: id,
      method: "acreage",
      denominator: "4",
      numerator: "1",
      sharePct: "25",
      allocatedBasisCents: 1_000_000,
    } as any);
    await db.insert(schema.propertyListings).values({
      organizationId: orgId,
      propertyId: id,
      title: `SYNTHETIC listing ${tag} ${id}`,
      askingPrice: "45000",
      status: "active",
    } as any);
    return id;
  };

  const alloc = async (lotId: number) => {
    const { and, eq } = drizzle;
    return (await db.select().from(schema.lotBasisAllocations).where(and(eq(schema.lotBasisAllocations.childParcelId, lotId)))).at(0);
  };
  const prop = async (lotId: number) => {
    const { eq } = drizzle;
    return (await db.select().from(schema.properties).where(eq(schema.properties.id, lotId))).at(0);
  };
  const listing = async (lotId: number) => {
    const { eq } = drizzle;
    return (await db.select().from(schema.propertyListings).where(eq(schema.propertyListings.propertyId, lotId))).at(0);
  };

  const routeApp = async (orgId: number) => {
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Lot sale", settings: {} };
      req.organizationId = orgId;
      req.user = { id: USER };
      next();
    });
    registerLotBasisRoutes(a);
    return a;
  };

  /** Pax's call, then the customer's tap through the approval route's own executor. */
  const askThenTap = async (args: Record<string, unknown>) => {
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("record_lot_sale", { ...args }, orgRow, { userId: USER, origin: "chat" });
    const pendingActionId = (asked.data as any)?.pendingActionId as number | undefined;
    const { approvePendingAction } = await import("../../server/services/approvalKernel");
    const { executeApprovedAsk } = await import("../../server/services/paxAskExecutors");
    const tapped = pendingActionId
      ? await approvePendingAction({
          organizationId: org,
          pendingActionId,
          approvedByUserId: USER,
          execute: (toolName, frozen) => executeApprovedAsk(toolName, frozen, { org: orgRow, userId: USER, pendingActionId, sourceRef: null }),
        })
      : null;
    return { asked, tapped };
  };

  const direct = async (orgId: number, args: Record<string, unknown>) => {
    const { paxRecordLotSale } = await import("../../server/ai/lotSaleTools");
    return paxRecordLotSale(orgId, args);
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    const newOrg = async (t: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `SYNTHETIC lot sale ${t} ${tag}`, slug: `lot-sale-${t}-${tag}`, ownerId: `lot-sale-${t}-${tag}` })
          .returning()
      )[0];
    orgRow = await newOrg("book");
    org = orgRow.id;
    otherOrg = (await newOrg("other")).id;
    // The tapping user is the account's owner, so the replay's role gate passes.
    await db.insert(schema.teamMembers).values({ organizationId: org, userId: USER, role: "owner", isActive: true } as never);
    parent = await newProperty(org, { purchasePrice: "40000", sizeAcres: "4" });
  });

  afterAll(async () => {
    const { sql } = drizzle;
    for (const id of [org, otherOrg].filter(Boolean)) {
      // One literal statement per table, so the raw-SQL column gate can read each.
      await db.execute(sql`DELETE FROM notifications WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM pax_sends WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM pending_actions WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM team_members WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM property_listings WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM lot_basis_allocations WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`UPDATE properties SET parent_parcel_id = NULL WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("twin: the approved tool leaves exactly what the route leaves on an identical lot", async () => {
    const byRoute = await lotWithBasis();
    const byPax = await lotWithBasis();

    const res = await request(await routeApp(org))
      .post(`/api/lots/${byRoute}/realize-cogs`)
      .send({ salePriceCents: 4_500_000, closingDate: "2026-12-15" });
    expect(res.status).toBe(200);

    const { tapped } = await askThenTap({ lot_id: String(byPax), sale_price_cents: 4_500_000, closing_date: "2026-12-15" });
    expect(tapped?.outcome, JSON.stringify(tapped)).toBe("executed");

    const [aR, aP] = [await alloc(byRoute), await alloc(byPax)];
    expect(aP.realizedSalePriceCents).toBe(aR.realizedSalePriceCents);
    expect(aP.realizedCogsCents).toBe(aR.realizedCogsCents);
    expect(aP.realizedCogsCents).toBe(1_000_000);
    expect(aP.realizedAt).not.toBeNull();

    const [pR, pP] = [await prop(byRoute), await prop(byPax)];
    expect(pP.status).toBe("sold");
    expect(pP.status).toBe(pR.status);
    expect(Number(pP.soldPrice)).toBe(Number(pR.soldPrice));
    expect(new Date(pP.soldDate).toISOString()).toBe(new Date(pR.soldDate).toISOString());

    const [lR, lP] = [await listing(byRoute), await listing(byPax)];
    expect(lP.status).toBe("sold");
    expect(lP.status).toBe(lR.status);

    const result = (tapped as any).result;
    expect(JSON.stringify(result)).toContain("\"gainCents\":3500000");
  });

  it("an unapproved call parks an ask and writes nothing", async () => {
    const lot = await lotWithBasis();
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("record_lot_sale", { lot_id: String(lot), sale_price_cents: 4_000_000, closing_date: "2026-12-10" }, orgRow, { userId: USER, origin: "chat" });
    expect(asked.success).toBe(true);
    expect((asked.data as any)?.pendingApproval).toBe(true);
    expect((await alloc(lot)).realizedAt).toBeNull();
    expect((await prop(lot)).status).toBe("owned");
    expect((await listing(lot)).status).toBe("active");
  });

  it("a recorded sale is not overwritten — where the route would overwrite it", async () => {
    const lot = await lotWithBasis();
    const first = await direct(org, { lot_id: lot, sale_price_cents: 3_000_000, closing_date: "2026-11-01" });
    expect(first.ok).toBe(true);
    const second = await direct(org, { lot_id: lot, sale_price_cents: 9_000_000, closing_date: "2026-12-01" });
    expect(second.ok).toBe(false);
    expect((await alloc(lot)).realizedSalePriceCents).toBe(3_000_000);
    expect(new Date((await prop(lot)).soldDate).toISOString().slice(0, 10)).toBe("2026-11-01");
  });

  it("a lot under a redeemable tax position is refused, and nothing changes", async () => {
    const lot = await lotWithBasis();
    await db.insert(schema.taxCertificates).values({
      organizationId: org, state: "OH", county: "Franklin", apn: `SYNTHETIC-${tag}-held`, saleType: "redeemable_deed", saleDate: "2024-06-01",
      purchaseAmountCents: 100_000, redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active", propertyId: lot,
    } as never);
    const out = await direct(org, { lot_id: lot, sale_price_cents: 4_000_000, closing_date: "2026-12-10" });
    expect(out.ok).toBe(false);
    expect((await alloc(lot)).realizedAt).toBeNull();
    expect((await prop(lot)).status).toBe("owned");
    expect((await listing(lot)).status).toBe("active");
  });

  it("a deleted lot and a lot with no basis allocation are refused", async () => {
    const deleted = await lotWithBasis(org, parent, { status: "deleted" });
    const out = await direct(org, { lot_id: deleted, sale_price_cents: 4_000_000, closing_date: "2026-12-10" });
    expect(out.ok).toBe(false);
    expect((await alloc(deleted)).realizedAt).toBeNull();
    expect((await prop(deleted)).status).toBe("deleted");

    const bare = await newProperty(org, { parentParcelId: parent, childLotNumber: 99 });
    const out2 = await direct(org, { lot_id: bare, sale_price_cents: 4_000_000, closing_date: "2026-12-10" });
    expect(out2.ok).toBe(false);
    expect((await prop(bare)).status).toBe("owned");
  });

  it("another account's lot is refused and left untouched", async () => {
    const otherParent = await newProperty(otherOrg, { purchasePrice: "40000", sizeAcres: "4" });
    const theirs = await lotWithBasis(otherOrg, otherParent);
    const out = await direct(org, { lot_id: theirs, sale_price_cents: 4_000_000, closing_date: "2026-12-10" });
    expect(out.ok).toBe(false);
    expect((await alloc(theirs)).realizedAt).toBeNull();
    expect((await prop(theirs)).status).toBe("owned");
    expect((await listing(theirs)).status).toBe("active");
  });

  it("bad inputs are refused before anything is read or written", async () => {
    const lot = await lotWithBasis();
    for (const args of [
      { lot_id: `${lot}.5`, sale_price_cents: 4_000_000, closing_date: "2026-12-10" },
      { lot_id: lot, sale_price_cents: -1, closing_date: "2026-12-10" },
      { lot_id: lot, sale_price_cents: 4_000_000.5, closing_date: "2026-12-10" },
      { lot_id: lot, sale_price_cents: 4_000_000, closing_date: "2026-02-30" },
      { lot_id: lot, sale_price_cents: 4_000_000 },
    ]) {
      const out = await direct(org, args);
      expect(out.ok, JSON.stringify(args)).toBe(false);
    }
    expect((await alloc(lot)).realizedAt).toBeNull();
    expect((await prop(lot)).status).toBe("owned");
  });
});
