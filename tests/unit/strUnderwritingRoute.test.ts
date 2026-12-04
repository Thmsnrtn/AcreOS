/**
 * POST /api/short-term-rental/underwrite — the short-term-rental
 * vertical's decision route (Step 0 gap sheet short_term_rental.md,
 * work item 2, bar (b)).
 * FALSIFYING: on pre-slice main the route module does not exist and the
 * kit refuses every short_term_rental decision.
 *
 * Proves:
 *   - the str_acquisition scenario is written first, under the
 *     short_term_rental pack, and the decision cites it;
 *   - the decision carries the operator's review date (and "no set
 *     date" is an answer, while an unanswered or past date is refused);
 *   - a missing operator-entered assumption (ADR, occupancy, fees) is
 *     refused by the engine before a decision is written — nothing is
 *     defaulted and no market figure is substituted;
 *   - the property lookup is org-scoped; another org's property writes
 *     nothing;
 *   - pack and engine are literals a body cannot steer;
 *   - the kit's ownership guard, unmodified, accepts str_acquisition
 *     for short_term_rental and refuses every cross pairing, writing
 *     nothing — the mutation canary: citing a non-declaring engine
 *     (rental_acquisition declares buy_and_hold, not STR) is refused.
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
  // The mock runs the REAL engine compute the real store runs
  // (scenarioStore.ts: computeScenario(req, ALL_ENGINES)), so a missing
  // operator-entered input is refused by the engine itself, exactly as
  // in production — only the persistence is stubbed.
  recordScenario: vi.fn(async (_org: number, req: Record<string, unknown>) => {
    const { computeScenario } = await import("../../shared/economics/scenario");
    const { ALL_ENGINES } = await import("../../server/services/economics/engines");
    computeScenario(req as never, ALL_ENGINES);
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

const { default: router } = await import("../../server/routes-str-underwriting");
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
  a.use("/api/short-term-rental", router);
  return a;
}

const inputs = {
  purchasePriceCents: 30_000_000,
  closingCostsCents: 600_000,
  adrCents: 18_000,
  occupancyPct: 60,
  guestFeesPerStayCents: 7_500,
  cleaningCostPerStayCents: 12_000,
  platformFeePct: 15,
  averageStayNights: 3,
  annualFixedExpensesCents: 900_000,
  downPaymentPct: 25,
  interestRatePct: 7,
  amortizationYears: 30,
};
const body = {
  propertyId: 7,
  inputs,
  kind: "acquire",
  choice: "Acquire — NOI on my entered $180 ADR at 60% occupancy",
  rationale: "My own ADR and occupancy assumptions, from the stays I already run nearby.",
  reviewDueAt: new Date(Date.now() + 45 * 86_400_000).toISOString(),
};
const post = (b: unknown) => request(app()).post("/api/short-term-rental/underwrite").send(b as object);

beforeEach(() => {
  h.rows = [{ id: 7, address: "9 Main St", county: "Harris", state: "TX", apn: "1" }];
  h.where = null;
  h.calls = [];
  h.scenarioReq = null;
  h.decisionArgs = null;
});

describe("POST /api/short-term-rental/underwrite", () => {
  it("records the str_acquisition scenario, then a short_term_rental decision citing it", async () => {
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scenarioId: 501, decisionId: 901 });
    expect(h.calls).toEqual(["scenario", "decision"]);
    expect(h.scenarioReq).toMatchObject({ engineId: "str_acquisition", strategyPackId: "short_term_rental", subjectId: 7 });

    const [org, decision, , scenarioIds] = h.decisionArgs as [number, Record<string, unknown>, Date, number[]];
    expect(org).toBe(ORG_ID);
    expect(decision).toMatchObject({ strategyPackId: "short_term_rental", kind: "acquire", actorRef: USER_ID, subjectId: 7, authority: "org_member:str_underwrite" });
    expect(decision.reviewDueAt).toEqual(new Date(body.reviewDueAt));
    expect(scenarioIds).toEqual([501]);
  });

  it("hold and pass are recordable calls too", async () => {
    for (const kind of ["hold", "pass"] as const) {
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
    ["a foreign kind", { kind: "offer" }],
    ["a rationale too short to grade later", { rationale: "cheap" }],
  ])("refuses %s before anything is written", async (_label, patch) => {
    const res = await post({ ...body, ...patch });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(h.calls).toEqual([]);
  });

  it.each(["adrCents", "occupancyPct", "platformFeePct", "cleaningCostPerStayCents"] as const)(
    "refuses a missing operator-entered %s — the engine defaults nothing",
    async (key) => {
      const partial = { ...inputs } as Record<string, number>;
      delete partial[key];
      const res = await post({ ...body, inputs: partial });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      // The engine refused inside the scenario write; nothing was written.
      expect(h.calls).toEqual([]);
    },
  );

  it("pack and engine are literals — a body cannot choose them", async () => {
    const res = await post({ ...body, engineId: "rental_acquisition", strategyPackId: "buy_and_hold" });
    expect(res.status).toBe(200);
    expect(h.scenarioReq).toMatchObject({ engineId: "str_acquisition", strategyPackId: "short_term_rental" });
  });
});

describe("evidence rule v2 on the real route source — mutation canary", () => {
  const FILE = "server/routes-str-underwriting.ts";
  const src = fs.readFileSync(path.resolve(__dirname, "../..", FILE), "utf8");
  const credit = (text: string) => {
    const f = analyzeRouteSource(FILE, text, new Map());
    return creditVerticals([{ file: FILE, facts: f, reachable: f.decisions.map(() => true) }], engineVerticals());
  };

  it("the shipped route credits short_term_rental, gradeable", () => {
    const c = credit(src);
    expect(c.deciding.has("short_term_rental")).toBe(true);
    expect(c.gradeable.has("short_term_rental")).toBe(true);
    expect(c.engineDecidedBy.get("short_term_rental")).toEqual([FILE]);
  });

  it("MUTATION: citing a non-declaring engine (rental_acquisition) earns STR nothing", () => {
    expect(src).toContain('engineId: "str_acquisition"');
    const c = credit(src.replace('engineId: "str_acquisition"', 'engineId: "rental_acquisition"'));
    expect(c.deciding.has("short_term_rental")).toBe(false);
    expect(c.gradeable.has("short_term_rental")).toBe(false);
  });

  it("MUTATION: hard-nulling the review date keeps the decision but kills gradeability, naming the route", () => {
    const needle = "reviewDueAt: body.reviewDueAt ? new Date(body.reviewDueAt) : null,";
    expect(src, "the desk's review-date shape moved — update this mutation, do not delete it").toContain(needle);
    const c = credit(src.replace(needle, "reviewDueAt: null,"));
    expect(c.deciding.has("short_term_rental")).toBe(true);
    expect(c.gradeable.has("short_term_rental")).toBe(false);
    expect(c.ungradeable.get("short_term_rental")).toEqual([FILE]);
  });
});

describe("the kit's ownership guard — unmodified, both directions (mutation canary)", () => {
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

  it("accepts str_acquisition under short_term_rental", async () => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId: "str_acquisition", strategyPackId: "short_term_rental" })).resolves.toMatchObject({ decisionId: 901 });
  });

  it.each([
    ["rental_acquisition", "short_term_rental"],
    ["commercial_underwrite", "short_term_rental"],
    ["str_acquisition", "buy_and_hold"],
    ["str_acquisition", "commercial"],
  ] as const)("refuses %s under %s, writing nothing", async (engineId, strategyPackId) => {
    await expect(recordUnderwrittenDecision(ORG_ID, { ...kitInput, engineId, strategyPackId })).rejects.toBeInstanceOf(ScenarioEngineError);
    expect(h.calls).toEqual([]);
  });
});
