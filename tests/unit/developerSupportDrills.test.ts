/**
 * Developer — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/developer-support-drills.md. Every leg runs the
 * REAL code the product runs; only the data source is mocked (`db`, keyed by
 * table name with a per-call queue, recording every write), the two decision
 * stores are captured (as subdivisionDecisionRoute.test.ts does) and the
 * clock is pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "Pax says my plat fee is on file, but I never
 *   entered one." The real permit-tracker route instantiates a county
 *   template with no fee on any gate (no platform fee figure), records the
 *   operator's own fee to the cent when they enter it, and refuses a
 *   negative or fractional fee in words, writing nothing.
 *
 *   Drill 2 (stuck moment): "My preliminary plat has been at the county for
 *   weeks." The real checklist read flags a gate in review past the
 *   operator's own expected-return date as stalled, never one with no date
 *   (it withholds rather than assumes), a future date or an approved gate;
 *   marking a gate submitted sets no expected-return date by itself; the
 *   stalled read answers as of today; an unknown template, another account's
 *   parcel and another account's gate are refused.
 *
 *   Drill 3 ("Pax told me X"): "Pax said the county approved my plat." The
 *   support read get_permit_gates_view reports each gate as the operator
 *   recorded it, says AcreOS never files with a county, states its coverage,
 *   never shapes the county contact's name, email or phone, says when a
 *   parcel has no checklist, and refuses an id that is not a parcel or is
 *   another account's.
 *
 *   Drill 4 (data-wrong): the walk's DEV-DEF-1, through its routes. A
 *   developer org's desk decision and its pricing lock both record under the
 *   developer pack with developer authority; a subdivider org's both record
 *   under subdivider; a decision on a child lot is refused naming the parent.
 *
 * Fixtures are synthetic (`DV-*` labels, org id 197 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const D = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  writes: [] as string[],
  inserts: [] as Array<{ table: string; values: any }>,
  updates: [] as Array<{ table: string; set: Record<string, unknown> }>,
  updateReturns: {} as Record<string, unknown[]>,
  scenario: null as null | { id: number },
  underwritten: [] as Array<{ org: number; input: any }>,
  decisions: [] as Array<{ org: number; input: any; scenarioIds: number[] }>,
}));

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); D.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      groupBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => {
        const q = D.queues[table];
        const rows = q && q.length > 0 ? q.shift()! : (D.rows[table] ?? []);
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return chain;
  };
  const writer = {
    insert: (t: any) => {
      const table = getTableName(t);
      D.writes.push(`insert:${table}`);
      return {
        values: (v: any) => {
          D.inserts.push({ table, values: v });
          const rows = (Array.isArray(v) ? v : [v]).map((r: any, i: number) => ({ id: `${table}-${i + 1}`, ...r }));
          const p: any = Promise.resolve(undefined);
          p.returning = async () => rows;
          return p;
        },
      };
    },
    update: (t: any) => {
      const table = getTableName(t);
      D.writes.push(`update:${table}`);
      return {
        set: (set: Record<string, unknown>) => {
          D.updates.push({ table, set });
          const where: any = () => where;
          where.returning = async () => D.updateReturns[table] ?? [];
          where.then = (res: any, rej: any) => Promise.resolve(undefined).then(res, rej);
          return { where: () => where };
        },
      };
    },
    delete: (t: any) => {
      D.writes.push(`delete:${getTableName(t)}`);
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
  return { ...actual, latestScenarioForSubject: async () => D.scenario };
});
vi.mock("../../server/services/decisions/decisionStore", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    recordDecision: async (org: number, input: any, _asOf: Date, scenarioIds: number[]) => {
      D.decisions.push({ org, input, scenarioIds });
      return { id: 900 + D.decisions.length, decidedAt: new Date(0), body: {} };
    },
  };
});
vi.mock("../../server/services/underwriting/verticalDecision", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    // The decision kit itself is pinned by subdivisionDecisionRoute.test.ts;
    // this drill captures what the desk route hands it.
    recordUnderwrittenDecision: async (org: number, input: any) => {
      D.underwritten.push({ org, input });
      return { scenarioId: 1, decisionId: 2, metrics: [] };
    },
  };
});
vi.mock("../../server/services/subdivisionEvents", () => ({ emitPermitGateApproved: () => undefined }));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerPermitTrackerRoutes } from "../../server/routes-permit-tracker";
import { registerSubdivisionDecisionRoutes } from "../../server/routes-subdivision-decision";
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
registerPermitTrackerRoutes(app);
registerSubdivisionDecisionRoutes(app);
registerLotPricingRoutes(app);

const ORG_ID = 197;
const PARENT_ID = 1401;
const LOT_ID = 1402;
const CHECKLIST = "cl-dv-1";

async function call(
  key: string,
  params: Record<string, string>,
  body?: unknown,
  businessType: string | null = "developer",
) {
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
    organization: { id: ORG_ID, onboardingData: { businessType } }, user: { id: "u-dv" },
  }, res);
  return out;
}

const CREATE = "POST /api/parcels/:id/permits";
const LIST = "GET /api/parcels/:id/permits";
const PATCH = "PATCH /api/permit-gates/:gateId";
const STALLED = "GET /api/permits/stalled";
const DECIDE = "POST /api/subdivision/decide";
const LOCK = "POST /api/parcels/:id/pricing-rules/lock";

const parent = { id: PARENT_ID, organizationId: ORG_ID, address: "DV-1 Hollow Rd", county: "Williamson", state: "TN", apn: "DV-APN-1", parentParcelId: null };
const gate = (seq: number, over: Record<string, unknown> = {}) => ({
  id: `gate-${seq}`, organizationId: ORG_ID, checklistId: CHECKLIST, sequence: seq,
  gateKey: `gate_${seq}`, label: `DV gate ${seq}`, status: "not_started",
  submittedAt: null, expectedReturnAt: null, completedAt: null, feeCents: null,
  contactName: null, contactEmail: null, contactPhone: null, referenceNumber: null, notes: null,
  ...over,
});
const checklist = { id: CHECKLIST, organizationId: ORG_ID, parentParcelId: PARENT_ID, countyName: "Williamson", countyState: "TN", templateKey: "tn_williamson_residential_subdivision_v1", title: "DV checklist", completedAt: null, createdAt: new Date("2026-12-01T00:00:00Z") };

const $ = (d: number) => d * 100;
/** The subdivision feasibility golden inputs (subdivisionDecisionRoute.test.ts), wire form. */
const WIRE: Record<string, number | string> = {
  landCostCents: $(100_000), lotCount: 10, grossProceedsCents: $(400_000), absorptionLotsPerMonth: 5,
  wastewater: "septic", gradingCents: $(20_000), roadsCents: $(50_000), waterCents: $(10_000),
  septicCents: $(30_000), stormwaterCents: $(5_000), utilitiesCents: $(15_000), landscapingCents: 0,
  engineeringSurveyCents: $(12_000), legalCents: $(3_000), permittingFeesCents: $(10_000), financingCents: 0,
  marketingCents: $(20_000), contingencyCents: $(5_000), timelineP50Days: 60, timelineP90Days: 90,
  holdingCostMonthlyCents: $(1_000),
};
const decideBody = (over: Record<string, unknown> = {}) => ({
  propertyId: PARENT_ID, inputs: WIRE, kind: "pursue", choice: "Proceed to entitlement",
  rationale: "Margin clears our floor on the stated inputs.", reviewDueAt: "2027-03-01T00:00:00.000Z", ...over,
});
const rules = { id: "rules-dv", organizationId: ORG_ID, parentParcelId: PARENT_ID, name: "DV rules", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 4_000_000, rules: [], lockedGrid: null, lockedAt: null };

const nothingWritten = () => expect(D.writes).toEqual([]);

beforeEach(() => {
  D.rows = {};
  D.queues = {};
  D.tables.length = 0;
  D.writes.length = 0;
  D.inserts.length = 0;
  D.updates.length = 0;
  D.updateReturns = {};
  D.scenario = null;
  D.underwritten.length = 0;
  D.decisions.length = 0;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("DV drill 1 — money moment: a permit fee is the operator's own figure, never a platform one", () => {
  it("instantiating the Williamson template seeds 14 gates with no fee and no expected-return date on any of them", async () => {
    D.rows.properties = [parent];
    const r = await call(CREATE, { id: String(PARENT_ID) }, { templateKey: "tn_williamson_residential_subdivision_v1" });
    expect(r.status).toBe(201);
    const gates = D.inserts.find((i) => i.table === "permit_gates")!.values as any[];
    expect(gates).toHaveLength(14);
    expect(gates.every((g) => g.feeCents === null && g.status === "not_started")).toBe(true);
    expect(gates.some((g) => "expectedReturnAt" in g)).toBe(false);
    expect(gates.map((g) => g.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(r.body.checklist.gates).toHaveLength(14);
  });

  it("the fee the operator enters is recorded to the cent: $1,250.00 is 125000¢", async () => {
    D.rows.permit_gates = [gate(3)];
    D.rows.permit_checklists = [checklist];
    D.updateReturns.permit_gates = [gate(3, { feeCents: 125000 })];
    const r = await call(PATCH, { gateId: "gate-3" }, { feeCents: 125000 });
    expect(r.status).toBe(200);
    const upd = D.updates.find((u) => u.table === "permit_gates")!;
    expect(upd.set.feeCents).toBe(125000);
    expect(r.body.gate.feeCents).toBe(125000);
  });

  it("a negative fee is refused by field, and nothing is written", async () => {
    const r = await call(PATCH, { gateId: "gate-3" }, { feeCents: -500 });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(r.body)).toContain("feeCents");
    nothingWritten();
  });

  it("a fractional cent is refused too: a fee is a whole number of cents", async () => {
    const r = await call(PATCH, { gateId: "gate-3" }, { feeCents: 1250.5 });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("feeCents");
    nothingWritten();
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("DV drill 2 — stuck moment: a gate is stalled only past the operator's own expected-return date", () => {
  it("a gate in review past its expected return (2026-11-15) is stalled; one with no date, a future date or an approved one is not", async () => {
    D.rows.permit_checklists = [checklist];
    D.rows.permit_gates = [
      gate(1, { status: "approved", completedAt: "2026-11-01" }),
      gate(2, { status: "in_review", expectedReturnAt: "2026-11-15" }),
      gate(3, { status: "submitted", submittedAt: "2026-12-01" }),
      gate(4, { status: "in_review", expectedReturnAt: "2027-01-15" }),
      gate(5, { status: "approved", expectedReturnAt: "2026-10-01" }),
      gate(6, { status: "skipped" }),
    ];
    const r = await call(LIST, { id: String(PARENT_ID) });
    expect(r.status).toBe(200);
    expect(r.body.checklists).toHaveLength(1);
    expect(r.body.checklists[0].stalledCount).toBe(1);
    // Approved and skipped gates are the completed ones.
    expect(r.body.checklists[0].completedCount).toBe(3);
  });

  it("marking a gate submitted records the submission and sets no expected-return date by itself", async () => {
    D.rows.permit_gates = [gate(2)];
    D.rows.permit_checklists = [checklist];
    D.updateReturns.permit_gates = [gate(2, { status: "submitted", submittedAt: "2026-12-19" })];
    const r = await call(PATCH, { gateId: "gate-2" }, { status: "submitted", submittedAt: "2026-12-19" });
    expect(r.status).toBe(200);
    const upd = D.updates.find((u) => u.table === "permit_gates")!;
    expect(upd.set).toMatchObject({ status: "submitted", submittedAt: "2026-12-19" });
    expect("expectedReturnAt" in upd.set).toBe(false);
  });

  it("the stalled read answers as of today (2026-12-19), with the count it lists", async () => {
    D.rows.permit_gates = [{ id: "gate-2", gateKey: "gate_2", label: "DV gate 2", status: "in_review", submittedAt: "2026-10-01", expectedReturnAt: "2026-11-15", checklistId: CHECKLIST, contactName: null }];
    const r = await call(STALLED, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ count: 1, asOf: "2026-12-19" });
    expect(r.body.stalled[0]).toMatchObject({ id: "gate-2", expectedReturnAt: "2026-11-15" });
  });

  it("a gate status the tracker does not use is refused by field, and nothing is written", async () => {
    const r = await call(PATCH, { gateId: "gate-2" }, { status: "county_approved" });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toContain("status");
    nothingWritten();
  });

  it("an unknown template is refused by name, and nothing is written", async () => {
    D.rows.properties = [parent];
    const r = await call(CREATE, { id: String(PARENT_ID) }, { templateKey: "tx_travis_residential_subdivision_v1" });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Unknown template tx_travis_residential_subdivision_v1");
    nothingWritten();
  });

  it("another account's parcel is a 404, and no checklist is created", async () => {
    D.rows.properties = [];
    const r = await call(CREATE, { id: String(PARENT_ID) }, { templateKey: "generic_residential_subdivision_v1" });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("NOT_FOUND");
    expect(r.body.message).toContain("couldn't find that Parcel");
    nothingWritten();
  });

  it("another account's gate is a 404: the update matched nothing in this account", async () => {
    D.rows.permit_gates = [];
    D.updateReturns.permit_gates = [];
    const r = await call(PATCH, { gateId: "gate-of-198" }, { status: "approved" });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("NOT_FOUND");
    expect(r.body.message).toContain("couldn't find that Permit gate");
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("DV drill 3 — 'Pax told me X': the support read reports the operator's own record, never a county confirmation", () => {
  const view = (parcel_id: unknown) =>
    executeSupportTool("get_permit_gates_view", { parcel_id }, { id: ORG_ID } as never, undefined, { userId: "u-dv" }) as Promise<any>;

  it("reads each gate as recorded, says AcreOS never files with a county, and states its coverage", async () => {
    D.rows.properties = [parent];
    D.rows.permit_checklists = [checklist];
    D.rows.permit_gates = [
      gate(1, { status: "approved", completedAt: "2026-11-01T00:00:00Z", feeCents: 125000, referenceNumber: "DV-REF-1" }),
      gate(2, { status: "in_review", submittedAt: "2026-10-01", expectedReturnAt: "2026-11-15" }),
    ];
    const out = await view(PARENT_ID);
    expect(out.success).toBe(true);
    expect(out.data.checklistCount).toBe(1);
    const gates = out.data.checklists[0].gates;
    expect(gates[0]).toMatchObject({ sequence: 1, status: "approved", completedAt: "2026-11-01", feeCents: 125000, referenceNumber: "DV-REF-1" });
    expect(gates[1]).toMatchObject({ sequence: 2, status: "in_review", expectedReturnAt: "2026-11-15", feeCents: null });
    expect(out.data.note).toBe(
      "These are the operator's own records of each gate. AcreOS never files with a county; a gate marked submitted or approved reflects what the operator recorded, not a county confirmation.",
    );
    expect(out.data.coverage).toBe(
      "Coverage: the permit checklists and gates recorded for this parcel. It covers only what is recorded in THIS account for this parcel — it does not include anything filed with or held by the county, or another account's records.",
    );
    expect(out.data.checklists[0].county).toBe("Williamson, TN");
  });

  it("never shapes the county contact's name, email or phone, even when they are recorded", async () => {
    D.rows.properties = [parent];
    D.rows.permit_checklists = [checklist];
    D.rows.permit_gates = [gate(1, { contactName: "DV Planner", contactEmail: "planner@example.test", contactPhone: "555-0100" })];
    const out = await view(PARENT_ID);
    const g = out.data.checklists[0].gates[0];
    expect(g).not.toHaveProperty("contactName");
    expect(g).not.toHaveProperty("contactEmail");
    expect(g).not.toHaveProperty("contactPhone");
    expect(JSON.stringify(out)).not.toContain("planner@example.test");
  });

  it("a parcel with no checklist says so, and reads no gates", async () => {
    D.rows.properties = [parent];
    D.rows.permit_checklists = [];
    const out = await view(PARENT_ID);
    expect(out.data.checklistCount).toBe(0);
    expect(out.data.note).toBe("No permit checklist is recorded for this parcel — say so; never describe a permit status that is not recorded.");
    expect(D.tables).not.toContain("permit_gates");
  });

  it("an id that is not a parcel id, and another account's parcel, are refused in plain words", async () => {
    const bad = await view("Lot 4");
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad)).toContain("That is not a parcel id");
    expect(D.tables).toEqual([]);
    D.rows.properties = [];
    const other = await view(PARENT_ID);
    expect(other.success).toBe(false);
    expect(JSON.stringify(other)).toContain("No parcel with that id is in this account");
    expect(D.tables).not.toContain("permit_checklists");
  });

  it("the support resolver can reach that read: get_permit_gates_view is on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_permit_gates_view");
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("DV drill 4 — data-wrong: a developer org's decisions credit the developer pack (DEV-DEF-1, cured)", () => {
  it("the desk decision on a developer org records under 'developer' with the developer authority", async () => {
    D.rows.properties = [parent];
    const r = await call(DECIDE, {}, decideBody());
    expect(r.status).toBe(200);
    expect(D.underwritten).toHaveLength(1);
    expect(D.underwritten[0].input).toMatchObject({
      strategyPackId: "developer",
      authority: "org_member:subdivision_decide_developer",
      engineId: "subdivision_feasibility",
      kind: "pursue",
      subjectId: PARENT_ID,
    });
    expect(D.underwritten[0].input.reviewDueAt.toISOString()).toBe("2027-03-01T00:00:00.000Z");
    // No screen run on file: the decision says so rather than freezing a figure.
    expect(D.underwritten[0].input.assumptions).toEqual([
      expect.objectContaining({ key: "screen_state", value: "not screened" }),
    ]);
  });

  it("the same desk decision on a subdivider org records under 'subdivider'", async () => {
    D.rows.properties = [parent];
    const r = await call(DECIDE, {}, decideBody(), "subdivider");
    expect(r.status).toBe(200);
    expect(D.underwritten[0].input).toMatchObject({ strategyPackId: "subdivider", authority: "org_member:subdivision_decide" });
  });

  it("the pricing lock on a developer org records its price decision under 'developer', citing the parcel's feasibility scenario", async () => {
    D.rows.lot_pricing_rules = [rules];
    D.rows.properties = [{ id: LOT_ID, childLotNumber: "DV-1", sizeAcres: "2", zoning: "R1", dd: null }];
    D.scenario = { id: 77 };
    const r = await call(LOCK, { id: String(PARENT_ID) }, { reviewDueAt: "2027-03-01T00:00:00.000Z" });
    expect(r.status).toBe(200);
    expect(D.decisions).toHaveLength(1);
    expect(D.decisions[0].input).toMatchObject({
      kind: "price",
      strategyPackId: "developer",
      authority: "org_member:lot_pricing_lock_developer",
      subjectId: PARENT_ID,
    });
    expect(D.decisions[0].scenarioIds).toEqual([77]);
  });

  it("the same lock on a subdivider org records under 'subdivider'", async () => {
    D.rows.lot_pricing_rules = [rules];
    D.rows.properties = [{ id: LOT_ID, childLotNumber: "DV-1", sizeAcres: "2", zoning: "R1", dd: null }];
    D.scenario = { id: 77 };
    const r = await call(LOCK, { id: String(PARENT_ID) }, { reviewDueAt: "2027-03-01T00:00:00.000Z" }, "subdivider");
    expect(r.status).toBe(200);
    expect(D.decisions[0].input).toMatchObject({ strategyPackId: "subdivider", authority: "org_member:lot_pricing_lock" });
  });

  it("a decision on a child lot is refused naming the parent, and nothing is recorded", async () => {
    D.queues.properties = [[{ ...parent, id: LOT_ID }], [{ parentParcelId: PARENT_ID }]];
    const r = await call(DECIDE, {}, decideBody({ propertyId: LOT_ID }));
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(
      "Subdivision decisions are recorded on the parent parcel, not a child lot — record this decision on the parent.",
    );
    expect(D.underwritten).toHaveLength(0);
  });

  it("another account's parcel is a 404 on the desk, and nothing is recorded", async () => {
    D.rows.properties = [];
    const r = await call(DECIDE, {}, decideBody());
    expect(r.status).toBe(404);
    expect(D.underwritten).toHaveLength(0);
  });
});
