/**
 * POST /api/agent-investor/own-book/decide — the agent_investor vertical's
 * gradeable decision route. FALSIFYING: on pre-slice main the route module
 * does not exist and `agent_own_book_valuation` is registered but referenced
 * by nothing.
 *
 * Proves:
 *   - the agent_own_book_valuation scenario is written first, under the
 *     agent_investor pack, and the decision cites it, with the operator's
 *     review date ("no set date" is an answer; an unanswered or past date is
 *     refused);
 *   - the engine's own refusals cross the wire as 400 (no evidence, no ask);
 *   - tenancy: another org's property, and a deal that is not this org's or
 *     not on this property, write nothing;
 *   - OWN BOOK ONLY: a client-book or untagged deal is refused, an
 *     `own_investment` deal is accepted;
 *   - pack and engine are literals a body cannot steer;
 *   - the route is mounted, and nothing in it reaches a feed, a payout, a
 *     disclosure or a signing path;
 *   - MUTATION CANARIES on the real route source (evidence rule v2): the
 *     unmutated source earns agent_investor decided AND gradeable credit;
 *     swapping the engine literal earns none; hard-nulling the review date
 *     keeps the credit but makes it ungradeable.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { analyzeRouteSource, creditVerticals, engineVerticals } from "../support/verticalEvidence";
import { stripComments } from "../helpers/stripComments";

const ORG_ID = 42;
const USER_ID = "user_owner";
const ROUTE = "server/routes-agent-own-book-decision.ts";

const h = vi.hoisted(() => ({
  /** One entry per db.select() in call order: the property lookup, then the deal lookup. */
  selects: [] as unknown[][],
  calls: [] as string[],
  scenarioReq: null as Record<string, unknown> | null,
  decisionArgs: null as unknown[] | null,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(h.selects.shift() ?? []),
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

const { default: router } = await import("../../server/routes-agent-own-book-decision");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: ORG_ID };
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/agent-investor", router);
  return a;
}

const inputs = {
  compCount: 3,
  comp1SalePriceCents: 30_000_000,
  comp2SalePriceCents: 31_000_000,
  comp3SalePriceCents: 32_000_000,
  askingPriceCents: 25_500_000,
  targetMarginPct: 15,
  rehabEstimateCents: 1_500_000,
  closingCostCents: 500_000,
};
const body = {
  propertyId: 7,
  inputs,
  kind: "offer",
  choice: "Offer $255,000 on my own book",
  rationale: "Three comps I selected median at $310k; the ask clears my 15% margin after rehab.",
  reviewDueAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
};
const post = (b: unknown) => request(app()).post("/api/agent-investor/own-book/decide").send(b as object);
const property = [{ id: 7, address: "900 Cherry Ln", county: "Wake", state: "NC", apn: "1" }];

beforeEach(() => {
  h.selects = [property];
  h.calls = [];
  h.scenarioReq = null;
  h.decisionArgs = null;
});

describe("POST /api/agent-investor/own-book/decide", () => {
  it("records the agent_own_book_valuation scenario, then an agent_investor decision citing it", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scenarioId: 501, decisionId: 901, recordKind: "decision" });
    expect(h.calls).toEqual(["scenario", "decision"]);
    expect(h.scenarioReq).toMatchObject({ engineId: "agent_own_book_valuation", strategyPackId: "agent_investor", subjectId: 7 });

    const [org, decision, , scenarioIds] = h.decisionArgs as [number, Record<string, unknown>, Date, number[]];
    expect(org).toBe(ORG_ID);
    expect(decision).toMatchObject({ strategyPackId: "agent_investor", kind: "offer", actorRef: USER_ID, subjectId: 7, authority: "org_member:agent_own_book_decide" });
    expect(decision.reviewDueAt).toEqual(new Date(body.reviewDueAt));
    expect(scenarioIds).toEqual([501]);
  });

  it("'no set date' (null) is an answer; a missing or past review date is refused with nothing written", async () => {
    const none = await post({ ...body, reviewDueAt: null });
    expect(none.status).toBe(200);
    expect((h.decisionArgs as unknown[])[1]).toMatchObject({ reviewDueAt: null });

    for (const bad of [undefined, new Date(Date.now() - 86_400_000).toISOString()]) {
      h.selects = [property];
      h.calls = [];
      const { reviewDueAt: _drop, ...rest } = body;
      const res = await post(bad === undefined ? rest : { ...body, reviewDueAt: bad });
      expect(res.status).toBe(422);
      expect(h.calls).toEqual([]);
    }
  });

  it("the engine behind it refuses an empty evidence set and a missing ask (the route maps ScenarioEngineError to 400)", async () => {
    // The scenario store is mocked here, so the engine's refusals are shown
    // on the real engine itself.
    const { computeAgentOwnBookValuation } = await import("../../server/services/economics/engines/agentOwnBookValuation");
    expect(() => computeAgentOwnBookValuation({ askingPriceCents: 1, targetMarginPct: 10 })).toThrow(/No valuation evidence/);
    expect(() => computeAgentOwnBookValuation({ avmValueCents: 100, targetMarginPct: 10 })).toThrow(/No offer context/);
  });

  it("another org's property writes nothing (404)", async () => {
    h.selects = [[]];
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(h.calls).toEqual([]);
  });

  it("pack and engine are not steerable from the body", async () => {
    const res = await post({ ...body, strategyPackId: "fix_and_flip", engineId: "flip_mao" });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "agent_own_book_valuation", strategyPackId: "agent_investor" });
  });

  describe("own book only", () => {
    const deal = (over: Record<string, unknown>) => [{ id: 12, propertyId: 7, dealBook: "own_investment", ...over }];

    it("accepts an own_investment deal on this property", async () => {
      h.selects = [property, deal({})];
      const res = await post({ ...body, dealId: 12 });
      expect(res.status).toBe(200);
      expect(h.calls).toEqual(["scenario", "decision"]);
    });

    it.each([
      ["client", "client"],
      ["untagged (legacy)", null],
    ])("refuses a %s deal in plain words, writing nothing", async (_n, dealBook) => {
      h.selects = [property, deal({ dealBook })];
      const res = await post({ ...body, dealId: 12 });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toMatch(/own book/i);
      expect(h.calls).toEqual([]);
    });

    it("refuses a deal that is not this org's, or sits on another property (404)", async () => {
      h.selects = [property, []];
      expect((await post({ ...body, dealId: 12 })).status).toBe(404);
      h.selects = [property, deal({ propertyId: 99 })];
      expect((await post({ ...body, dealId: 12 })).status).toBe(404);
      expect(h.calls).toEqual([]);
    });
  });
});

describe("wiring and limits", () => {
  const code = (p: string) => stripComments(fs.readFileSync(path.resolve(__dirname, "../..", p), "utf8"));

  it("the route is mounted at /api/agent-investor and listed in the manifest", () => {
    expect(code("server/routes.ts")).toMatch(/app\.use\('\/api\/agent-investor',[^)]*agentOwnBookDecisionRouter\)/);
    expect(code("server/routeManifest.ts")).toContain('"routes-agent-own-book-decision.ts"');
  });

  it("the route reaches no feed, payout, disclosure or signing path", () => {
    const src = code(ROUTE);
    for (const forbidden of [/\bRESO\b|\bIDX\b|attom|residentialComps|provider/i, /commission|payout|dual.?agency|disclosure|signature|esign/i, /stripe|transfer|sendEmail|sms/i]) {
      expect(src, String(forbidden)).not.toMatch(forbidden);
    }
  });
});

describe("evidence rule v2 over the real route source", () => {
  const real = fs.readFileSync(path.resolve(__dirname, "../..", ROUTE), "utf8");
  const engines = engineVerticals();
  const credit = (text: string) => {
    const f = analyzeRouteSource(ROUTE, text, new Map());
    return creditVerticals([{ file: ROUTE, facts: f, reachable: f.decisions.map(() => true) }], engines, {});
  };

  it("the unmutated route earns agent_investor decided AND gradeable credit", () => {
    const c = credit(real);
    expect(c.deciding.has("agent_investor")).toBe(true);
    expect(c.gradeable.has("agent_investor")).toBe(true);
    expect(c.underwritten.has("agent_investor")).toBe(true);
  });

  it("swapping the engine literal for a non-declaring engine earns nothing", () => {
    const needle = 'engineId: "agent_own_book_valuation"';
    expect(real).toContain(needle);
    const c = credit(real.replace(needle, 'engineId: "flip_mao"'));
    expect(c.deciding.has("agent_investor")).toBe(false);
  });

  it("hard-nulling the review date keeps the credit but makes it ungradeable, naming the route", () => {
    const needle = "reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,";
    expect(real).toContain(needle);
    const c = credit(real.replace(needle, "reviewDueAt: null,"));
    expect(c.deciding.has("agent_investor")).toBe(true);
    expect(c.gradeable.has("agent_investor")).toBe(false);
    expect(c.ungradeable.get("agent_investor")).toEqual([ROUTE]);
  });
});
