/**
 * Short-term rental — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/short-term-rental-support-drills.md. Every leg
 * runs the REAL code the product runs; only the data source is mocked (`db`,
 * keyed by table name with a per-call queue, recording every write and every
 * where-clause; updates and deletes refuse; a transaction runs its callback
 * on the same mock) and the clock is pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "Airbnb paid me $520 for a $600 stay, so why
 *   does Eighty Chains say I made $330?" The real per-stay P&L subtracts the
 *   recorded channel fee, the pass-through cleaning fee and taxes, and the
 *   stay's share of the property's OPERATING expenses (the mortgage interest
 *   row is excluded). The real metrics route measures October from the
 *   recorded stays: a cancelled stay is excluded, a stay crossing the window
 *   counts only its nights inside it, and room revenue leaves out the
 *   pass-through fees.
 *
 *   Drill 2 (stuck moment): "I imported my Airbnb export and some stays are
 *   missing" / "it says the stay is already recorded". The importer accounts
 *   for every row (created, duplicate, skipped with a reason) and never
 *   invents a unit for a listing label it cannot match; the hand writer
 *   refuses a same-stay re-entry in words, and its guard does not count a
 *   cancelled stay, so cancel-and-record-again is the correction it names.
 *
 *   Drill 3 ("Pax told me X"): "Pax said I have no stays recorded." The
 *   support reads get_str_stays_view and get_str_performance_view return the
 *   recorded stays (amounts not recorded read null, never $0; no guest
 *   names) and say when a figure reads low; with nothing recorded the read
 *   says exactly that and that it does not mean there were no guests.
 *
 *   Drill 4 (data-wrong): an unrecorded fee, a property with no measured
 *   operating expense, a property with no rentable unit, a unit that is not
 *   on the property, impossible dates and another account's property each
 *   refuse the figure or the write in words; nothing is guessed.
 *
 * Fixtures are synthetic (`STR-*` labels, org id 194 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const C = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  wheres: [] as Array<{ table: string; where: unknown }>,
  inserts: [] as Array<{ table: string; values: any }>,
  writes: [] as string[],
  conflictDrops: 0,
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); C.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: (w: unknown) => { C.wheres.push({ table, where: w }); return chain; },
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => {
        const q = C.queues[table];
        const rows = q && q.length > 0 ? q.shift()! : (C.rows[table] ?? []);
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return chain;
  };
  const insert = (t: any) => {
    const table = getTableName(t);
    C.writes.push(`insert:${table}`);
    let values: unknown;
    const chain: any = {
      values: (v: unknown) => { values = v; C.inserts.push({ table, values: v }); return chain; },
      onConflictDoUpdate: () => chain,
      onConflictDoNothing: () => chain,
      returning: () => Promise.resolve([{ id: `${table}-${C.inserts.length}`, ...(values as object) }]),
      then: (res: any, rej: any) => Promise.resolve(undefined).then(res, rej),
    };
    return chain;
  };
  const db: any = {
    select: () => read(),
    insert,
    update: () => { C.writes.push("update"); throw new Error("no update in drills"); },
    delete: () => { C.writes.push("delete"); throw new Error("no delete in drills"); },
  };
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
  return { db };
});
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerRentLedgerRoutes } from "../../server/routes-rent-ledger";
import { executeSupportTool } from "../../server/ai/supportAgent";

type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
const capture = (method: string) => (path: string, ...handlers: unknown[]) => {
  ROUTES[`${method} ${path}`] = handlers[handlers.length - 1] as Handler;
};
registerRentLedgerRoutes({
  get: capture("GET"), post: capture("POST"), put: capture("PUT"),
  patch: capture("PATCH"), delete: capture("DELETE"), use: () => undefined,
} as never);

const ORG_ID = 194;
const PROPERTY_ID = 1501;
const UNIT_ID = "3f8a2c61-9d4e-4b7a-8c15-6e2b0d9f7a43";
const STAY_1 = "a4e91c27-5b3d-4f8e-9a62-1c7d3e8b5f90";

async function call(key: string, params: Record<string, string>, body?: unknown, query: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  };
  const handler = ROUTES[key];
  expect(handler, `route ${key} is not registered`).toBeTypeOf("function");
  await handler({ params, body, query, headers: {}, organization: { id: ORG_ID }, user: { id: "u-str" } }, res);
  return out;
}

const PNL = "GET /api/reservations/:id/pnl";
const METRICS = "GET /api/properties/:propertyId/str-metrics";
const RECORD = "POST /api/properties/:propertyId/reservations";
const IMPORT = "POST /api/properties/:propertyId/reservations/import";

const support = (name: string, args: Record<string, unknown>) =>
  executeSupportTool(name, args, { id: ORG_ID, isFounder: false } as never) as Promise<any>;

/** A recorded stay row, as the reservations table returns it. */
const stay = (extra: Record<string, unknown> = {}) => ({
  id: STAY_1, organizationId: ORG_ID, propertyId: PROPERTY_ID, unitId: UNIT_ID, guestName: "STR guest one",
  channel: "airbnb", checkIn: "2026-10-10", checkOut: "2026-10-13", nights: 3, status: "checked_out",
  grossBookingCents: 60_000, channelFeeCents: 9_000, cleaningFeeCents: 8_000, taxesCents: 7_000, payoutCents: 52_000,
  ...extra,
});
/**
 * October's operating spend, plus a September mortgage-interest row the
 * allocation must not touch: neither its amount nor its month (which would
 * stretch the allocation window to 61 nights).
 */
const octoberExpenses = () => [
  { category: "utilities", amountCents: 31_000, isOperating: true, incurredOn: "2026-10-05" },
  { category: "mortgage_interest", amountCents: 50_000, isOperating: false, incurredOn: "2026-09-28" },
];
/** October's stays: one 3-night stay, one cancelled, one crossing into November. */
const octoberStays = () => [
  { checkIn: "2026-10-10", checkOut: "2026-10-13", status: "checked_out", grossBookingCents: 60_000, cleaningFeeCents: 8_000, taxesCents: 7_000 },
  { checkIn: "2026-10-20", checkOut: "2026-10-24", status: "cancelled", grossBookingCents: 80_000, cleaningFeeCents: 8_000, taxesCents: 8_000 },
  { checkIn: "2026-10-30", checkOut: "2026-11-02", status: "booked", grossBookingCents: 30_000, cleaningFeeCents: 0, taxesCents: 0 },
];

const dialect = new PgDialect();
const render = (w: unknown) => dialect.sqlToQuery(w as never);

beforeEach(() => {
  C.rows = {};
  C.queues = {};
  C.tables.length = 0;
  C.wheres.length = 0;
  C.inserts.length = 0;
  C.writes.length = 0;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("STR drill 1 — money moment: a stay's net is its recorded money less its fees and its share of operating cost", () => {
  it("$600 gross less $90 channel fee, $80 cleaning, $70 taxes and $30 of October's operating cost is $330; the mortgage interest is not allocated", async () => {
    C.queues = { reservations: [[stay()]], property_expenses: [octoberExpenses()] };
    const r = await call(PNL, { id: STAY_1 });
    expect(r.status).toBe(200);
    expect(r.body.stayNights).toBe(3);
    // 31,000¢ of operating cost over October's 31 nights × 3 nights = 3,000¢.
    expect(r.body.allocation).toMatchObject({ operatingSumCents: 31_000, operatingRowCount: 1, windowNights: 31, allocatedOperatingExpenseCents: 3_000 });
    expect(r.body.pnl).toMatchObject({
      grossBookingCents: 60_000, channelFeeCents: 9_000, cleaningFeeCents: 8_000, taxesCents: 7_000,
      allocatedOperatingExpenseCents: 3_000, netCents: 33_000, unavailableComponents: [],
    });
    expect(r.body.pnl.lines.map((l: any) => [l.key, l.kind])).toEqual([
      ["gross_booking", "income"], ["channel_fee", "deduction"], ["cleaning_fee", "deduction"],
      ["taxes", "deduction"], ["allocated_operating_expense", "deduction"],
    ]);
    expect(C.writes).toEqual([]);
  });

  it("October measured from the recorded stays: the cancelled stay is out, the crossing stay counts 2 of its 3 nights, and room revenue leaves out cleaning and taxes", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], rental_units: [[{ unitCount: 1 }]], reservations: [octoberStays()] };
    const r = await call(METRICS, { propertyId: String(PROPERTY_ID) }, undefined, { windowStart: "2026-10-01", windowEnd: "2026-11-01" });
    expect(r.status).toBe(200);
    expect(r.body.window).toEqual({ start: "2026-10-01", end: "2026-11-01", nights: 31 });
    expect(r.body.activeUnitCount).toBe(1);
    expect(r.body.availableUnitNights).toBe(31);
    expect(r.body.reservationCount).toBe(3);
    // 3 nights + 2 of 3 = 5 booked; room revenue 45,000 + 20,000 = 65,000.
    expect(r.body.metrics).toEqual({
      bookedNights: 5, availableNights: 31, occupancyBps: 1613, roomRevenueCents: 65_000, adrCents: 13_000, revparCents: 2_097,
    });
    expect(C.writes).toEqual([]);
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("STR drill 2 — stuck moment: every imported row is accounted for, and a re-entered stay is refused in words", () => {
  it("an export of 4 rows reports 2 created, 1 duplicate and 1 skipped with its reason, adding up to 4; an unmatched listing label gets no invented unit", async () => {
    C.queues = {
      properties: [[{ id: PROPERTY_ID }]],
      // Row 1's label matches the unit; row 2's label matches nothing.
      rental_units: [[{ id: UNIT_ID }], []],
      // Same-stay lookups: row 1 new, row 2 new, row 3 already recorded.
      reservations: [[], [], [{ id: "existing-stay" }]],
    };
    const rows = [
      { guestName: "STR guest one", unitLabel: "STR-Cabin", checkIn: "2026-11-06", checkOut: "2026-11-09", grossBookingCents: 54_000, cleaningFeeCents: 8_000, taxesCents: 6_000 },
      { guestName: "STR guest two", unitLabel: "STR-Loft (listing name)", checkIn: "2026-11-12", checkOut: "2026-11-14", grossBookingCents: 36_000 },
      { guestName: "STR guest three", checkIn: "2026-11-20", checkOut: "2026-11-23", grossBookingCents: 51_000 },
      { guestName: "STR guest four", checkIn: "2026-11-28", checkOut: "2026-11-28", grossBookingCents: 20_000 },
    ];
    const r = await call(IMPORT, { propertyId: String(PROPERTY_ID) }, { channel: "airbnb", rows });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      createdCount: 2,
      duplicateCount: 1,
      skippedRows: [{ row: 4, reason: "invalid_dates", message: "check-out is not after check-in, so no stay was recorded for this row." }],
      skippedRowCount: 1,
      rowsSubmitted: 4,
    });
    expect(r.body.createdCount + r.body.duplicateCount + r.body.skippedRowCount).toBe(r.body.rowsSubmitted);
    const written = C.inserts.filter((i) => i.table === "reservations").map((i) => i.values);
    expect(written).toHaveLength(2);
    expect(written[0]).toMatchObject({ unitId: UNIT_ID, channel: "airbnb", nights: 3, status: "booked", grossBookingCents: 54_000 });
    expect(written[1]).toMatchObject({ unitId: null, channel: "airbnb", nights: 2, cleaningFeeCents: null, taxesCents: null });
  });

  it("a stay already recorded (same dates, channel and guest) is refused with the correction named, and nothing is written", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], reservations: [[{ id: STAY_1 }]] };
    const r = await call(RECORD, { propertyId: String(PROPERTY_ID) }, {
      guestName: "STR guest one", channel: "airbnb", checkIn: "2026-10-10", checkOut: "2026-10-13", grossBookingCents: 60_000,
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain(
      "This stay is already recorded on this property (same dates, channel and guest). To correct it, mark it cancelled and record it again.",
    );
    expect(C.writes).toEqual([]);
  });

  it("the same-stay guard counts only live stays, so a cancelled stay does not block recording it again", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], reservations: [[]] };
    const r = await call(RECORD, { propertyId: String(PROPERTY_ID) }, {
      guestName: "STR guest one", channel: "airbnb", checkIn: "2026-10-10", checkOut: "2026-10-13", grossBookingCents: 60_000,
    });
    expect(r.status).toBe(200);
    expect(r.body.reservation).toMatchObject({ nights: 3, status: "booked", channel: "airbnb", guestName: "STR guest one" });
    const guard = C.wheres.find((w) => w.table === "reservations");
    expect(guard, "the same-stay guard did not read reservations").toBeDefined();
    const { params } = render(guard!.where);
    expect(params).toEqual(expect.arrayContaining(["booked", "checked_in", "checked_out"]));
    expect(params).not.toContain("cancelled");
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("STR drill 3 — 'Pax told me X': the support reads return the recorded stays, and say when a figure reads low", () => {
  it("get_str_stays_view lists the recorded stays with unrecorded amounts as null and no guest names", async () => {
    C.queues = {
      properties: [[{ id: PROPERTY_ID }]],
      reservations: [[
        stay({ id: "stay-b", checkIn: "2026-10-30", checkOut: "2026-11-02", status: "booked", grossBookingCents: 30_000, channelFeeCents: null, cleaningFeeCents: 0, taxesCents: 0, payoutCents: null }),
        stay(),
      ]],
    };
    const r = await support("get_str_stays_view", { property_id: PROPERTY_ID });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ propertyId: PROPERTY_ID, totalStays: 2, returned: 2, truncated: false, statusFilter: null });
    expect(r.data.stays[0]).toMatchObject({ stayId: "stay-b", channelFeeCents: null, cleaningFeeCents: 0, payoutCents: null });
    expect(r.data.stays[1]).toMatchObject({ stayId: STAY_1, grossBookingCents: 60_000, nights: 3, checkIn: "2026-10-10" });
    expect(JSON.stringify(r.data)).not.toContain("STR guest");
    expect(r.data.coverage).toContain("An amount shown as null was not recorded — it is not zero. Guest names are not included.");
    expect(r.data.coverage).toContain("Eighty Chains has no live channel sync and suggests no market rate.");
    expect(r.data.statement).toBeUndefined();
    expect(C.writes).toEqual([]);
  });

  it("with no stays recorded, the read says exactly that and that it does not mean there were no guests", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], reservations: [[]] };
    const r = await support("get_str_stays_view", { property_id: PROPERTY_ID });
    expect(r.success).toBe(true);
    expect(r.data.statement).toBe(
      "No stays are recorded on this property in this account. Say exactly that — it does not mean the property has had no guests, only that none were recorded here. Never suggest creating a lease per booking; stays are recorded on the Bookings tab of Rentals.",
    );
  });

  it("get_str_performance_view quotes the same October figures, and a stay with no gross recorded is called out as making them read low", async () => {
    const stays = octoberStays();
    stays.push({ checkIn: "2026-10-15", checkOut: "2026-10-17", status: "checked_out", grossBookingCents: null as never, cleaningFeeCents: null as never, taxesCents: null as never });
    C.queues = { properties: [[{ id: PROPERTY_ID }]], rental_units: [[{ unitCount: 1 }]], reservations: [stays] };
    const r = await support("get_str_performance_view", { property_id: PROPERTY_ID, window_start: "2026-10-01", window_end: "2026-11-01" });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ bookedNights: 7, occupancyBps: 2258, roomRevenueCents: 65_000, stayCountInWindowWithoutGross: 1 });
    expect(r.data.caveats).toContain(
      "1 stay(s) in this window have no gross amount recorded: their nights are counted, but they add no room revenue, so ADR, RevPAR and room revenue read LOW by those stays. Say so whenever you quote them.",
    );
    expect(C.writes).toEqual([]);
  });

  it("another account's property is refused, and no stay is read", async () => {
    C.queues = { properties: [[]] };
    const r = await support("get_str_stays_view", { property_id: PROPERTY_ID });
    expect(r.success).toBe(false);
    expect(r.refusal.what).toBe("No property with that number is in this account");
    expect(C.tables).toEqual(["properties"]);
  });

  it("the support resolver can reach those reads: the stays, performance and decision views are on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    const names = [...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1]);
    expect(names).toEqual(expect.arrayContaining(["get_str_stays_view", "get_str_performance_view", "get_str_underwriting_decision_view"]));
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("STR drill 4 — data-wrong: a figure that would rest on a guess is refused, and a bad write is refused in words", () => {
  it("a stay with no cleaning fee recorded shows that line as unavailable (null, not $0) and refuses the net", async () => {
    C.queues = { reservations: [[stay({ cleaningFeeCents: null })]], property_expenses: [octoberExpenses()] };
    const r = await call(PNL, { id: STAY_1 });
    expect(r.status).toBe(200);
    expect(r.body.pnl.netCents).toBeNull();
    expect(r.body.pnl.unavailableComponents).toEqual(["cleaning_fee"]);
    expect(r.body.pnl.lines.find((l: any) => l.key === "cleaning_fee")).toMatchObject({ amountCents: null, available: false });
  });

  it("a property with no measured operating expense allocates nothing (null, not a guessed ratio) and refuses the net", async () => {
    C.queues = { reservations: [[stay()]], property_expenses: [[{ category: "mortgage_interest", amountCents: 50_000, isOperating: false, incurredOn: "2026-10-01" }]] };
    const r = await call(PNL, { id: STAY_1 });
    expect(r.status).toBe(200);
    expect(r.body.allocation).toMatchObject({ operatingRowCount: 0, allocatedOperatingExpenseCents: null });
    expect(r.body.pnl.netCents).toBeNull();
    expect(r.body.pnl.unavailableComponents).toEqual(["allocated_operating_expense"]);
  });

  it("a property with no rentable unit on record refuses occupancy and RevPAR (null), and the Pax read says why", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], rental_units: [[{ unitCount: 0 }]], reservations: [octoberStays()] };
    const r = await call(METRICS, { propertyId: String(PROPERTY_ID) }, undefined, { windowStart: "2026-10-01", windowEnd: "2026-11-01" });
    expect(r.status).toBe(200);
    expect(r.body.availableUnitNights).toBeNull();
    expect(r.body.metrics).toMatchObject({ occupancyBps: null, revparCents: null, adrCents: 13_000, bookedNights: 5 });

    C.queues = { properties: [[{ id: PROPERTY_ID }]], rental_units: [[{ unitCount: 0 }]], reservations: [octoberStays()] };
    const p = await support("get_str_performance_view", { property_id: PROPERTY_ID, window_start: "2026-10-01", window_end: "2026-11-01" });
    expect(p.data.caveats).toContain(
      "This property has no rentable unit on record, so occupancy and RevPAR cannot be computed (they are null) — say that; the unit is added on the Units tab of Rentals.",
    );
  });

  it("a unit that is not on this property is refused before any stay is checked, and nothing is written", async () => {
    C.queues = { properties: [[{ id: PROPERTY_ID }]], rental_units: [[]] };
    const r = await call(RECORD, { propertyId: String(PROPERTY_ID) }, {
      unitId: UNIT_ID, channel: "direct", checkIn: "2026-12-26", checkOut: "2026-12-29", grossBookingCents: 45_000,
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain("unitId does not belong to this property");
    expect(C.tables).toEqual(["properties", "rental_units"]);
    expect(C.writes).toEqual([]);
  });

  it("a check-out on the check-in day and a window that ends before it starts are refused before any table is read", async () => {
    const a = await call(RECORD, { propertyId: String(PROPERTY_ID) }, { channel: "direct", checkIn: "2026-12-26", checkOut: "2026-12-26" });
    expect(a.status).toBe(400);
    expect(JSON.stringify(a.body)).toContain("checkOut must be after checkIn");
    const b = await call(METRICS, { propertyId: String(PROPERTY_ID) }, undefined, { windowStart: "2026-11-01", windowEnd: "2026-10-01" });
    expect(b.status).toBe(400);
    expect(JSON.stringify(b.body)).toContain("windowEnd must be after windowStart");
    expect(C.tables).toEqual([]);
    expect(C.writes).toEqual([]);
  });

  it("another account's property is a 404 on the writer, and no unit or stay is read", async () => {
    C.queues = { properties: [[]] };
    const r = await call(RECORD, { propertyId: String(PROPERTY_ID) }, { channel: "direct", checkIn: "2026-12-26", checkOut: "2026-12-29" });
    expect(r.status).toBe(404);
    expect(C.tables).toEqual(["properties"]);
    expect(C.writes).toEqual([]);
  });
});
