/**
 * POST /api/creative-finance/decide - the creative_finance vertical's decision
 * desk. FALSIFYING: on pre-slice main the route module does not exist and no
 * decision is ever recorded under the creative_finance pack.
 *
 * Proves:
 *   - the creative_finance_terms scenario is written first, under the
 *     creative_finance pack, and the decision cites it;
 *   - the operator's review date is recorded ("no set date" is an answer; an
 *     unanswered or past date is refused);
 *   - the engine's figures are never accepted from the request, and pack and
 *     engine are literals a body cannot steer;
 *   - every term is recorded as operator-stated on the scenario, the
 *     subject-to facts as unverified;
 *   - the property lookup is org-scoped; another org's property writes nothing;
 *   - the engine's refusals cross the wire as 400s, writing nothing;
 *   - MUTATION CANARY: the real route source, with its engine literal swapped,
 *     earns creative_finance no credit under evidence rule v2, and a hard-coded
 *     "never review" makes the credit ungradeable.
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

const { default: router } = await import("../../server/routes-creative-finance-decision");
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
  a.use("/api/creative-finance", router);
  return a;
}

/** The engine's zero-rate golden terms (creativeFinanceTermsEngine.test.ts). */
const terms = {
  wrapPriceCents: 20_000_000,
  downPaymentCents: 2_000_000,
  wrapRatePct: 0,
  wrapTermMonths: 360,
  balloonMonths: 60,
  subjectToBalanceCents: 14_400_000,
  subjectToPaymentCents: 40_000,
  subjectToRatePct: 0,
  subjectToTermMonths: 360,
};
const body = {
  propertyId: 7,
  terms,
  kind: "finance",
  choice: "Wrap at $200,000 with a 60-month balloon",
  rationale: "The spread over the existing payment holds on the stated terms; review at the balloon horizon.",
  reviewDueAt: new Date(Date.now() + 45 * 86_400_000).toISOString(),
};
const post = (b: unknown) => request(app()).post("/api/creative-finance/decide").send(b as object);

beforeEach(() => {
  h.rows = [{ id: 7, address: "9 Main St", county: "Orange", state: "FL", apn: "1" }];
  h.where = null;
  h.calls = [];
  h.scenarioReq = null;
  h.decisionArgs = null;
});

describe("POST /api/creative-finance/decide", () => {
  it("records the creative_finance_terms scenario, then a creative_finance decision citing it", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scenarioId: 501, decisionId: 901, recordKind: "decision" });
    expect(h.calls).toEqual(["scenario", "decision"]);
    expect(h.scenarioReq).toMatchObject({ engineId: "creative_finance_terms", strategyPackId: "creative_finance", subjectId: 7 });
    expect(h.scenarioReq?.inputs).toEqual(terms);

    const [org, decision, , scenarioIds] = h.decisionArgs as [number, Record<string, unknown>, Date, number[]];
    expect(org).toBe(ORG_ID);
    expect(decision).toMatchObject({ strategyPackId: "creative_finance", kind: "finance", actorRef: USER_ID, subjectId: 7, authority: "org_member:creative_finance_decide" });
    expect(decision.reviewDueAt).toEqual(new Date(body.reviewDueAt));
    expect(scenarioIds).toEqual([501]);
  });

  it("every term is recorded as the operator's statement; the underlying loan's facts as unverified", async () => {
    await post(body);
    const a = (h.scenarioReq?.assumptions ?? []) as Array<{ key: string; origin: string; basis: string; value: number }>;
    expect(a.map((x) => x.key).sort()).toEqual(Object.keys(terms).map((k) => `term_${k}`).sort());
    expect(a.every((x) => x.origin === "user")).toBe(true);
    const sub = a.filter((x) => x.key.startsWith("term_subjectTo"));
    expect(sub).toHaveLength(4);
    expect(sub.every((x) => /not verified/.test(x.basis))).toBe(true);
    expect(a.find((x) => x.key === "term_wrapPriceCents")?.value).toBe(terms.wrapPriceCents);
  });

  it("offer and pass are recordable calls too", async () => {
    for (const kind of ["offer", "pass"] as const) {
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
    ["a missing term", { terms: { ...terms, subjectToRatePct: undefined } }],
    ["a negative term", { terms: { ...terms, wrapPriceCents: -1 } }],
    ["a fractional month count", { terms: { ...terms, balloonMonths: 60.5 } }],
  ])("refuses %s before anything is written", async (_label, patch) => {
    const res = await post({ ...body, ...patch });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(h.calls).toEqual([]);
  });

  it("pack, engine and the engine's figures are not steerable from the body", async () => {
    const res = await post({
      ...body,
      engineId: "note_price_yield",
      strategyPackId: "note_investor",
      inputs: { profit: 1 },
      metrics: [{ id: "profit", value: 999 }],
    });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "creative_finance_terms", strategyPackId: "creative_finance" });
    expect(h.scenarioReq?.inputs).toEqual(terms);
  });

  it("an engine refusal (balloon past the wrap term) is a 400, writing no decision", async () => {
    const { recordScenario } = await import("../../server/services/economics/scenarioStore");
    (recordScenario as any).mockImplementationOnce(async () => {
      throw new ScenarioEngineError("balloonMonths must not exceed wrapTermMonths");
    });
    const res = await post({ ...body, terms: { ...terms, balloonMonths: 400 } });
    expect(res.status).toBe(400);
    expect(h.calls).not.toContain("decision");
  });
});

describe("the kit's ownership guard - unmodified, both directions", () => {
  const kitInput = {
    subjectType: "property" as const,
    subjectId: 7,
    inputs: terms,
    scenarioLabel: "t",
    kind: "finance" as const,
    choice: "c",
    rationale: "a rationale",
    actorRef: USER_ID,
    authority: "org_member:test",
    reviewDueAt: null,
  };

  it("accepts creative_finance_terms under creative_finance", async () => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId: "creative_finance_terms", strategyPackId: "creative_finance" })).resolves.toMatchObject({ decisionId: 901 });
  });

  it.each([
    ["note_price_yield", "creative_finance"],
    ["rental_acquisition", "creative_finance"],
    ["creative_finance_terms", "buy_and_hold"],
    ["creative_finance_terms", "note_investor"],
  ] as const)("refuses %s under %s, writing nothing", async (engineId, strategyPackId) => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId, strategyPackId })).rejects.toBeInstanceOf(ScenarioEngineError);
    expect(h.calls).toEqual([]);
  });
});

describe("mutation canary - evidence rule v2 reads the real route source", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const FILE = "server/routes-creative-finance-decision.ts";
  const src = fs.readFileSync(path.join(ROOT, FILE), "utf8");
  const engines = engineVerticals();
  const credit = (source: string) => {
    const facts = analyzeRouteSource(FILE, source, new Map());
    return creditVerticals([{ file: FILE, facts, reachable: facts.decisions.map(() => true) }], engines);
  };

  it("the unmutated route earns creative_finance decided AND gradeable credit", () => {
    const c = credit(src);
    expect(c.deciding.has("creative_finance")).toBe(true);
    expect(c.gradeable.has("creative_finance")).toBe(true);
  });

  it("citing a non-declaring engine earns creative_finance nothing", () => {
    const mutated = src.replace('"creative_finance_terms"', '"rental_acquisition"');
    expect(mutated).not.toBe(src);
    const c = credit(mutated);
    expect(c.deciding.has("creative_finance")).toBe(false);
  });

  it("a hard-coded 'never review' makes the credit ungradeable", () => {
    const mutated = src.replace("body.reviewDueAt ? new Date(body.reviewDueAt) : null", "null");
    expect(mutated).not.toBe(src);
    const c = credit(mutated);
    expect(c.deciding.has("creative_finance")).toBe(true);
    expect(c.gradeable.has("creative_finance")).toBe(false);
  });
});
