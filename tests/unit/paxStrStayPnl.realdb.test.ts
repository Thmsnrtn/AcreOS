/**
 * Pax reads one stay's P&L — short_term_rental bar item (c), the per-stay P&L
 * read (real database).
 *
 *   get_str_stay_pnl (chat) and get_str_stay_pnl_view (support) are the Pax
 *   twins of GET /api/reservations/:id/pnl, the Bookings tab's per-stay P&L.
 *   Proven here, with stays and expenses recorded through the real routes:
 *
 *   - twin: the tool's lines, allocation, nights and net equal the route's,
 *     and chat equals support; the figures are the hand-worked ones;
 *   - an unrecorded fee leaves the net null and is named, never read as zero;
 *   - a property with no operating expense gives no allocation and a null net,
 *     and says so;
 *   - another account's stay, an unknown id and a malformed id are refused,
 *     each with its own reason; another account's expense rows never reach
 *     this account's allocation;
 *   - no guest name leaves the tool, and it writes nothing.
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

useRealDb("paxStrStayPnl");

const tag = `staypnl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const USER = `u-${tag}`;
const GUEST = `SYNTHETIC Guest ${tag}`;

describeReal("get_str_stay_pnl — Pax reads the per-stay P&L the Bookings tab shows (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgRow: any;
  let org = 0;
  let otherOrg = 0;
  let prop = 0;
  let bareProp = 0;
  let otherProp = 0;
  let fullStay = "";
  let noCleaningStay = "";
  let bareStay = "";
  let otherStay = "";
  let n = 0;

  const newProperty = async (orgId: number) =>
    (
      await db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn: `SYNTHETIC-${tag}-${++n}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned" } as any)
        .returning()
    )[0].id as number;

  const app = async (orgId: number) => {
    const { registerRentLedgerRoutes } = await import("../../server/routes-rent-ledger");
    const { registerPropertyExpenseRoutes } = await import("../../server/routes-property-expenses");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Stay P&L", settings: {} };
      req.organizationId = orgId;
      req.user = { id: USER };
      next();
    });
    registerRentLedgerRoutes(a);
    registerPropertyExpenseRoutes(a);
    return a;
  };

  const chat = async (args: Record<string, unknown>) => {
    const { executeTool } = await import("../../server/ai/tools");
    return executeTool("get_str_stay_pnl", { ...args }, orgRow, { userId: USER, origin: "chat" });
  };
  const support = async (args: Record<string, unknown>) => {
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    return executeSupportTool("get_str_stay_pnl_view", { ...args }, orgRow, undefined, { userId: USER } as never);
  };
  const recordStay = async (orgId: number, propertyId: number, body: Record<string, unknown>) => {
    const res = await request(await app(orgId)).post(`/api/properties/${propertyId}/reservations`).send(body);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return (res.body.reservation ?? res.body).id as string;
  };
  const recordExpense = async (orgId: number, propertyId: number, body: Record<string, unknown>) => {
    const res = await request(await app(orgId)).post(`/api/properties/${propertyId}/expenses`).send(body);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };
  const routePnl = async (orgId: number, stayId: string) => request(await app(orgId)).get(`/api/reservations/${stayId}/pnl`);

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    const newOrg = async (t: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `SYNTHETIC stay pnl ${t} ${tag}`, slug: `stay-pnl-${t}-${tag}`, ownerId: `stay-pnl-${t}-${tag}` })
          .returning()
      )[0];
    orgRow = await newOrg("book");
    org = orgRow.id;
    otherOrg = (await newOrg("other")).id;
    await db.insert(schema.teamMembers).values({ organizationId: org, userId: USER, role: "owner", isActive: true } as never);

    prop = await newProperty(org);
    // October: $310.00 of utilities over 31 nights; the mortgage interest is
    // recorded but never operating, so it never reaches a stay.
    await recordExpense(org, prop, { category: "utilities", amountCents: 31_000, incurredOn: "2026-10-15" });
    await recordExpense(org, prop, { category: "mortgage_interest", amountCents: 99_999, incurredOn: "2026-10-01" });
    // Another account's expense row against this account's property id must
    // never be allocated here (no route can write it; the read must still
    // scope by account).
    await db.insert(schema.propertyExpenses).values({
      organizationId: otherOrg, propertyId: prop, category: "repairs", amountCents: 500_000, isOperating: true, incurredOn: "2026-10-10",
    } as never);

    fullStay = await recordStay(org, prop, {
      guestName: GUEST, channel: "airbnb", checkIn: "2026-10-05", checkOut: "2026-10-08",
      grossBookingCents: 60_000, channelFeeCents: 6_000, cleaningFeeCents: 8_000, taxesCents: 4_000,
    });
    noCleaningStay = await recordStay(org, prop, {
      channel: "direct", checkIn: "2026-10-12", checkOut: "2026-10-14",
      grossBookingCents: 40_000, channelFeeCents: 0, taxesCents: 2_000,
    });

    bareProp = await newProperty(org);
    bareStay = await recordStay(org, bareProp, {
      checkIn: "2026-10-01", checkOut: "2026-10-03",
      grossBookingCents: 30_000, channelFeeCents: 3_000, cleaningFeeCents: 5_000, taxesCents: 1_000,
    });

    otherProp = await newProperty(otherOrg);
    await recordExpense(otherOrg, otherProp, { category: "utilities", amountCents: 31_000, incurredOn: "2026-10-15" });
    otherStay = await recordStay(otherOrg, otherProp, {
      checkIn: "2026-10-05", checkOut: "2026-10-08",
      grossBookingCents: 60_000, channelFeeCents: 6_000, cleaningFeeCents: 8_000, taxesCents: 4_000,
    });
  });

  afterAll(async () => {
    const { sql } = drizzle;
    for (const id of [org, otherOrg].filter(Boolean)) {
      // One literal statement per table, so the raw-SQL column gate can read each.
      await db.execute(sql`DELETE FROM notifications WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM reservations WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM property_expenses WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM team_members WHERE organization_id = ${id}`).catch(() => undefined);
    }
    for (const id of [org, otherOrg].filter(Boolean)) {
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("twin: the tool's P&L is the route's P&L, chat equals support, and the figures are the hand-worked ones", async () => {
    const res = await routePnl(org, fullStay);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const r = await chat({ stay_id: fullStay });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const d = r.data as any;
    expect(d.stayId).toBe(fullStay);
    expect(d.propertyId).toBe(prop);
    expect(d.stayNights).toBe(res.body.stayNights);
    expect(d.lines).toEqual(res.body.pnl.lines);
    expect(d.unavailableComponents).toEqual(res.body.pnl.unavailableComponents);
    expect(d.netCents).toBe(res.body.pnl.netCents);
    expect(d.allocatedOperatingExpenseCents).toBe(res.body.pnl.allocatedOperatingExpenseCents);
    expect(d.allocation).toEqual({
      operatingSumCents: res.body.allocation.operatingSumCents,
      operatingRowCount: res.body.allocation.operatingRowCount,
      windowNights: res.body.allocation.windowNights,
      stayNights: res.body.allocation.stayNights,
    });

    // By hand: 3 of October's 31 nights bear 3/31 of $310.00 = $30.00, and the
    // mortgage interest and the other account's repair never enter.
    expect(d.stayNights).toBe(3);
    expect(d.allocation).toEqual({ operatingSumCents: 31_000, operatingRowCount: 1, windowNights: 31, stayNights: 3 });
    expect(d.allocatedOperatingExpenseCents).toBe(3_000);
    expect(d.netCents).toBe(60_000 - 6_000 - 8_000 - 4_000 - 3_000);
    expect(d.caveats).toBeUndefined();
    expect(d.coverage).toMatch(/THIS account/);

    const s = await support({ stay_id: fullStay });
    expect(s.success, JSON.stringify(s)).toBe(true);
    expect(s.data).toEqual(r.data);
  });

  it("an unrecorded cleaning fee leaves the net null and is named — never read as zero", async () => {
    const res = await routePnl(org, noCleaningStay);
    expect(res.status).toBe(200);
    const r = await chat({ stay_id: noCleaningStay });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const d = r.data as any;
    expect(d.netCents).toBeNull();
    expect(d.netCents).toBe(res.body.pnl.netCents);
    expect(d.cleaningFeeCents).toBeNull();
    expect(d.channelFeeCents).toBe(0);
    expect(d.unavailableComponents).toEqual(["cleaning_fee"]);
    expect(d.lines).toEqual(res.body.pnl.lines);
    expect(d.caveats.join(" ")).toMatch(/cleaning fee/i);
    expect(d.caveats.join(" ")).toMatch(/net is null/i);
  });

  it("a property with no operating expense gives no allocation and a null net, and says so", async () => {
    const res = await routePnl(org, bareStay);
    expect(res.status).toBe(200);
    const r = await chat({ stay_id: bareStay });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const d = r.data as any;
    expect(d.propertyId).toBe(bareProp);
    expect(d.allocatedOperatingExpenseCents).toBeNull();
    expect(d.netCents).toBeNull();
    expect(d.unavailableComponents).toEqual(["allocated_operating_expense"]);
    expect(d.lines).toEqual(res.body.pnl.lines);
    expect(d.allocation).toEqual({ operatingSumCents: 0, operatingRowCount: 0, windowNights: null, stayNights: 2 });
    expect(d.caveats.join(" ")).toMatch(/No operating expense is recorded on this property/);
  });

  it("refuses another account's stay, an unknown id and a malformed id, each with its own reason", async () => {
    // The route hides the other account's stay too.
    expect((await routePnl(org, otherStay)).status).toBe(404);
    expect((await routePnl(otherOrg, otherStay)).status).toBe(200);

    for (const id of [otherStay, "00000000-0000-4000-8000-000000000000"]) {
      const r = await chat({ stay_id: id });
      expect(r.success).toBe(false);
      expect(JSON.stringify(r)).toMatch(/No stay with that id is recorded in this account/);
    }
    for (const bad of ["abc", "", 42, null, `${fullStay}x`]) {
      const r = await chat({ stay_id: bad });
      expect(r.success, JSON.stringify(r)).toBe(false);
      expect(JSON.stringify(r)).toMatch(/That is not a stay id/);
    }
    const s = await support({ stay_id: otherStay });
    expect(s.success).toBe(false);
    expect(JSON.stringify(s)).toMatch(/No stay with that id is recorded in this account/);
  });

  it("no guest name leaves the tool, and the read writes nothing", async () => {
    const { sql } = drizzle;
    const count = async () => {
      const a = await db.execute(sql`SELECT count(*)::int AS c FROM reservations WHERE organization_id = ${org}`);
      const b = await db.execute(sql`SELECT count(*)::int AS c FROM property_expenses WHERE organization_id = ${org}`);
      const rows = (x: any) => (x.rows ?? x)[0].c as number;
      return [rows(a), rows(b)];
    };
    const before = await count();
    const r = await chat({ stay_id: fullStay });
    const s = await support({ stay_id: fullStay });
    expect(r.success).toBe(true);
    expect(s.success).toBe(true);
    expect(JSON.stringify(r)).not.toContain(GUEST);
    expect(JSON.stringify(s)).not.toContain(GUEST);
    expect(await count()).toEqual(before);
    expect(before).toEqual([2 + 1, 2]);
  });

  it("is registered as a read: definition, pause-safe, finance door, capability rows and the support variant", async () => {
    const { toolDefinitions } = await import("../../server/ai/tools");
    const { CAPABILITY_ROWS } = await import("../../shared/pax-capabilities");
    const { INTENT_META } = await import("../../server/services/appIntents/intentScopes");
    expect((toolDefinitions as any).get_str_stay_pnl.parameters.required).toEqual(["stay_id"]);
    expect(INTENT_META.get_str_stay_pnl).toEqual({ door: "finance", scope: "financial_read" });
    expect((CAPABILITY_ROWS as any).get_str_stay_pnl).toMatchObject({ group: "looks_and_drafts", approvalRequired: false, pauseSafe: true, receipt: "none" });
    expect((CAPABILITY_ROWS as any).get_str_stay_pnl_view).toMatchObject({ dispatch: "executeSupportTool", approvalRequired: false });
  });
});
