/**
 * Pax creates a parcel's child lots — subdivider / developer bar item (c),
 * the record-change half (real database).
 *
 *   create_subdivision_lots is the Pax twin of POST /api/parcels/:id/lots.
 *   It sits in APPROVAL_REQUIRED_TOOLS: Pax's call only parks an ask, and the
 *   customer's tap replays it through the same executor the approval route
 *   uses (executeApprovedAsk). Proven here:
 *
 *   - twin: on two identical parents, the route and the approved tool create
 *     lots with the same number, APN (named and placeholder), county, state,
 *     zoning, land status, acreage, address, status and list price;
 *   - an unapproved call creates NOTHING;
 *   - stricter than the route, on purpose: a lot number already used under
 *     the parcel, a lot number named twice, a plan that is not this parcel's,
 *     and a deleted parent are refused — each a shape the route would write;
 *   - a parcel under a redeemable tax position, another account's parcel and
 *     malformed lots are refused, and nothing is created.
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

useRealDb("paxCreateSubdivisionLots");

const tag = `lotsplit_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const USER = `u-${tag}`;

describeReal("create_subdivision_lots — Pax splits a parcel into lots only on a tap (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org = 0;
  let otherOrg = 0;
  let orgRow: any;
  let n = 0;

  /** A live parent parcel, zoned and with a real land status, as the twin needs. */
  const newParent = async (orgId = org, extra: Record<string, unknown> = {}) =>
    (
      await db
        .insert(schema.properties)
        .values({
          organizationId: orgId, apn: `SYNTHETIC-${tag}-${++n}`, state: "TX", county: "Travis", sizeAcres: "10",
          status: "owned", zoning: "AG-1", landStatus: "fee", ...extra,
        } as any)
        .returning()
    )[0].id as number;

  const lotsOf = async (parentId: number) => {
    const { and, eq, asc } = drizzle;
    return db
      .select()
      .from(schema.properties)
      .where(and(eq(schema.properties.parentParcelId, parentId)))
      .orderBy(asc(schema.properties.childLotNumber));
  };

  const routeApp = async (orgId: number) => {
    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Lot split", settings: {} };
      req.organizationId = orgId;
      req.user = { id: USER };
      next();
    });
    registerSubdivisionRoutes(a);
    return a;
  };

  /** Pax's call, then the customer's tap through the approval route's own executor. */
  const askThenTap = async (args: Record<string, unknown>) => {
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("create_subdivision_lots", { ...args }, orgRow, { userId: USER, origin: "chat" });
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
    const { paxCreateSubdivisionLots } = await import("../../server/ai/lotCreateTools");
    return paxCreateSubdivisionLots(orgId, args);
  };

  const twoLots = [
    { lot_number: "1", size_acres: 2.5, apn: `SYNTHETIC-APN-${tag}`, address: "1 Synthetic Rd", list_price_cents: 4_500_000 },
    { lot_number: "2", size_acres: 3, zoning: "R-1" },
  ];

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    const newOrg = async (t: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `SYNTHETIC lot split ${t} ${tag}`, slug: `lot-split-${t}-${tag}`, ownerId: `lot-split-${t}-${tag}` })
          .returning()
      )[0];
    orgRow = await newOrg("book");
    org = orgRow.id;
    otherOrg = (await newOrg("other")).id;
    // The tapping user is the account's owner, so the replay's role gate passes.
    await db.insert(schema.teamMembers).values({ organizationId: org, userId: USER, role: "owner", isActive: true } as never);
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
      await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM subdivision_plans WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`UPDATE properties SET parent_parcel_id = NULL WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("twin: the approved tool creates exactly the lots the route creates on an identical parent", async () => {
    const byRoute = await newParent();
    const byPax = await newParent();

    const res = await request(await routeApp(org))
      .post(`/api/parcels/${byRoute}/lots`)
      .send({
        lots: [
          { childLotNumber: "1", sizeAcres: 2.5, apn: `SYNTHETIC-APN-${tag}`, address: "1 Synthetic Rd", listPrice: 45000 },
          { childLotNumber: "2", sizeAcres: 3, zoning: "R-1" },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const { tapped } = await askThenTap({ parent_parcel_id: String(byPax), lots: twoLots });
    expect(tapped?.outcome, JSON.stringify(tapped)).toBe("executed");

    const [r, p] = [await lotsOf(byRoute), await lotsOf(byPax)];
    expect(p).toHaveLength(2);
    expect(r).toHaveLength(2);
    for (const i of [0, 1]) {
      for (const k of ["childLotNumber", "county", "state", "zoning", "landStatus", "status", "address", "organizationId"] as const) {
        expect(p[i][k], `lot ${i + 1} ${k}`).toEqual(r[i][k]);
      }
      expect(Number(p[i].sizeAcres)).toBe(Number(r[i].sizeAcres));
      expect(p[i].listPrice == null ? null : Number(p[i].listPrice)).toBe(r[i].listPrice == null ? null : Number(r[i].listPrice));
      expect(p[i].subdivisionPlanId).toBeNull();
    }
    // The named APN is kept; the missing one takes the route's placeholder, off each lot's own parent.
    expect(p[0].apn).toBe(r[0].apn);
    expect(r[1].apn.endsWith("-LOT-2")).toBe(true);
    expect(p[1].apn.endsWith("-LOT-2")).toBe(true);
    expect(p[1].zoning).toBe("R-1");
    expect(p[0].zoning).toBe("AG-1");
    expect(p[0].landStatus).toBe("fee");
    expect(Number(p[0].listPrice)).toBe(45000);

    // The result says which APN is a placeholder.
    const result = JSON.stringify((tapped as any).result);
    expect(result).toContain(`"lotNumber":"1","apn":"SYNTHETIC-APN-${tag}","apnIsPlaceholder":false`);
    expect(result).toMatch(/"lotNumber":"2","apn":"[^"]+-LOT-2","apnIsPlaceholder":true/);
  });

  it("an unapproved call parks an ask and creates nothing", async () => {
    const parent = await newParent();
    const { executeTool } = await import("../../server/ai/tools");
    const asked = await executeTool("create_subdivision_lots", { parent_parcel_id: String(parent), lots: twoLots }, orgRow, { userId: USER, origin: "chat" });
    expect(asked.success).toBe(true);
    expect((asked.data as any)?.pendingApproval).toBe(true);
    expect(await lotsOf(parent)).toHaveLength(0);
    // Ask-before at every stance, not only under the account's send stance.
    const { APPROVAL_REQUIRED_TOOLS } = await import("../../server/services/approvalKernel");
    expect(APPROVAL_REQUIRED_TOOLS.has("create_subdivision_lots")).toBe(true);
  });

  it("a lot number already used under the parcel is refused — where the route would write a second one", async () => {
    const parent = await newParent();
    const first = await direct(org, { parent_parcel_id: parent, lots: [{ lot_number: "7", size_acres: 1 }] });
    expect(first.ok).toBe(true);
    const again = await direct(org, { parent_parcel_id: parent, lots: [{ lot_number: "8", size_acres: 1 }, { lot_number: "7", size_acres: 2 }] });
    expect(again.ok).toBe(false);
    expect(JSON.stringify(again)).toContain("7");
    expect((await lotsOf(parent)).map((l: any) => l.childLotNumber)).toEqual(["7"]);

    // The route, for the record, writes the duplicate.
    const res = await request(await routeApp(org)).post(`/api/parcels/${parent}/lots`).send({ lots: [{ childLotNumber: "7", sizeAcres: 2 }] });
    expect(res.status).toBe(201);
    expect((await lotsOf(parent)).map((l: any) => l.childLotNumber)).toEqual(["7", "7"]);
  });

  it("a lot number named twice in one ask is refused", async () => {
    const parent = await newParent();
    const out = await direct(org, { parent_parcel_id: parent, lots: [{ lot_number: "3", size_acres: 1 }, { lot_number: "3", size_acres: 1 }] });
    expect(out.ok).toBe(false);
    expect(await lotsOf(parent)).toHaveLength(0);
  });

  it("a plan must be this parcel's, in this account", async () => {
    const parent = await newParent();
    const other = await newParent();
    const plan = async (orgId: number, parentId: number) =>
      (await db.insert(schema.subdivisionPlans).values({ organizationId: orgId, parentParcelId: parentId, name: `SYNTHETIC plan ${tag}` } as any).returning())[0].id as string;
    const mine = await plan(org, parent);
    const otherParcels = await plan(org, other);
    // Another account's plan row naming OUR parcel: only the account check can refuse it.
    const otherAccounts = await plan(otherOrg, parent);

    for (const planId of [otherParcels, otherAccounts, "not-a-uuid"]) {
      const out = await direct(org, { parent_parcel_id: parent, subdivision_plan_id: planId, lots: [{ lot_number: "1", size_acres: 1 }] });
      expect(out.ok, planId).toBe(false);
    }
    expect(await lotsOf(parent)).toHaveLength(0);

    const ok = await direct(org, { parent_parcel_id: parent, subdivision_plan_id: mine, lots: [{ lot_number: "1", size_acres: 1 }] });
    expect(ok.ok).toBe(true);
    expect((await lotsOf(parent))[0].subdivisionPlanId).toBe(mine);
  });

  it("a deleted parent, another account's parcel and a parcel under a redeemable tax position are refused", async () => {
    const deleted = await newParent(org, { status: "deleted" });
    expect((await direct(org, { parent_parcel_id: deleted, lots: [{ lot_number: "1", size_acres: 1 }] })).ok).toBe(false);
    expect(await lotsOf(deleted)).toHaveLength(0);

    const theirs = await newParent(otherOrg);
    expect((await direct(org, { parent_parcel_id: theirs, lots: [{ lot_number: "1", size_acres: 1 }] })).ok).toBe(false);
    expect(await lotsOf(theirs)).toHaveLength(0);

    const held = await newParent();
    await db.insert(schema.taxCertificates).values({
      organizationId: org, state: "OH", county: "Franklin", apn: `SYNTHETIC-${tag}-held`, saleType: "redeemable_deed", saleDate: "2024-06-01",
      purchaseAmountCents: 100_000, redemptionDeadline: "2099-06-01", deadlineSource: "operator_entered", status: "active", propertyId: held,
    } as never);
    const out = await direct(org, { parent_parcel_id: held, lots: [{ lot_number: "1", size_acres: 1 }] });
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).toContain("Splitting the parcel into lots");
    expect(await lotsOf(held)).toHaveLength(0);
  });

  it("a legacy free-text parent land status folds to unknown, as the route folds it", async () => {
    const parent = await newParent(org, { landStatus: "fee-ish" });
    const out = await direct(org, { parent_parcel_id: parent, lots: [{ lot_number: "1", size_acres: 1 }] });
    expect(out.ok).toBe(true);
    expect((await lotsOf(parent))[0].landStatus).toBe("unknown");
  });

  it("malformed asks are refused before anything is written", async () => {
    const parent = await newParent();
    for (const args of [
      { parent_parcel_id: `${parent}.5`, lots: [{ lot_number: "1", size_acres: 1 }] },
      { parent_parcel_id: parent, lots: [] },
      { parent_parcel_id: parent, lots: Array.from({ length: 201 }, (_, i) => ({ lot_number: String(i + 1), size_acres: 1 })) },
      { parent_parcel_id: parent, lots: [{ lot_number: "1", size_acres: 0 }] },
      { parent_parcel_id: parent, lots: [{ lot_number: "", size_acres: 1 }] },
      { parent_parcel_id: parent, lots: [{ lot_number: "1", size_acres: 1, list_price_cents: 10.5 }] },
      { parent_parcel_id: parent, lots: [{ lot_number: "1", size_acres: 1, list_price_cents: -1 }] },
      { parent_parcel_id: parent, lots: "lot 1" },
    ]) {
      const out = await direct(org, args as any);
      expect(out.ok, JSON.stringify(args).slice(0, 120)).toBe(false);
    }
    expect(await lotsOf(parent)).toHaveLength(0);
  });
});
