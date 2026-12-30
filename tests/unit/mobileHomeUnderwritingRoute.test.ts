/**
 * POST /api/mobile-home/underwrite — the mobile-home vertical's decision
 * route (Step 0 gap sheet mobile_home.md, work item 3, bar (b)).
 * FALSIFYING: on pre-slice main the route module does not exist and the
 * kit refuses every mobile_home decision.
 *
 * Proves:
 *   - the mobile_home_acquisition scenario is written first, under the
 *     mobile_home pack, and the decision cites it;
 *   - the decision carries the operator's review date (and "no set date"
 *     is an answer, while an unanswered or past date is refused);
 *   - the engine's own refusals cross the wire unchanged: POH pads with
 *     no recorded home rent, no recorded occupancy, no recorded lot
 *     rent, and a loan with no recorded terms are all refused before a
 *     decision is written (the scenario store is mocked, so the engine
 *     refusal is exercised through the kit directly below);
 *   - DESK PARITY with multifamily: the measured op-ex inputs are DERIVED
 *     server-side from the org's property_expenses ledger (the shared
 *     withMeasuredOpEx) — caller-supplied measured values are discarded,
 *     never frozen — on the decision route AND on POST /api/mobile-home/preview;
 *     the one typed expense is the labelled opExBps override, which the
 *     engine applies only when the ledger has no operating rows;
 *   - the property lookup is org-scoped; another org's property writes
 *     nothing;
 *   - pack and engine are literals a body cannot steer;
 *   - the kit's ownership guard, unmodified, accepts
 *     mobile_home_acquisition for mobile_home and refuses every cross
 *     pairing, writing nothing;
 *   - MUTATION CANARY: the real route source, with its engine literal
 *     swapped for a non-declaring engine, earns mobile_home NO credit
 *     under evidence rule v2 — while the unmutated source earns decided
 *     AND gradeable credit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { analyzeRouteSource, creditVerticals, engineVerticals } from "../support/verticalEvidence";

const ORG_ID = 42;
const USER_ID = "user_owner";

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  expenseRows: [] as unknown[],
  selectCount: 0,
  wheres: [] as unknown[],
  where: null as unknown,
  calls: [] as string[],
  scenarioReq: null as Record<string, unknown> | null,
  decisionArgs: null as unknown[] | null,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: (table: Table) => ({
        where: (cond: unknown) => {
          // 2026-12-29: "twelve months ago" is counted in the organization's
          // own time zone, so its row is read too. It is answered by name and
          // left out of the two reads these tests are about.
          if (getTableName(table) === "organizations") return { limit: async () => [{ timezone: "UTC" }] };
          h.where = h.selectCount === 0 ? cond : h.where;
          h.wheres.push(cond);
          h.selectCount += 1;
          // First select is the org-scoped property lookup; the second is
          // the property_expenses ledger read.
          return Promise.resolve(h.selectCount === 1 ? h.rows : h.expenseRows);
        },
      }),
    }),
  },
}));
vi.mock("../../server/services/economics/scenarioStore", () => ({
  recordScenario: vi.fn(async (_org: number, req: Record<string, unknown>) => {
    h.calls.push("scenario");
    h.scenarioReq = req;
    return { id: 501, computedAt: new Date(0), body: { metrics: [], assumptions: [] } };
  }),
}));
vi.mock("../../server/services/decisions/decisionStore", () => ({
  recordDecision: vi.fn(async (...args: unknown[]) => {
    h.calls.push("decision");
    h.decisionArgs = args;
    return { id: 901, decidedAt: new Date(0), body: {} };
  }),
}));

const { default: router } = await import("../../server/routes-mobile-home-underwriting");
const { recordUnderwrittenDecision } = await import("../../server/services/underwriting/verticalDecision");
const { ScenarioEngineError } = await import("../../shared/economics/scenario");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: ORG_ID };
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/mobile-home", router);
  return a;
}

/** The golden recorded-figures fixture (mobileHomeEngine.test.ts). */
const goldenInputs = {
  purchasePriceCents: 50_000_000,
  closingCostsCents: 500_000,
  lotCount: 50,
  occupiedLotCount: 45,
  parkOwnedHomeCount: 10,
  monthlyLotRentCents: 1_800_000,
  monthlyPohHomeRentCents: 350_000,
  utilityRecoveryMonthlyCents: 90_000,
  measuredOpExRowCount: 36,
  measuredOpExMonthsCovered: 12,
  measuredOpExMonthlyCents: 800_000,
  downPaymentPct: 25,
  interestRatePct: 0,
  amortizationYears: 25,
};
/** What the desk actually sends: the operator's inputs, no measured op-ex. */
const {
  measuredOpExRowCount: _r,
  measuredOpExMonthsCovered: _m,
  measuredOpExMonthlyCents: _c,
  ...inputs
} = goldenInputs;
/** Caller copies of the measured inputs — claims the route must discard. */
const CLAIMED = { measuredOpExRowCount: 999, measuredOpExMonthsCovered: 12, measuredOpExMonthlyCents: 1 };
/** Three operating rows over two months, $3,600 total → $300/mo measured. */
const LEDGER = [
  { category: "insurance", amountCents: 120_000, isOperating: true, incurredOn: "2026-10-01" },
  { category: "repairs", amountCents: 120_000, isOperating: true, incurredOn: "2026-11-01" },
  { category: "utilities", amountCents: 120_000, isOperating: true, incurredOn: "2026-11-15" },
  // Non-operating rows never count toward measured op-ex.
  { category: "mortgage_interest", amountCents: 900_000, isOperating: false, incurredOn: "2026-11-01" },
];
const body = {
  propertyId: 7,
  inputs,
  kind: "acquire",
  choice: "Acquire — NOI $172,800/yr at a 34.56% cap rate on the recorded figures",
  rationale: "The recorded pads carry the income; expenses are measured from a full year of records.",
  reviewDueAt: new Date(Date.now() + 45 * 86_400_000).toISOString(),
};
const post = (b: unknown) => request(app()).post("/api/mobile-home/underwrite").send(b as object);

beforeEach(() => {
  h.rows = [{ id: 7, address: "9 Main St", county: "Luna", state: "NM", apn: "1" }];
  h.expenseRows = LEDGER;
  h.selectCount = 0;
  h.wheres = [];
  h.where = null;
  h.calls = [];
  h.scenarioReq = null;
  h.decisionArgs = null;
});

describe("POST /api/mobile-home/underwrite", () => {
  it("records the mobile_home_acquisition scenario, then a mobile_home decision citing it", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scenarioId: 501, decisionId: 901 });
    expect(h.calls).toEqual(["scenario", "decision"]);
    expect(h.scenarioReq).toMatchObject({ engineId: "mobile_home_acquisition", strategyPackId: "mobile_home", subjectId: 7 });

    const [org, decision, , scenarioIds] = h.decisionArgs as [number, Record<string, unknown>, Date, number[]];
    expect(org).toBe(ORG_ID);
    expect(decision).toMatchObject({ strategyPackId: "mobile_home", kind: "acquire", actorRef: USER_ID, subjectId: 7, authority: "org_member:mobile_home_underwrite" });
    expect(decision.reviewDueAt).toEqual(new Date(body.reviewDueAt));
    expect(scenarioIds).toEqual([501]);
  });

  it("offer, hold and pass are recordable calls too", async () => {
    for (const kind of ["offer", "hold", "pass"] as const) {
      const res = await post({ ...body, kind });
      expect(res.status).toBe(200);
      expect((h.decisionArgs as [number, Record<string, unknown>])[1].kind).toBe(kind);
    }
  });

  it("'no set date' (null) is an answer, recorded as null", async () => {
    const res = await post({ ...body, reviewDueAt: null });
    expect(res.status).toBe(200);
    expect((h.decisionArgs as [number, Record<string, unknown>])[1].reviewDueAt).toBeNull();
  });

  it("another org's property is not found, and nothing is written", async () => {
    h.rows = [];
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(h.calls).toEqual([]);
  });

  it("the property lookup binds the caller's org in the SQL itself", async () => {
    await post(body);
    const q = new PgDialect().sqlToQuery(h.where as SQL);
    expect(q.sql).toMatch(/"organization_id" = \$\d/);
    expect(q.params).toEqual(expect.arrayContaining([ORG_ID, 7]));
  });

  it.each([
    ["an unanswered review date", { reviewDueAt: undefined }],
    ["a past review date", { reviewDueAt: new Date(Date.now() - 86_400_000).toISOString() }],
    ["a foreign kind", { kind: "dispose" }],
    ["a rationale too short to grade later", { rationale: "cheap" }],
  ])("refuses %s before anything is written", async (_label, patch) => {
    const res = await post({ ...body, ...patch });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(h.calls).toEqual([]);
  });

  it("derives the measured op-ex inputs from the ledger — the frozen scenario carries them", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(3);
    expect(frozen.measuredOpExMonthsCovered).toBe(2);
    expect(frozen.measuredOpExMonthlyCents).toBe(30_000);
  });

  it("a caller-supplied measured count is a claim and is discarded, never frozen", async () => {
    const res = await post({ ...body, inputs: { ...inputs, ...CLAIMED } });
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(3);
    expect(frozen.measuredOpExMonthsCovered).toBe(2);
    expect(frozen.measuredOpExMonthlyCents).toBe(30_000);
  });

  it("an empty ledger freezes a zero row count and NO monthly figure — even a caller's monthly is discarded", async () => {
    h.expenseRows = [];
    const res = await post({ ...body, inputs: { ...inputs, ...CLAIMED } });
    expect(res.status).toBe(200);
    const frozen = (h.scenarioReq as { inputs: Record<string, unknown> }).inputs;
    expect(frozen.measuredOpExRowCount).toBe(0);
    expect(frozen.measuredOpExMonthsCovered).toBe(0);
    expect("measuredOpExMonthlyCents" in frozen).toBe(false);
  });

  it("the expense read binds the caller's org and the property in the SQL itself", async () => {
    await post(body);
    expect(h.wheres).toHaveLength(2);
    const q = new PgDialect().sqlToQuery(h.wheres[1] as SQL);
    expect(q.sql).toMatch(/"organization_id" = \$\d/);
    expect(q.params).toEqual(expect.arrayContaining([ORG_ID, 7]));
  });

  it("the typed expense ratio is only an override: the ledger wins when it has rows, the ratio applies (labelled) when it has none", async () => {
    const withRatio = { ...inputs, opExBps: 5000 };
    const metric = (r: { body: { metrics: Array<{ id: string; value: number | null }> } }, id: string) =>
      r.body.metrics.find((m) => m.id === id)?.value;
    const sourceOf = (r: { body: { assumptions: Array<{ key: string; origin?: string }> } }) =>
      r.body.assumptions.find((a) => a.key === "operating_expense");
    const preview = (b: unknown) => request(app()).post("/api/mobile-home/preview").send(b as object);

    // Ledger present → measured $300/mo × 12 = $3,600/yr, ratio ignored.
    const measured = await preview({ propertyId: 7, inputs: withRatio });
    expect(metric(measured, "annual_operating_expense")).toBe(360_000);
    expect(sourceOf(measured)).toBeUndefined();

    // Ledger empty → the typed ratio applies and is labelled the operator's own.
    h.expenseRows = [];
    h.selectCount = 0;
    const override = await preview({ propertyId: 7, inputs: withRatio });
    expect(metric(override, "annual_operating_expense")).toBe(13_440_000); // 50% of $22,400 × 12
    expect(sourceOf(override)).toMatchObject({ origin: "user" });

    // Ledger empty and no ratio → no NOI at all (never an assumed expense).
    h.selectCount = 0;
    const none = await preview({ propertyId: 7, inputs });
    expect(metric(none, "annual_noi")).toBeNull();
  });

  it("pack and engine are literals — a body cannot choose them", async () => {
    const res = await post({ ...body, engineId: "note_price_yield", strategyPackId: "note_investor" });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "mobile_home_acquisition", strategyPackId: "mobile_home" });
  });
});

describe("POST /api/mobile-home/preview — the desk-scoped preview seam", () => {
  const preview = (b: unknown) => request(app()).post("/api/mobile-home/preview").send(b as object);

  it("derives measured op-ex server-side and runs the same engine — caller copies discarded", async () => {
    const res = await preview({ propertyId: 7, inputs: { ...inputs, ...CLAIMED } });
    expect(res.status).toBe(200);
    expect(res.body.engineId).toBe("mobile_home_acquisition");
    expect(res.body.inputs.measuredOpExRowCount).toBe(3);
    expect(res.body.inputs.measuredOpExMonthlyCents).toBe(30_000);
    // Income $18,000 + $3,500 + $900 = $22,400/mo; NOI = (22,400 − 300) × 12.
    const noi = (res.body.metrics as Array<{ id: string; value: number | null }>).find((m) => m.id === "annual_noi");
    expect(noi?.value).toBe((2_240_000 - 30_000) * 12); // $265,200/yr; the caller's $0.01 would give ≈ $268,800
    // A preview persists nothing and decides nothing.
    expect(h.calls).toEqual([]);
  });

  it("an empty ledger previews with a zero row count and no monthly figure", async () => {
    h.expenseRows = [];
    const res = await preview({ propertyId: 7, inputs });
    expect(res.status).toBe(200);
    expect(res.body.inputs.measuredOpExRowCount).toBe(0);
    expect("measuredOpExMonthlyCents" in res.body.inputs).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("another org's property is not found, and nothing is read or written", async () => {
    h.rows = [];
    const res = await preview({ propertyId: 7, inputs });
    expect(res.status).toBe(404);
    expect(h.selectCount).toBe(1); // the ledger is never read for a property that is not the org's
    expect(h.calls).toEqual([]);
  });
});

describe("the kit's ownership guard — unmodified, both directions", () => {
  const kitInput = {
    subjectType: "property" as const,
    subjectId: 7,
    inputs: goldenInputs,
    scenarioLabel: "t",
    kind: "acquire" as const,
    choice: "c",
    rationale: "a rationale",
    actorRef: USER_ID,
    authority: "org_member:test",
    reviewDueAt: null,
  };

  it("accepts mobile_home_acquisition under mobile_home", async () => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId: "mobile_home_acquisition", strategyPackId: "mobile_home" })).resolves.toMatchObject({ decisionId: 901 });
  });

  it.each([
    ["note_price_yield", "mobile_home"],
    ["rental_acquisition", "mobile_home"],
    ["mobile_home_acquisition", "buy_and_hold"],
    ["mobile_home_acquisition", "commercial"],
  ] as const)("refuses %s under %s, writing nothing", async (engineId, strategyPackId) => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId, strategyPackId })).rejects.toBeInstanceOf(ScenarioEngineError);
    expect(h.calls).toEqual([]);
  });

  // The engine's own refusals: the route surfaces them as 400s because the
  // real scenario store computes with this same engine before writing.
  // Exercised here through the pure compute path the store uses (the store
  // itself is mocked above), so a refusal here is a refusal at the desk.
  it.each([
    ["POH pads recorded but no recorded home rent", { monthlyPohHomeRentCents: undefined }],
    ["no recorded occupancy", { occupiedLotCount: 0 }],
    ["no recorded lot rent", { monthlyLotRentCents: 0 }],
    ["home rent recorded with no park-owned home", { parkOwnedHomeCount: 0 }],
    ["a loan with no recorded terms", { interestRatePct: undefined, amortizationYears: undefined }],
  ])("the engine refuses %s — the desk inherits the refusal verbatim", async (_label, patch) => {
    const { computeScenario } = await import("../../shared/economics/scenario");
    const { ALL_ENGINES } = await import("../../server/services/economics/engines");
    const merged: Record<string, number | string> = { ...goldenInputs, ...patch } as Record<string, number | string>;
    for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
    expect(() =>
      computeScenario({ subjectType: "property", subjectId: 7, label: "t", engineId: "mobile_home_acquisition", inputs: merged }, ALL_ENGINES),
    ).toThrow(ScenarioEngineError);
  });
});

describe("mutation canary — evidence rule v2 reads the real route source", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const src = fs.readFileSync(path.join(ROOT, "server/routes-mobile-home-underwriting.ts"), "utf8");
  const engines = engineVerticals();
  const credit = (source: string) => {
    const facts = analyzeRouteSource("server/routes-mobile-home-underwriting.ts", source, new Map());
    return creditVerticals(
      [{ file: "server/routes-mobile-home-underwriting.ts", facts, reachable: facts.decisions.map(() => true) }],
      engines,
    );
  };

  it("the unmutated route earns mobile_home decided AND gradeable credit", () => {
    const c = credit(src);
    expect(c.deciding.has("mobile_home")).toBe(true);
    expect(c.gradeable.has("mobile_home")).toBe(true);
  });

  it("citing a non-declaring engine earns mobile_home nothing", () => {
    const mutated = src.replace('"mobile_home_acquisition"', '"rental_acquisition"');
    expect(mutated).not.toBe(src);
    const c = credit(mutated);
    expect(c.deciding.has("mobile_home")).toBe(false);
    expect(c.gradeable.has("mobile_home")).toBe(false);
  });

  it("a hard-coded 'never review' makes the credit ungradeable", () => {
    const mutated = src.replace("body.reviewDueAt ? new Date(body.reviewDueAt) : null", "null");
    expect(mutated).not.toBe(src);
    const c = credit(mutated);
    expect(c.deciding.has("mobile_home")).toBe(true);
    expect(c.gradeable.has("mobile_home")).toBe(false);
  });
});
