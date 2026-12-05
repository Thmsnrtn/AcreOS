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
import type { SQL } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { analyzeRouteSource, creditVerticals, engineVerticals } from "../support/verticalEvidence";

const ORG_ID = 42;
const USER_ID = "user_owner";

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  where: null as unknown,
  calls: [] as string[],
  scenarioReq: null as Record<string, unknown> | null,
  decisionArgs: null as unknown[] | null,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          h.where = cond;
          return Promise.resolve(h.rows);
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
const inputs = {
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

  it("pack and engine are literals — a body cannot choose them", async () => {
    const res = await post({ ...body, engineId: "note_price_yield", strategyPackId: "note_investor" });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "mobile_home_acquisition", strategyPackId: "mobile_home" });
  });
});

describe("the kit's ownership guard — unmodified, both directions", () => {
  const kitInput = {
    subjectType: "property" as const,
    subjectId: 7,
    inputs,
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
    const merged: Record<string, number | string> = { ...inputs, ...patch } as Record<string, number | string>;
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
