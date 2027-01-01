/**
 * Commercial — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/commercial-support-drills.md. Every leg runs the
 * REAL code the product runs; only the data source is mocked (`db`, keyed by
 * table name with a per-call queue, recording every write; updates and deletes
 * refuse) and the clock is pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "My tenant says the CAM true-up overbills them
 *   for the mortgage." The real reconciliation route recovers only operating
 *   costs in the categories the pool recovers (the mortgage interest row and
 *   a landscaping row the pool does not list are excluded), applies the
 *   lease's 25% share, labels the billed figure as the landlord's own
 *   statement, and discloses that it rests on 3 of 12 months. A sqft-derived
 *   share is computed from the lease's and the pool's rentable area.
 *
 *   Drill 2 (stuck moment): "The late-fee screen won't give me a fee for my
 *   commercial tenant." The statutory lane refuses a commercial lease in
 *   words and names the contractual lane; the contractual lane proposes the
 *   lease's own $500 flat fee, inside its cap, posting nothing; inside the
 *   grace period it proposes $0; a residential lease is sent back to the
 *   statutory lane.
 *
 *   Drill 3 ("Pax told me X"): "Pax quoted my CAM balance as settled." The
 *   support read get_lease_cam_status_view returns the statement with its
 *   thin-coverage disclosure (3 months of the period) that must be repeated
 *   with its figures, and with no statement says not to quote a balance.
 *
 *   Drill 4 (data-wrong): a lease with no type, a share that cannot be
 *   derived, a lease on another property, a ledger that disagrees with the
 *   stated billed total, another account's pool, and a commercial lease with
 *   no late-fee term are each refused in words, writing nothing.
 *
 * Fixtures are synthetic (`COM-*` labels, org id 193 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const C = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  inserts: [] as Array<{ table: string; values: any }>,
  writes: [] as string[],
}));

vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); C.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      for: () => chain,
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
  const db = {
    select: () => read(),
    insert,
    update: () => { C.writes.push("update"); throw new Error("no update in drills"); },
    delete: () => { C.writes.push("delete"); throw new Error("no delete in drills"); },
    // 2027-01-01: the CAM statement is saved in a transaction that holds its pool. What it writes is recorded as before.
    transaction: async (work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(db),
  };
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

const ORG_ID = 193;
const PROPERTY_ID = 1401;
const POOL_ID = "0b6f2c4e-3a1d-4e8b-9c7f-5d2a1e6b8c03";
const LEASE_A = "6e2d9b14-7c3a-4f51-8e0b-2a9c4d7f1b36";
const LEASE_B = "9a1c5e72-4b8d-4d3f-a6e1-7f2b0c9d4e58";
const CHARGE_ID = "c7e3a915-2d4b-4f6a-8b1c-3e9d5a7f2c41";

async function call(key: string, params: Record<string, string>, body?: unknown) {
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
  await handler({ params, body, query: {}, headers: {}, organization: { id: ORG_ID }, user: { id: "u-com" } }, res);
  return out;
}

const GENERATE = "POST /api/cam-pools/:poolId/reconciliations/generate";
const STATUTORY = "GET /api/rent-charges/:id/late-fee-proposal";
const CONTRACTUAL = "POST /api/rent-charges/:id/commercial-late-fee";

const pool = (extra: Record<string, unknown> = {}) => ({
  id: POOL_ID, organizationId: ORG_ID, propertyId: PROPERTY_ID, poolKind: "cam",
  periodStart: "2026-01-01", periodEnd: "2026-12-31", status: "open",
  recoverableCategories: ["taxes", "insurance", "utilities", "mortgage_interest"],
  totalRentableSqft: 40_000, adminFeeBps: null, grossUpPct: null, ...extra,
});
const lease = (id: string, extra: Record<string, unknown> = {}) => ({
  id, organizationId: ORG_ID, propertyId: PROPERTY_ID, unitId: null, status: "active",
  startDate: "2025-01-01", endDate: "2030-12-31", monthlyRentCents: 1_000_000, rentDueDayOfMonth: 1,
  securityDepositCents: 0, state: "TN",
  leaseType: null, camProRataBps: null, rentableSqft: null, camEstimateMonthlyCents: null, camBaseYearStopCents: null,
  pctRentBreakpointCents: null, pctRentRateBps: null, pctRentFrequency: null,
  lateFeeType: null, lateFeeFlatCents: null, lateFeePctBps: null, lateFeeGraceDays: null, lateFeeMaxCents: null, lateFeePerDayCents: null,
  ...extra,
});
/**
 * Three months of recoverable spend, a mortgage-interest row (not operating)
 * and a landscaping row (operating, but not a category this pool recovers).
 * The pool must recover neither.
 */
const expenses = () => [
  { category: "taxes", amountCents: 4_800_000, isOperating: true, incurredOn: "2026-01-15" },
  { category: "insurance", amountCents: 1_200_000, isOperating: true, incurredOn: "2026-02-10" },
  { category: "utilities", amountCents: 600_000, isOperating: true, incurredOn: "2026-03-05" },
  { category: "mortgage_interest", amountCents: 900_000, isOperating: false, incurredOn: "2026-03-01" },
  { category: "landscaping", amountCents: 250_000, isOperating: true, incurredOn: "2026-02-20" },
];
const charge = (extra: Record<string, unknown> = {}) => ({
  id: CHARGE_ID, organizationId: ORG_ID, leaseId: LEASE_A, chargedForMonth: "2026-11-01", dueDate: "2026-11-01",
  amountCents: 1_000_000, balanceCents: 1_000_000, lateFeeCents: 0, legalPosture: null, chargeType: "rent", ...extra,
});
const lateFeeTerms = { leaseType: "nnn", lateFeeType: "flat", lateFeeFlatCents: 50_000, lateFeeGraceDays: 5, lateFeeMaxCents: 100_000 };

beforeEach(() => {
  C.rows = {};
  C.queues = {};
  C.tables.length = 0;
  C.inserts.length = 0;
  C.writes.length = 0;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("COM drill 1 — money moment: the CAM true-up recovers operating costs only, at the lease's share, with its coverage said", () => {
  it("fixed 25% share: the mortgage interest is excluded, the billed figure is labelled operator-stated, and 3 of 12 months is disclosed", async () => {
    C.queues = {
      cam_expense_pools: [[pool()], [pool()]], // read, then held while the statement is saved
      rental_leases: [[lease(LEASE_A, { leaseType: "nnn", camProRataBps: 2_500 })]],
      property_expenses: [expenses()],
      rent_charges: [[]],
      cam_reconciliations: [[]],
    };
    const out = await call(GENERATE, { poolId: POOL_ID }, { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 });
    expect(out.status).toBe(200);
    expect(C.writes).toEqual(["insert:cam_reconciliations"]);
    const r = C.inserts[0].values;
    expect(r).toMatchObject({
      organizationId: ORG_ID, poolId: POOL_ID, leaseId: LEASE_A,
      poolActualCents: 6_600_000, proRataBpsUsed: 2_500, proRataBasis: "lease_fixed",
      recoverableShareCents: 1_650_000, estimatedBilledCents: 1_500_000, estimatedBilledBasis: "operator_stated",
      deltaCents: 150_000, coverageMonths: 3, coverageComplete: false,
    });
    expect(r.byCategoryCents).toEqual({ taxes: 4_800_000, insurance: 1_200_000, utilities: 600_000 });
    expect(r.statementMarkdown).toContain("Balance due: $1,500.00");
    expect(r.statementMarkdown).toContain("Based on recorded expenses for 3 of 12 months in this period. This is a PARTIAL reconciliation");
    expect(out.body.coverage).toEqual({ months: 3, periodMonths: 12, complete: false });
  });

  it("no fixed share: 5,000 of the pool's 40,000 rentable sqft gives 12.50% of $66,000.00 = $8,250.00", async () => {
    C.queues = {
      cam_expense_pools: [[pool()], [pool()]], // read, then held while the statement is saved
      rental_leases: [[lease(LEASE_B, { leaseType: "nnn", rentableSqft: 5_000 })]],
      property_expenses: [expenses()],
      rent_charges: [[]],
      cam_reconciliations: [[]],
    };
    const out = await call(GENERATE, { poolId: POOL_ID }, { leaseId: LEASE_B, estimatedBilledCents: 600_000 });
    expect(out.status).toBe(200);
    expect(C.inserts[0].values).toMatchObject({
      proRataBpsUsed: 1_250, proRataBasis: "sqft", leasedSqftUsed: 5_000, totalRentableSqftUsed: 40_000,
      recoverableShareCents: 825_000, deltaCents: 225_000,
    });
    expect(C.inserts[0].values.statementMarkdown).toContain("12.50% (5000 of 40000 rentable sqft)");
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("COM drill 2 — stuck moment: a commercial late fee comes from the lease, not the statute, and is only proposed", () => {
  it("the statutory lane refuses a commercial lease (409) and names the contractual lane, before any rule is read", async () => {
    C.queues = { rent_charges: [[charge()]], rental_leases: [[lease(LEASE_A, lateFeeTerms)]] };
    const out = await call(STATUTORY, { id: CHARGE_ID });
    expect(out.status).toBe(409);
    expect(out.body.error).toBe("LATE_FEE_NOT_APPLICABLE_COMMERCIAL");
    expect(out.body.message).toContain("do not bind this commercial lease");
    expect(out.body.message).toContain("POST /api/rent-charges/:id/commercial-late-fee");
    expect(C.tables).toEqual(["rent_charges", "rental_leases"]);
    expect(C.writes).toEqual([]);
  });

  it("the contractual lane proposes the lease's flat $500 at 48 days late, under its $1,000 cap, and posts nothing", async () => {
    C.queues = { rent_charges: [[charge()]], rental_leases: [[lease(LEASE_A, lateFeeTerms)]] };
    const out = await call(CONTRACTUAL, { id: CHARGE_ID }, {});
    expect(out.status).toBe(200);
    expect(out.body.proposal).toEqual({ applicable: true, lateFeeCents: 50_000, basis: "flat", withinGrace: false, cappedByMax: false, refusedReason: null });
    expect(out.body.charge).toMatchObject({ id: CHARGE_ID, balanceCents: 1_000_000, daysLate: 48 });
    expect(C.writes).toEqual([]);
  });

  it("inside the lease's 5-day grace the proposal is $0, marked within grace", async () => {
    C.queues = { rent_charges: [[charge()]], rental_leases: [[lease(LEASE_A, lateFeeTerms)]] };
    const out = await call(CONTRACTUAL, { id: CHARGE_ID }, { asOf: "2026-11-04" });
    expect(out.status).toBe(200);
    expect(out.body.proposal).toMatchObject({ lateFeeCents: 0, withinGrace: true });
    expect(out.body.charge.daysLate).toBe(3);
    expect(C.writes).toEqual([]);
  });

  it("a lease with no commercial terms is sent back to the statutory lane (409), never given a free-form fee", async () => {
    C.queues = { rent_charges: [[charge()]], rental_leases: [[lease(LEASE_A)]] };
    const out = await call(CONTRACTUAL, { id: CHARGE_ID }, {});
    expect(out.status).toBe(409);
    expect(out.body.error).toBe("LATE_FEE_USE_STATUTORY_RESIDENTIAL");
    expect(C.writes).toEqual([]);
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("COM drill 3 — 'Pax told me X': the CAM read carries its thin-coverage disclosure, and never a balance that was not generated", () => {
  const recon = {
    id: "recon-1", organizationId: ORG_ID, poolId: POOL_ID, leaseId: LEASE_A,
    periodStart: "2026-01-01", periodEnd: "2026-12-31", proRataBpsUsed: 2_500, proRataBasis: "lease_fixed",
    poolActualCents: 6_600_000, recoverableShareCents: 1_650_000, estimatedBilledCents: 1_500_000,
    estimatedBilledBasis: "operator_stated", deltaCents: 150_000, coverageMonths: 3, coverageComplete: false,
    generatedAt: new Date("2026-12-12T15:00:00Z"),
  };

  it("a statement built on 3 months says so in words that must travel with its figures", async () => {
    C.queues = { rental_leases: [[lease(LEASE_A, { leaseType: "nnn", camProRataBps: 2_500 })]] };
    C.rows = { cam_expense_pools: [pool()], cam_reconciliations: [recon] };
    const r = (await executeSupportTool("get_lease_cam_status_view", { lease_id: LEASE_A }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.reconciliations[0]).toMatchObject({ deltaCents: 150_000, coverageMonths: 3, coverageComplete: false, estimatedBilledBasis: "operator_stated" });
    expect(r.data.coverageDisclosure).toBe(
      "Thin coverage: the latest CAM statement for this lease rests on recorded expenses for 3 months of its period — " +
      "not the whole period. State that whenever the statement's figures are quoted; a true-up built on partial months can move when the missing months are entered.",
    );
    expect(r.data.coverage).toContain("the lease itself governs any dispute about it, and RangeMeridian does not settle one.");
    expect(C.writes).toEqual([]);
  });

  it("with no statement generated, the read says not to quote a CAM balance", async () => {
    C.queues = { rental_leases: [[lease(LEASE_A, { leaseType: "nnn", camProRataBps: 2_500 })]] };
    C.rows = { cam_expense_pools: [pool()], cam_reconciliations: [] };
    const r = (await executeSupportTool("get_lease_cam_status_view", { lease_id: LEASE_A }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.reconciliations).toEqual([]);
    expect(r.data.coverageDisclosure).toBe(
      "No CAM statement has been generated for this lease in this account — what is shown is the recorded terms and pool definitions only, not a true-up. Say exactly that; do not quote a CAM balance.",
    );
  });

  it("another account's lease is refused, and no pool or statement is read", async () => {
    C.queues = { rental_leases: [[]] };
    C.rows = { cam_expense_pools: [pool()], cam_reconciliations: [recon] };
    const r = (await executeSupportTool("get_lease_cam_status_view", { lease_id: LEASE_A }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(false);
    expect(C.tables).toEqual(["rental_leases"]);
  });

  it("the support resolver can reach that read: get_lease_cam_status_view is on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_lease_cam_status_view");
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("COM drill 4 — data-wrong: a reconciliation or fee that would rest on a guess is refused, and nothing is written", () => {
  const generateWith = async (leaseRow: Record<string, unknown>, body: Record<string, unknown>, ledgerCam: unknown[] = []) => {
    C.queues = {
      cam_expense_pools: [[pool()]],
      rental_leases: [[leaseRow]],
      property_expenses: [expenses()],
      rent_charges: [ledgerCam],
      cam_reconciliations: [[]],
    };
    return call(GENERATE, { poolId: POOL_ID }, body);
  };

  it("a lease with no recorded type is refused: it is never assumed to be net", async () => {
    const out = await generateWith(lease(LEASE_A), { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("This lease's type (NNN, modified gross or gross) is not recorded.");
    expect(C.writes).toEqual([]);
  });

  it("an NNN lease with no fixed share and no rentable area is refused rather than billed a fabricated share", async () => {
    const out = await generateWith(lease(LEASE_A, { leaseType: "nnn" }), { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("Refusing to bill a fabricated share.");
    expect(C.writes).toEqual([]);
  });

  it("a ledger that records $12,000 of CAM charges conflicts with a stated $15,000 and is refused, never silently overridden", async () => {
    const out = await generateWith(
      lease(LEASE_A, { leaseType: "nnn", camProRataBps: 2_500 }),
      { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 },
      [{ amountCents: 1_200_000 }],
    );
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("The ledger records $12,000.00 of CAM charges for this period, but the billed total entered is $15,000.00.");
    expect(C.writes).toEqual([]);
  });

  it("a lease on another property is refused before any expense is read", async () => {
    C.queues = { cam_expense_pools: [[pool()]], rental_leases: [[lease(LEASE_A, { leaseType: "nnn", camProRataBps: 2_500, propertyId: 9999 })]] };
    const out = await call(GENERATE, { poolId: POOL_ID }, { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("This lease is not on the pool's property");
    expect(C.tables).toEqual(["cam_expense_pools", "rental_leases"]);
    expect(C.writes).toEqual([]);
  });

  it("another account's pool is a 404, and no lease is read", async () => {
    C.queues = { cam_expense_pools: [[]] };
    const out = await call(GENERATE, { poolId: POOL_ID }, { leaseId: LEASE_A, estimatedBilledCents: 1_500_000 });
    expect(out.status).toBe(404);
    expect(C.tables).toEqual(["cam_expense_pools"]);
    expect(C.writes).toEqual([]);
  });

  it("a commercial lease with no late-fee term is refused: a fee is never invented", async () => {
    C.queues = { rent_charges: [[charge()]], rental_leases: [[lease(LEASE_A, { leaseType: "nnn" })]] };
    const out = await call(CONTRACTUAL, { id: CHARGE_ID }, {});
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("This lease has no contractual late-fee term set.");
    expect(C.writes).toEqual([]);
  });
});
