/**
 * Subdivider — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/subdivider-support-drills.md. Every leg runs the
 * REAL code the product runs; only the data source is mocked (`db`, keyed by
 * table name with a per-call queue, recording every write) and the clock is
 * pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "Lot 1 sold for $185,000, so why does AcreOS
 *   say my gain is only $85,000?" The real basis-allocation route splits the
 *   parent's $100,000.00 basis across three equal lots to the cent (the last
 *   lot absorbs the rounding, nothing created or lost), and the real
 *   realize-cogs route books the lot's allocated basis as its cost of goods:
 *   sale $185,000, COGS $100,000, the lot marked sold and its listings
 *   withdrawn.
 *
 *   Drill 2 (stuck moment): "Locking my lot prices fails, then says no
 *   decision was recorded." The real lock route refuses a lock with no
 *   review-date answer and a review date in the past, in words, writing
 *   nothing; with a future date and no feasibility scenario on file it saves
 *   the prices and says plainly that no decision was recorded and why.
 *
 *   Drill 3 ("Pax told me X"): "Pax quoted Lot 2 at the rules price, but I
 *   priced it myself." The support read get_lot_pricing_view returns the
 *   locked grid with the operator's override marked and its own price, and
 *   for an unlocked ruleset it says never to quote an asking price.
 *
 *   Drill 4 (data-wrong): realizing a sale on a lot with no basis
 *   allocation is a 404 that says to allocate first; allocating with no
 *   parent purchase price, or over lots with no acreage, is refused in words;
 *   another account's parcel is a 404. Nothing is written in any of them.
 *
 * Fixtures are synthetic (`SD-*` labels, org id 192 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const S = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  writes: [] as string[],
  inserts: [] as Array<{ table: string; values: unknown }>,
  updates: [] as Array<{ table: string; set: Record<string, unknown> }>,
  withdrawn: [] as Array<[number, number, string]>,
  scenario: null as null | { id: number },
}));

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); S.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      for: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => {
        const q = S.queues[table];
        const rows = q && q.length > 0 ? q.shift()! : (S.rows[table] ?? []);
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return chain;
  };
  const writer = {
    insert: (t: any) => {
      const table = getTableName(t);
      S.writes.push(`insert:${table}`);
      return { values: async (v: unknown) => { S.inserts.push({ table, values: v }); } };
    },
    update: (t: any) => {
      const table = getTableName(t);
      S.writes.push(`update:${table}`);
      return {
        set: (set: Record<string, unknown>) => {
          S.updates.push({ table, set });
          const where: any = () => where;
          where.returning = async () => [{ id: `${table}-updated`, ...set }];
          where.then = (res: any, rej: any) => Promise.resolve(undefined).then(res, rej);
          return { where: () => where };
        },
      };
    },
    delete: (t: any) => {
      S.writes.push(`delete:${getTableName(t)}`);
      return { where: async () => undefined };
    },
  };
  const db = {
    select: () => read(),
    ...writer,
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ select: () => read(), ...writer }),
  };
  return { ...actual, db };
});

vi.mock("../../server/services/economics/scenarioStore", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, latestScenarioForSubject: async () => S.scenario };
});
vi.mock("../../server/services/listingWithdrawal", () => ({
  withdrawListingsForUnheldProperty: async (orgId: number, id: number, why: string) => { S.withdrawn.push([orgId, id, why]); },
}));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerLotBasisRoutes } from "../../server/routes-lot-basis";
import { registerLotPricingRoutes } from "../../server/routes-lot-pricing";
import { executeSupportTool } from "../../server/ai/supportAgent";

type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
const capture = (method: string) => (path: string, ...handlers: unknown[]) => {
  ROUTES[`${method} ${path}`] = handlers[handlers.length - 1] as Handler;
};
const app = {
  get: capture("GET"), post: capture("POST"), put: capture("PUT"),
  patch: capture("PATCH"), delete: capture("DELETE"), use: () => undefined,
} as never;
registerLotBasisRoutes(app);
registerLotPricingRoutes(app);

const ORG_ID = 192;
const PARENT_ID = 1307;
const LOTS = [1308, 1309, 1310];

async function call(key: string, params: Record<string, string>, body?: unknown) {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    send: () => res,
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  };
  const handler = ROUTES[key];
  expect(handler, `route ${key} is not registered`).toBeTypeOf("function");
  await handler({
    params, body, query: {}, headers: {},
    organization: { id: ORG_ID, onboardingData: { businessType: "subdivider" } }, user: { id: "u-sd" },
  }, res);
  return out;
}

const ALLOCATE = "POST /api/parcels/:id/basis-allocation";
const REALIZE = "POST /api/lots/:childId/realize-cogs";
const LOCK = "POST /api/parcels/:id/pricing-rules/lock";

const fixedRules = (extra: Record<string, unknown> = {}) => ({
  id: "rules-1", organizationId: ORG_ID, parentParcelId: PARENT_ID, name: "SD drill rules",
  basePriceSource: "fixed_per_acre", fixedPerAcreCents: 4_000_000, rules: [], lockedGrid: null, lockedAt: null, ...extra,
});
const parcelRow = (over: object = {}) => ({ id: PARENT_ID, organizationId: ORG_ID, purchasePrice: "100000.00", sizeAcres: "3", ...over });
const lotRows = (acres: string | null) => LOTS.map((id, i) => ({ id, apn: `SD-${i}`, childLotNumber: String(i + 1), sizeAcres: acres, status: "owned", purchasePrice: null }));
// 2026-12-31: only a lot marked owned or listed takes a price, so the lots say what they are.
const child = (id: number, n: number, acres: string) => ({ id, childLotNumber: `SD-${n}`, sizeAcres: acres, zoning: "R1", status: "owned", listPrice: null, dd: null });

beforeEach(() => {
  S.rows = {};
  S.queues = {};
  S.tables.length = 0;
  S.writes.length = 0;
  S.inserts.length = 0;
  S.updates.length = 0;
  S.withdrawn.length = 0;
  S.scenario = null;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("SD drill 1 — money moment: a lot's cost of goods is its allocated basis, split from the parent to the cent", () => {
  it("$100,000.00 over three equal lots allocates 3,333,333¢ + 3,333,333¢ + 3,333,334¢: the last lot absorbs the rounding, the sum is the parent basis exactly", async () => {
    S.queues = {
      properties: [
        // The parcel's row is locked, then read; the answer reads it all again.
        [parcelRow()], [parcelRow()], lotRows("1"), [parcelRow()], lotRows("1"),
      ],
    };
    const out = await call(ALLOCATE, { id: String(PARENT_ID) }, { method: "acreage" });
    expect(out.status).toBe(201);
    expect(S.writes).toEqual([...LOTS.map(() => "delete:lot_basis_allocations"), "insert:lot_basis_allocations"]);
    const rows = S.inserts[0].values as Array<{ childParcelId: number; allocatedBasisCents: number; method: string }>;
    expect(rows.map((r) => r.childParcelId)).toEqual(LOTS);
    expect(rows.map((r) => r.allocatedBasisCents)).toEqual([3_333_333, 3_333_333, 3_333_334]);
    expect(rows.reduce((s, r) => s + r.allocatedBasisCents, 0)).toBe(10_000_000);
    expect(rows.every((r) => r.method === "acreage")).toBe(true);
  });

  it("selling lot 1 for $185,000 books COGS = its $100,000 allocation (gain $85,000), marks the lot sold and withdraws its listings", async () => {
    // The route reads the lot before it books the sale: a deleted lot is not sold.
    S.rows = {
      lot_basis_allocations: [{ id: "alloc-1", childParcelId: LOTS[0], organizationId: ORG_ID, method: "acreage", numerator: "1", sharePct: "1", allocatedBasisCents: 10_000_000, realizedAt: null, realizedCogsCents: null, createdAt: new Date() }],
    };
    // The lot, the parcel, its lots; then no lot is newly being sold (the fixture's empty queue).
    S.queues = { properties: [[{ id: LOTS[0], parentParcelId: PARENT_ID }], [parcelRow({ sizeAcres: "1" })], lotRows("1").slice(0, 1), []] };
    const out = await call(REALIZE, { childId: String(LOTS[0]) }, { salePriceCents: 18_500_000, closingDate: "2026-12-18" });
    expect(out.status).toBe(200);
    expect(S.updates[0]).toMatchObject({ table: "lot_basis_allocations", set: { realizedSalePriceCents: 18_500_000, realizedCogsCents: 10_000_000 } });
    expect(out.body.allocation).toMatchObject({ realizedSalePriceCents: 18_500_000, realizedCogsCents: 10_000_000 });
    expect(18_500_000 - out.body.allocation.realizedCogsCents).toBe(8_500_000);
    expect(S.updates[1]).toMatchObject({ table: "properties", set: { status: "sold", soldPrice: "185000" } });
    expect(S.withdrawn).toEqual([[ORG_ID, LOTS[0], "sold"]]);
    expect(S.inserts).toEqual([]);
  });

  it("a lot that is not live (deleted) is not sold: 404, and nothing is written", async () => {
    S.rows = {
      lot_basis_allocations: [{ id: "alloc-1", childParcelId: LOTS[0], organizationId: ORG_ID, allocatedBasisCents: 10_000_000 }],
      properties: [],
    };
    const out = await call(REALIZE, { childId: String(LOTS[0]) }, { salePriceCents: 18_500_000 });
    expect(out.status).toBe(404);
    expect(S.writes).toEqual([]);
    expect(S.withdrawn).toEqual([]);
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("SD drill 2 — stuck moment: the lock refuses an unanswered or past review date, and says when no decision was recorded", () => {
  it("a lock with no review-date answer is refused naming reviewDueAt, and nothing is read or written past the body check", async () => {
    const out = await call(LOCK, { id: String(PARENT_ID) }, {});
    expect(out.status).toBe(422);
    expect(JSON.stringify(out.body)).toContain("reviewDueAt");
    expect(S.tables).toEqual([]);
    expect(S.writes).toEqual([]);
  });

  it("a review date in the past is refused in words, and nothing is written", async () => {
    const out = await call(LOCK, { id: String(PARENT_ID) }, { reviewDueAt: "2026-12-01T00:00:00.000Z" });
    expect(out.status).toBe(422);
    expect(JSON.stringify(out.body)).toContain("A review date must be in the future.");
    expect(S.writes).toEqual([]);
  });

  it("with a future date and no feasibility scenario on file, prices are saved and the answer says no decision was recorded and why", async () => {
    S.rows = {
      lot_pricing_rules: [fixedRules()],
      properties: [child(LOTS[0], 1, "4.5"), child(LOTS[1], 2, "4.5"), child(LOTS[2], 3, "9")],
    };
    const out = await call(LOCK, { id: String(PARENT_ID) }, { reviewDueAt: "2027-03-01T00:00:00.000Z" });
    expect(out.status).toBe(200);
    expect(out.body.lockedGrid.map((r: any) => r.askingPriceCents)).toEqual([18_000_000, 18_000_000, 36_000_000]);
    expect(out.body.decisionRecorded).toBe(false);
    expect(out.body.decisionSnapshotId).toBeNull();
    expect(out.body.reviewDueAt).toBeNull();
    expect(out.body.decisionWhy).toBe(
      "No feasibility scenario is on file for this parcel, so prices were saved and no decision was recorded. " +
      "A decision that cites nothing would have nothing to be graded against — run the feasibility analysis on the parent parcel, then lock again to record one.",
    );
    expect(S.writes).toEqual(["update:lot_pricing_rules", "update:properties", "update:properties", "update:properties"]);
    expect(S.updates.filter((u) => u.table === "properties").map((u) => u.set.listPrice)).toEqual(["180000", "180000", "360000"]);
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("SD drill 3 — 'Pax told me X': the support pricing read keeps the operator's override and never quotes an unlocked price", () => {
  it("the locked grid carries lot 2's override at the operator's own $195,000, marked as an override, beside the rules price", async () => {
    S.queues = { properties: [[{ id: PARENT_ID, address: null, county: "SD drill", state: "TN", apn: null }]] };
    S.rows = {
      lot_pricing_rules: [fixedRules({
        lockedAt: new Date("2026-12-10T15:00:00Z"),
        lockedGrid: [
          { childParcelId: LOTS[0], basePriceCents: 18_000_000, premiumPct: 0, askingPriceCents: 18_000_000, override: false },
          { childParcelId: LOTS[1], basePriceCents: 18_000_000, premiumPct: 0, askingPriceCents: 19_500_000, override: true },
        ],
      })],
    };
    const r = (await executeSupportTool("get_lot_pricing_view", { parcel_id: PARENT_ID }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    const lot2 = r.data.lockedGrid.lots.find((l: any) => l.childParcelId === LOTS[1]);
    expect(lot2).toMatchObject({ basePriceCents: 18_000_000, askingPriceCents: 19_500_000, override: true });
    expect(r.data.lockedGrid.totalAskingCents).toBe(37_500_000);
    expect(r.data.lockedGrid.lockedAt).toBe("2026-12-10T15:00:00.000Z");
    expect(r.data.note).toBe("The locked grid is the operator's frozen asking prices. The ruleset may have been edited since the lock; the grid is what was locked.");
    expect(r.data.coverage).toBe(
      "Coverage: the lot-pricing ruleset and locked grid stored for this parcel. It covers only what is recorded in THIS account for this parcel — " +
      "it does not include anything filed with or held by the county, or another account's records.",
    );
    expect(S.writes).toEqual([]);
  });

  it("another account's parcel is refused, and its pricing rules are never read", async () => {
    S.queues = { properties: [[]] };
    S.rows = { lot_pricing_rules: [fixedRules()] };
    const r = (await executeSupportTool("get_lot_pricing_view", { parcel_id: PARENT_ID }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(false);
    expect(S.tables).not.toContain("lot_pricing_rules");
    expect(S.writes).toEqual([]);
  });

  it("a ruleset with no locked grid says never to quote an asking price that was not locked", async () => {
    S.queues = { properties: [[{ id: PARENT_ID, address: null, county: "SD drill", state: "TN", apn: null }]] };
    S.rows = { lot_pricing_rules: [fixedRules()] };
    const r = (await executeSupportTool("get_lot_pricing_view", { parcel_id: PARENT_ID }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.lockedGrid).toBeNull();
    expect(r.data.note).toBe("A ruleset is recorded but no grid is locked — say so; never quote an asking price that was not locked.");
  });

  it("the support resolver can reach that read: get_lot_pricing_view is on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_lot_pricing_view");
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("SD drill 4 — data-wrong: no basis, no cost; no purchase price or no acreage, no split; another account's parcel is a 404", () => {
  it("realizing a sale on a lot with no basis allocation is a 404 that says to allocate first, and nothing is written", async () => {
    S.rows = { lot_basis_allocations: [] };
    S.queues = { properties: [[{ id: LOTS[0], parentParcelId: PARENT_ID }], [parcelRow()], lotRows("1")] };
    const out = await call(REALIZE, { childId: String(LOTS[0]) }, { salePriceCents: 18_500_000 });
    expect(out.status).toBe(404);
    expect(JSON.stringify(out.body)).toContain("run /basis-allocation first");
    expect(S.writes).toEqual([]);
    expect(S.withdrawn).toEqual([]);
  });

  it("a parent with no purchase price is refused by name; it never allocates a zero or guessed basis", async () => {
    S.queues = { properties: [[parcelRow()], [parcelRow({ purchasePrice: null })], lotRows("1")] };
    const out = await call(ALLOCATE, { id: String(PARENT_ID) }, { method: "acreage" });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("Parent parcel has no purchase_price; cannot allocate basis.");
    expect(S.writes).toEqual([]);
  });

  it("lots with no acreage are refused rather than divided by zero", async () => {
    S.queues = {
      properties: [
        [parcelRow()], [parcelRow()], lotRows(null),
      ],
    };
    const out = await call(ALLOCATE, { id: String(PARENT_ID) }, { method: "acreage" });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("Refusing to divide the basis by zero.");
    expect(S.writes).toEqual([]);
  });

  it("another account's parent parcel is a 404, and no child lot is read and nothing is written", async () => {
    S.queues = { properties: [[], []] };
    const out = await call(ALLOCATE, { id: String(PARENT_ID) }, { method: "acreage" });
    expect(out.status).toBe(404);
    // The parcel is locked, then read, and neither finds it (2026-12-30).
    expect(S.tables).toEqual(["properties", "properties"]);
    expect(S.writes).toEqual([]);
  });
});
