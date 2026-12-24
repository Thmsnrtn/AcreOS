/**
 * Mobile home / parks MH — the support drill set for bar item (e),
 * deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/mobile-home-support-drills.md. Every leg runs the
 * REAL code the product runs; only the data source is mocked (`db`, keyed by
 * table, with a per-call queue for the per-pad meter reads) and the clock is
 * pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "the water billback says Lot 1 owes $63 — did
 *   Eighty Chains charge my tenant?". The real POST utility-billback/generate
 *   handler bills Lot 1 exactly (42 units × $1.50), refuses Lot 2 by name for
 *   a missing read, leaves the vacant pad unbilled, writes ONLY utility_bills
 *   rows, never a rent charge, and answers posted: false with the
 *   no-charge sentence on the statement.
 *
 *   Drill 2 (stuck moment): "the lot-vs-home split is blank for my
 *   park-owned home". The real GET mobile-home/lot-rent-split handler
 *   refuses the split for a park-owned-home lease that records only a lump
 *   sum, in words that say why, and still counts that pad in the POH mix
 *   (the MH-DEF-2 cure, now through the route rather than the pure engine).
 *
 *   Drill 3 ("Pax told me X"): the support read get_rent_roll_view reads a
 *   park's pads as pads (kind "pad"), counts a never-leased pad as vacant,
 *   and computes occupancy over the pads, so a grounded reply can correct a
 *   chat answer about occupancy. The persona voice defect this drill found
 *   (MH-DEF-3: the voice says Eighty Chains has no in-product billback while the
 *   Units tab now offers one) is filed in the record, not pinned here.
 *
 *   Drill 4 (data-wrong): a meter that reads LOWER than its prior read (a
 *   rollback or a swap) is refused by name instead of billed as negative or
 *   wrapped-around usage; a property from another account is a 404 and
 *   nothing is read or written past that.
 *
 * Fixtures are synthetic (`Lot *` pad labels, org id 190 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const MH = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  inserts: [] as Array<{ table: string; values: unknown }>,
  writes: [] as string[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); MH.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => {
        const q = MH.queues[table];
        const rows = q && q.length > 0 ? q.shift()! : (MH.rows[table] ?? []);
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return chain;
  };
  const insert = (t: any) => {
    const table = getTableName(t);
    MH.writes.push(`insert:${table}`);
    let values: unknown;
    const chain: any = {
      values: (v: unknown) => { values = v; MH.inserts.push({ table, values: v }); return chain; },
      onConflictDoUpdate: () => chain,
      onConflictDoNothing: () => chain,
      returning: () => Promise.resolve([{ id: `${table}-${MH.inserts.length}`, ...(values as object) }]),
      then: (res: any, rej: any) => Promise.resolve(undefined).then(res, rej),
    };
    return chain;
  };
  return {
    db: {
      select: () => read(),
      insert,
      update: () => { MH.writes.push("update"); throw new Error("no update in drills"); },
      delete: () => { MH.writes.push("delete"); throw new Error("no delete in drills"); },
      transaction: async () => { MH.writes.push("transaction"); throw new Error("no transaction in drills"); },
    },
  };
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

const ORG_ID = 190;
const PROPERTY_ID = 1105;

async function call(key: string, body?: unknown) {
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
  await handler({ params: { propertyId: String(PROPERTY_ID) }, body, organization: { id: ORG_ID }, user: { id: "u" } }, res);
  return out;
}

const pad = (id: string, label: string, extra: Record<string, unknown> = {}) => ({
  id, label, organizationId: ORG_ID, propertyId: PROPERTY_ID, kind: "pad", status: "active", squareFeet: null, ...extra,
});

beforeEach(() => {
  MH.rows = {};
  MH.queues = {};
  MH.tables.length = 0;
  MH.inserts.length = 0;
  MH.writes.length = 0;
});

const GENERATE = "POST /api/properties/:propertyId/utility-billback/generate";
const SPLIT = "GET /api/properties/:propertyId/mobile-home/lot-rent-split";

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("MH drill 1 — money moment: a submeter billback is a statement, never a charge", () => {
  // Pads sort by label in the handler, so the meter-read queue is in label order:
  // Lot 1 (two reads), Lot 2 (one read). Lot 3 is vacant and is never read.
  function seedPark() {
    MH.rows = {
      properties: [{ id: PROPERTY_ID }],
      rental_units: [pad("p-2", "Lot 2"), pad("p-1", "Lot 1"), pad("p-3", "Lot 3")],
      rental_leases: [{ unitId: "p-1" }, { unitId: "p-2" }],
    };
    // REWRITTEN 2026-12-20 (founder ruling 7888612269 item 1, the read-period
    // rule): Lot 1's opening read was dated 2026-05-20, before the June period,
    // and the drill billed from it. That was the defect. Both reads are now
    // inside June, and the drill below proves a May opening read is refused.
    MH.queues = {
      meter_reads: [
        [{ reading: "1042", readOn: "2026-06-30" }, { reading: "1000", readOn: "2026-06-01" }],
        [{ reading: "500", readOn: "2026-06-18" }],
      ],
    };
  }
  const JUNE_WATER = { utilityKind: "water", periodStart: "2026-06-01", periodEnd: "2026-06-30", method: "submeter", ratePerUnitCents: 150 };

  it("Lot 1 is billed exactly 42 units × $1.50 = $63.00; Lot 2 is refused by name for a missing read; vacant Lot 3 is not billed", async () => {
    seedPark();
    const out = await call(GENERATE, JUNE_WATER);
    expect(out.status).toBe(200);
    const byLabel = Object.fromEntries((out.body.proposedLines as any[]).map((l) => [l.label, l]));
    expect(byLabel["Lot 1"].allocatedCents).toBe(6_300);
    expect(byLabel["Lot 1"].basisAmount).toBe(42);
    expect(byLabel["Lot 2"].allocatedCents).toBeNull();
    // REWRITTEN 2026-12-20: the refusal now says what is missing, a second read
    // dated inside the period.
    expect(byLabel["Lot 2"].refusedReason).toBe(
      "Needs two meter reads dated inside the billing period (2026-06-01 to 2026-06-30); found 1. " +
        "A read from outside the period is not used. Record the opening and closing reads for this period.",
    );
    expect(byLabel["Lot 3"].vacant).toBe(true);
    expect(byLabel["Lot 3"].allocatedCents).toBeNull();
    expect(out.body.billback.allocatedCents).toBe(6_300);
    expect(out.body.billback.coverageComplete).toBe(false);
  });

  it("it writes ONLY utility_bills rows (one, for the billed pad), never a rent charge, and answers posted: false", async () => {
    seedPark();
    const out = await call(GENERATE, JUNE_WATER);
    expect(out.body.posted).toBe(false);
    expect(out.body.frozenCount).toBe(1);
    expect(MH.writes).toEqual(["insert:utility_bills"]);
    expect(MH.inserts).toHaveLength(1);
    expect(MH.inserts[0].values).toMatchObject({ organizationId: ORG_ID, propertyId: PROPERTY_ID, unitId: "p-1", allocatedCents: 6_300, coverageComplete: false });
    expect(MH.tables).not.toContain("rent_charges");
  });

  it("the statement says in words that nothing was charged and no money moved, and names the partial coverage", async () => {
    seedPark();
    const out = await call(GENERATE, JUNE_WATER);
    const text: string = out.body.statementMarkdown;
    expect(text).toContain("Eighty Chains has not charged anyone and moved no money");
    expect(text).toMatch(/could not be billed/);
  });

  it("an opening read dated BEFORE the period is never used: the pad is refused, not billed from last month's read", async () => {
    // The read-period rule (founder ruling 2026-12-20, #1043 7888612269 item 1).
    seedPark();
    MH.queues = {
      meter_reads: [
        [{ reading: "1042", readOn: "2026-06-19" }, { reading: "1000", readOn: "2026-05-20" }],
        [{ reading: "500", readOn: "2026-06-18" }],
      ],
    };
    const out = await call(GENERATE, JUNE_WATER);
    expect(out.status).toBe(200);
    const byLabel = Object.fromEntries((out.body.proposedLines as any[]).map((l) => [l.label, l]));
    expect(byLabel["Lot 1"].allocatedCents).toBeNull();
    expect(byLabel["Lot 1"].refusedReason).toMatch(/^Needs two meter reads dated inside the billing period \(2026-06-01 to 2026-06-30\); found 1\./);
    expect(out.body.billback.allocatedCents).toBe(0);
    expect(out.body.frozenCount).toBe(0);
    expect(MH.writes).toEqual([]);
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("MH drill 2 — stuck moment: a park-owned home with a lump-sum rent has no split, says why, and still counts as park-owned", () => {
  it("the POH lease recording only a lump sum is refused for figures; the TOH lot with its lot rent is stated; the mix counts both", async () => {
    MH.rows = {
      properties: [{ id: PROPERTY_ID }],
      rental_units: [
        pad("p-1", "Lot 1", { homeOwnership: "park_owned" }),
        pad("p-2", "Lot 2", { homeOwnership: "tenant_owned" }),
        pad("p-3", "Lot 3", { homeOwnership: null }),
      ],
      rental_leases: [{ id: "l-1", unitId: "p-1" }, { id: "l-2", unitId: "p-2" }],
      rent_charges: [{ leaseId: "l-2", rentComponent: "lot", amountCents: 57_500, chargedForMonth: "2026-12" }],
    };
    const out = await call(SPLIT);
    expect(out.status).toBe(200);
    expect(out.body.padCount).toBe(3);
    expect(out.body.leaseCount).toBe(2);
    const s = out.body.summary;
    const lot1 = s.leases.find((l: any) => l.ref === "Lot 1");
    expect(lot1.homeOwnership).toBe("park_owned");
    expect(lot1.totalRentCents).toBeNull();
    expect(lot1.refusedReason).toMatch(/BOTH its lot-rent and home-rent components/);
    const lot2 = s.leases.find((l: any) => l.ref === "Lot 2");
    expect(lot2.lotRentCents).toBe(57_500);
    expect(lot2.homeRentCents).toBeNull();
    expect(lot2.totalRentCents).toBe(57_500);
    expect(s.pohCount).toBe(1);
    expect(s.tohCount).toBe(1);
    expect(s.unclassifiedCount).toBe(0);
    expect(s.splitNotRecordedCount).toBe(1);
    expect(s.parkTotalRentCents).toBe(57_500);
    expect(MH.writes).toEqual([]);
  });

  it("the latest month's component wins when a lease has several months of lot and home charges", async () => {
    MH.rows = {
      properties: [{ id: PROPERTY_ID }],
      rental_units: [pad("p-1", "Lot 1", { homeOwnership: "park_owned" })],
      rental_leases: [{ id: "l-1", unitId: "p-1" }],
      rent_charges: [
        { leaseId: "l-1", rentComponent: "lot", amountCents: 50_000, chargedForMonth: "2026-11" },
        { leaseId: "l-1", rentComponent: "lot", amountCents: 52_500, chargedForMonth: "2026-12" },
        { leaseId: "l-1", rentComponent: "home", amountCents: 40_000, chargedForMonth: "2026-12" },
      ],
    };
    const out = await call(SPLIT);
    const lot1 = out.body.summary.leases[0];
    expect(lot1.lotRentCents).toBe(52_500);
    expect(lot1.homeRentCents).toBe(40_000);
    expect(lot1.totalRentCents).toBe(92_500);
    expect(lot1.refusedReason).toBeNull();
  });

  it("a park-owned home with only its lot rent recorded (no home rent) is still refused, never split against a missing half", async () => {
    MH.rows = {
      properties: [{ id: PROPERTY_ID }],
      rental_units: [pad("p-1", "Lot 1", { homeOwnership: "park_owned" })],
      rental_leases: [{ id: "l-1", unitId: "p-1" }],
      rent_charges: [{ leaseId: "l-1", rentComponent: "lot", amountCents: 52_500, chargedForMonth: "2026-12" }],
    };
    const out = await call(SPLIT);
    const s = out.body.summary;
    const lot1 = s.leases[0];
    expect(lot1.lotRentCents).toBe(52_500);
    expect(lot1.homeRentCents).toBeNull();
    expect(lot1.totalRentCents).toBeNull();
    expect(lot1.refusedReason).toMatch(/BOTH its lot-rent and home-rent components/);
    expect(s.splitNotRecordedCount).toBe(1);
    expect(MH.writes).toEqual([]);
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("MH drill 3 — 'Pax told me X': the support rent-roll read counts pads as pads, and a never-leased pad as vacant", () => {
  it("six pads, one leased: occupancy 1 of 6 (16.7%), each line keeps kind 'pad', and the coverage says an empty roll is never fully occupied", async () => {
    MH.rows = {
      rental_units: ["1", "2", "3", "4", "5", "6"].map((n) => pad(`p-${n}`, `Lot ${n}`)),
      rental_leases: [{ id: "l-1", unitId: "p-1", status: "active", monthlyRentCents: 57_500 }],
      rent_charges: [],
      properties: [{ id: PROPERTY_ID, address: "MH drill park" }],
    };
    const r = (await executeSupportTool("get_rent_roll_view", {}, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.occupancy).toMatchObject({ rentableUnits: 6, occupiedUnits: 1, vacantUnits: 5, occupancyPct: 16.7 });
    expect(r.data.units.map((u: any) => u.kind)).toEqual(["pad", "pad", "pad", "pad", "pad", "pad"]);
    expect(r.data.units.find((u: any) => u.label === "Lot 1").monthlyRentCents).toBe(57_500);
    expect(r.data.coverage).toContain("never as fully paid or fully occupied");
  });

  it("the support resolver can reach that read: get_rent_roll_view is on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_rent_roll_view");
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("MH drill 4 — data-wrong: a meter that runs backwards is refused, and another account's park is a 404", () => {
  it("a current read below the prior read is refused by name as a rollback or swap, never billed", async () => {
    MH.rows = {
      properties: [{ id: PROPERTY_ID }],
      rental_units: [pad("p-1", "Lot 1")],
      rental_leases: [{ unitId: "p-1" }],
    };
    // REWRITTEN 2026-12-20 (read-period rule): both reads are inside June, so
    // the refusal is the rollback, not a read outside the period.
    MH.queues = { meter_reads: [[{ reading: "20", readOn: "2026-06-19" }, { reading: "9990", readOn: "2026-06-02" }]] };
    const out = await call(GENERATE, { utilityKind: "water", periodStart: "2026-06-01", periodEnd: "2026-06-30", method: "submeter", ratePerUnitCents: 150 });
    expect(out.status).toBe(200);
    const line = out.body.proposedLines[0];
    expect(line.allocatedCents).toBeNull();
    expect(line.refusedReason).toMatch(/The read on 2026-06-19 is lower than the read on 2026-06-02 before it \(a meter rollback or swap\)/);
    expect(out.body.billback.allocatedCents).toBe(0);
    expect(out.body.frozenCount).toBe(0);
    expect(MH.writes).toEqual([]);
  });

  it("a property not in this account is a 404 on both routes, and nothing past the property lookup is read or written", async () => {
    MH.rows = { properties: [] };
    const gen = await call(GENERATE, { utilityKind: "water", periodStart: "2026-06-01", periodEnd: "2026-06-30", method: "submeter", ratePerUnitCents: 150 });
    expect(gen.status).toBe(404);
    const split = await call(SPLIT);
    expect(split.status).toBe(404);
    expect(MH.tables).toEqual(["properties", "properties"]);
    expect(MH.writes).toEqual([]);
  });
});
