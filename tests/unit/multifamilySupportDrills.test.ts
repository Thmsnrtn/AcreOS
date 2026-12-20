/**
 * Multifamily MF — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/multifamily-support-drills.md. This file pins
 * every leg that can be pinned without a live LLM or a database, through
 * the REAL code the product runs. Only the data source is mocked (`db`, the
 * buyHoldSupportDrills.test.ts chain pattern) and the clock is pinned to
 * 2026-12-19, so the trailing-12 window is 2026-01 through 2026-12:
 *
 *   Drill 1 (money moment): "my tenants paid December rent but I can't see
 *   it, and November's NOI looks wrong". The support read
 *   get_property_performance_view (real paxGetPropertyPerformance → real
 *   t12ForProperty → real buildT12Grid) puts each payment in the month it
 *   was RECEIVED, keeps mortgage interest out of operating expense and NOI,
 *   drops a payment from before the window instead of folding it into
 *   January, and never reads rent charges as income.
 *
 *   Drill 2 (stuck moment): "the seller's rent roll won't import". The real
 *   preview and import handlers refuse a broken roll with the field and row
 *   named (bad state, a lease that ends before it starts, a date that is not
 *   a real day, an empty roll, more than 200 rows), and nothing is written
 *   on any refusal or on a preview. A good roll previews to the MF-DEF-1
 *   cured NOI on the walk's own figures.
 *
 *   Drill 3 ("Pax told me X"): the support read's own words say what the
 *   T-12 is (cash basis, not a seller's pro-forma, no DSCR claim), so a
 *   grounded reply can correct a figure quoted from a prior chat. The
 *   resolver leg (mocked model, real resolver gate) lives in
 *   multifamilySupportDrillsResolver.test.ts.
 *
 *   Drill 4 (data-wrong): a $14,000 typo payment and its void reversal net
 *   October to the $1,400 actually received; a property with nothing
 *   recorded is refused in plain words rather than shown as a row of zeros;
 *   a property with units but no money recorded says there is no T-12 to
 *   report and never estimates one.
 *
 * Fixtures are synthetic (unit labels `MF-*`, amounts chosen for the drill).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";

const root = resolve(__dirname, "../..");
const read = (p: string) => stripComments(readFileSync(resolve(root, p), "utf8"));

const MF = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  tables: [] as string[],
  writes: [] as string[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const make = () => {
    let table = "";
    const chain: any = {
      select: () => chain,
      from: (t: any) => { table = getTableName(t); MF.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => Promise.resolve(MF.rows[table] ?? []).then(res, rej),
      insert: () => { MF.writes.push("insert"); return chain; },
      update: () => { MF.writes.push("update"); return chain; },
      delete: () => { MF.writes.push("delete"); return chain; },
      transaction: async () => { MF.writes.push("transaction"); throw new Error("no transaction in drills"); },
    };
    return chain;
  };
  return { db: make() };
});
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { executeSupportTool } from "../../server/ai/supportAgent";
import { registerRentRollImportRoutes } from "../../server/routes-rent-roll-import";

const SUPPORT_ORG = { id: 160, isFounder: false } as never;
const PROPERTY_ID = 3;

const unit = (id: string, label: string, status = "active", marketRentCents: number | null = null) => ({
  id, organizationId: 160, propertyId: PROPERTY_ID, label, status, marketRentCents,
});
const lease = (id: string, unitId: string) => ({
  id, organizationId: 160, propertyId: PROPERTY_ID, unitId, status: "active",
});
const payment = (receivedAt: string, amountCents: number) => ({ receivedAt, amountCents });
const expense = (incurredOn: string, category: string, amountCents: number, isOperating: boolean) => ({
  incurredOn, category, amountCents, isOperating,
});

const BUILDING = {
  properties: [{ id: PROPERTY_ID }],
  rental_units: [
    unit("u-1", "MF-1"),
    unit("u-2", "MF-2"),
    unit("u-3", "MF-3"),
    unit("u-4", "MF-4", "active", 140_000),
  ],
  rental_leases: [lease("l-1", "u-1"), lease("l-2", "u-2"), lease("l-3", "u-3")],
};

function seed(extra: Record<string, unknown[]>) {
  MF.rows = { ...BUILDING, ...extra } as Record<string, unknown[]>;
}

async function performance() {
  const r = (await executeSupportTool("get_property_performance_view", { property_id: PROPERTY_ID }, SUPPORT_ORG)) as {
    success: boolean;
    data?: any;
    refusal?: { what: string; why: string; unlock: string };
    error?: string;
  };
  return r;
}

beforeEach(() => {
  MF.rows = {};
  MF.tables.length = 0;
  MF.writes.length = 0;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("MF drill 1 — money moment: the T-12 puts rent in the month it arrived and keeps debt out of NOI", () => {
  const NOVEMBER_AND_DECEMBER = {
    rent_payments: [
      payment("2025-12-28", 50_000), // before the window: dropped, never folded into January
      payment("2026-11-03", 50_000),
      payment("2026-11-04", 48_000),
      payment("2026-11-05", 48_500),
      payment("2026-12-05", 50_000),
      payment("2026-12-06", 48_000),
      payment("2026-12-08", 42_000),
    ],
    property_expenses: [
      expense("2026-11-10", "repairs", 30_000, true),
      expense("2026-11-15", "insurance", 20_000, true),
      expense("2026-11-01", "mortgage_interest", 210_000, false),
    ],
  };

  it("December's rent shows in December, the window is twelve months 2026-01 to 2026-12, and the stray 2025 payment is not in January", async () => {
    seed(NOVEMBER_AND_DECEMBER);
    const r = await performance();
    expect(r.success).toBe(true);
    const t12 = r.data.t12;
    expect(t12.basis).toBe("cash");
    expect(t12.months).toHaveLength(12);
    expect(t12.months[0].month).toBe("2026-01");
    expect(t12.months[11].month).toBe("2026-12");
    const dec = t12.months[11];
    expect(dec.incomeCents).toBe(140_000);
    expect(t12.months[0].incomeCents).toBe(0);
    expect(t12.totals.incomeCents).toBe(146_500 + 140_000);
  });

  it("November's operating expense is repairs plus insurance only; the $2,100 mortgage interest never reaches operating expense or NOI", async () => {
    seed(NOVEMBER_AND_DECEMBER);
    const r = await performance();
    const nov = r.data.t12.months[10];
    expect(nov.month).toBe("2026-11");
    expect(nov.incomeCents).toBe(146_500);
    expect(nov.operatingExpenseCents).toBe(50_000);
    expect(nov.byCategoryCents).toEqual({ repairs: 30_000, insurance: 20_000 });
    expect(nov.byCategoryCents.mortgage_interest).toBeUndefined();
    expect(nov.noiCents).toBe(96_500);
    expect(r.data.t12.totals.operatingExpenseCents).toBe(50_000);
    expect(r.data.t12.totals.noiCents).toBe(286_500 - 50_000);
  });

  it("the T-12 is cash basis: rent charges are never read as income (the read never queries rent_charges)", async () => {
    seed({ ...NOVEMBER_AND_DECEMBER, rent_charges: [{ chargedForMonth: "2026-12", amountCents: 999_999 }] });
    const r = await performance();
    expect(MF.tables).not.toContain("rent_charges");
    expect(r.data.t12.totals.incomeCents).toBe(286_500);
  });

  it("occupancy on the same read counts the three leased units of four, with the vacant unit's asking rent", async () => {
    seed(NOVEMBER_AND_DECEMBER);
    const r = await performance();
    const occ = r.data.occupancy;
    expect(occ.measurable).toBe(true);
    expect(occ.rentableUnits).toBe(4);
    expect(occ.occupiedUnits).toBe(3);
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
registerRentRollImportRoutes({
  post: (path: string, ...handlers: unknown[]) => { ROUTES[path] = handlers[handlers.length - 1] as Handler; },
  get: () => undefined,
} as never);

function fakeRes() {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  };
  return { res, out };
}

async function call(path: string, body: unknown) {
  const { res, out } = fakeRes();
  await ROUTES[path]({ params: { id: String(PROPERTY_ID) }, body, organization: { id: 160 }, user: { id: "u" } }, res);
  return out;
}

const PREVIEW = "/api/parcels/:id/rent-roll/preview";
const IMPORT = "/api/parcels/:id/rent-roll/import";

// The walk's own roll shape: six units, four occupied, $5,850 collected,
// $3,000 vacant asking rent, and the asking price the walk used ($850,000).
const WALK_UNITS = [
  { unit: "MF-1", rentCents: 150_000, leaseStart: "2026-01-01" },
  { unit: "MF-2", rentCents: 145_000, leaseStart: "2026-02-01" },
  { unit: "MF-3", rentCents: 145_000, leaseStart: "2026-03-01" },
  { unit: "MF-4", rentCents: 145_000, leaseStart: "2026-04-01" },
  { unit: "MF-5", rentCents: 150_000, isVacant: true },
  { unit: "MF-6", rentCents: 150_000, isVacant: true },
];

const issuePaths = (body: any) => (body.details as Array<{ path: Array<string | number>; message: string }>).map((i) => i.path.join("."));

describe("MF drill 2 — stuck moment: a broken roll is refused with the field and row named, and nothing is written", () => {
  beforeEach(() => {
    MF.rows = { properties: [{ id: PROPERTY_ID, listPrice: "850000.00", marketValue: null }] };
  });

  it("a good roll previews to the MF-DEF-1 cured NOI ($3,510/mo, 4.96% at asking) and writes nothing", async () => {
    const out = await call(PREVIEW, { state: "TX", units: WALK_UNITS });
    expect(out.status).toBe(200);
    expect(out.body.noi.collectedRentMonthlyCents).toBe(585_000);
    expect(out.body.noi.vacancyAdjMonthlyCents).toBe(300_000);
    expect(out.body.noi.opExpenseMonthlyCents).toBe(234_000);
    expect(out.body.noi.opExpenseBasis).toBe("rule_of_thumb");
    expect(out.body.noi.noiMonthlyCents).toBe(351_000);
    expect(out.body.noi.capRateAtAskingPct).toBe(4.96);
    expect(MF.writes).toEqual([]);
  });

  it("a lease that ends before it starts is refused naming units.<row>.leaseEnd, on preview AND import, with nothing written", async () => {
    const units = [...WALK_UNITS.slice(0, 2), { unit: "MF-3", rentCents: 145_000, leaseStart: "2026-06-01", leaseEnd: "2026-05-31" }];
    for (const path of [PREVIEW, IMPORT]) {
      const out = await call(path, { state: "TX", units });
      expect(out.status).toBe(422);
      expect(out.body.error).toBe("VALIDATION_FAILED");
      expect(issuePaths(out.body)).toEqual(["units.2.leaseEnd"]);
      expect(out.body.details[0].message).toContain("before the lease starts");
    }
    expect(MF.writes).toEqual([]);
  });

  it("a date that is not a real day is refused naming its row, not a 500 naming nothing", async () => {
    const out = await call(IMPORT, { state: "TX", units: [{ unit: "MF-1", rentCents: 150_000, leaseStart: "2027-02-30" }] });
    expect(out.status).toBe(422);
    expect(issuePaths(out.body)).toEqual(["units.0.leaseStart"]);
    expect(out.body.details[0].message).toBe("is not a real calendar date");
    expect(MF.writes).toEqual([]);
  });

  it("a bad state, an empty roll and a 201-row roll are each refused naming the field; nothing is written", async () => {
    const badState = await call(IMPORT, { state: "Texas", units: WALK_UNITS });
    expect(badState.status).toBe(422);
    expect(issuePaths(badState.body)).toEqual(["state"]);

    const empty = await call(IMPORT, { state: "TX", units: [] });
    expect(empty.status).toBe(422);
    expect(issuePaths(empty.body)).toEqual(["units"]);

    const tooMany = Array.from({ length: 201 }, (_, i) => ({ unit: `MF-${i + 1}`, rentCents: 100_000 }));
    const big = await call(IMPORT, { state: "TX", units: tooMany });
    expect(big.status).toBe(422);
    expect(issuePaths(big.body)).toEqual(["units"]);

    expect(MF.writes).toEqual([]);
  });

  it("a roll for a parcel not in this account is refused as not found, and nothing is written", async () => {
    MF.rows = { properties: [] };
    const out = await call(PREVIEW, { state: "TX", units: WALK_UNITS });
    expect(out.status).toBe(404);
    expect(MF.writes).toEqual([]);
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("MF drill 3 — 'Pax told me X': the read's own words say what the T-12 is, so a grounded reply can correct a quoted figure", () => {
  it("the coverage says cash basis, not a seller's pro-forma, and no DSCR claim, and limits itself to this account", async () => {
    seed({ rent_payments: [payment("2026-12-05", 50_000)], property_expenses: [] });
    const r = await performance();
    expect(r.success).toBe(true);
    const coverage: string = r.data.coverage;
    expect(coverage).toContain("The T-12 is cash basis (rent received, expenses spent), not a seller's pro-forma, and carries no DSCR claim.");
    expect(coverage).toContain("it does not include properties or tenants managed in another system");
  });

  it("the read is on the support resolver's subset and the resolver is told to ground T-12 answers in it and never estimate", () => {
    const resolverSrc = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(resolverSrc);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    const names = [...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1]);
    expect(names).toContain("get_property_performance_view");
    expect(names).toContain("get_rent_roll_view");
    expect(resolverSrc).toMatch(/get_property_performance_view\s+for one property's recorded occupancy and cash-basis T-12/);
    expect(resolverSrc).toMatch(/never estimate/);
  });

  it("the support variant is read-only: the support switch dispatches it to the read and nothing in its case writes", () => {
    const src = read("server/ai/supportAgent.ts");
    const start = src.indexOf('case "get_property_performance_view"');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("case ", start + 10));
    expect(body).toContain("paxGetPropertyPerformance");
    expect(body).not.toMatch(/record|insert|update\(|generate/i);
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("MF drill 4 — data-wrong: a voided typo nets out, and an empty record is said to be empty", () => {
  it("a $14,000 typo and its void reversal (same day, negative) net October to the $1,400 actually received", async () => {
    seed({
      rent_payments: [
        payment("2026-10-02", 1_400_000), // the typo
        payment("2026-10-02", -1_400_000), // its void reversal (operation_key void:<id>)
        payment("2026-10-02", 140_000), // the payment as actually received
      ],
      property_expenses: [],
    });
    const r = await performance();
    const oct = r.data.t12.months[9];
    expect(oct.month).toBe("2026-10");
    expect(oct.incomeCents).toBe(140_000);
    expect(r.data.t12.totals.incomeCents).toBe(140_000);
  });

  it("a property with no units and no money recorded is refused in plain words, never shown as a row of zeros", async () => {
    MF.rows = { properties: [{ id: PROPERTY_ID }], rental_units: [], rental_leases: [], rent_payments: [], property_expenses: [] };
    const r = await performance();
    expect(r.success).toBe(false);
    expect(r.refusal?.what).toBe("Nothing is recorded for this property that occupancy or a T-12 can be read from");
    expect(r.refusal?.unlock).toContain("import a rent roll");
  });

  it("units but no money recorded: occupancy is read, the T-12 is null, and the statement forbids estimating one", async () => {
    seed({ rent_payments: [], property_expenses: [] });
    const r = await performance();
    expect(r.success).toBe(true);
    expect(r.data.t12).toBeNull();
    expect(r.data.statement).toContain("there is no T-12 to report");
    expect(r.data.statement).toContain("never estimate one");
  });

  it("a property number from another account is refused before any rental row is read", async () => {
    MF.rows = { properties: [] };
    const r = await performance();
    expect(r.success).toBe(false);
    expect(r.refusal?.what).toBe("No property with that number is in this account");
    expect(MF.tables).toEqual(["properties"]);
  });
});
