/**
 * Pax creative-finance terms desk tools (creative_finance scorecard V5, Pax
 * bar (c)) — what runs without a database.
 *
 *   structure_creative_finance_terms runs the SAME creative_finance_terms
 *   engine the desk runs and records nothing:
 *     - its figures equal the registered engine's own output on the same
 *       terms, to the cent (canonical adoption, not a re-implementation);
 *     - each of the nine terms, when missing, is REFUSED through the engine's
 *       own refusal — never defaulted (a 0% subject-to rate is a real
 *       number, so a defaulted term would compute and this would go green);
 *     - it touches no database at all.
 *
 *   get_creative_finance_decision's query, rendered as the SQL Postgres
 *   would see: it is org-scoped by the SESSION org and reads only the
 *   creative_finance pack. (The real-database test,
 *   paxCreativeFinanceDesk.realdb.test.ts, proves the same through rows the
 *   real desk route wrote.)
 *
 *   Wiring: both Pax switches reach the one shared function, the tools are
 *   pause-safe, never approval-gated, scoped financial_read, and their
 *   descriptions promise no determination.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({ where: [] as unknown[], selects: 0, results: [] as unknown[][] }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.where = (cond: unknown) => {
      h.where.push(cond);
      return c;
    };
    c.orderBy = () => c;
    c.limit = () => Promise.resolve(h.results.shift() ?? []);
    return c;
  };
  return {
    db: {
      select: () => {
        h.selects++;
        return chain();
      },
      insert: () => {
        throw new Error("a creative-finance Pax tool must never write");
      },
      update: () => {
        throw new Error("a creative-finance Pax tool must never write");
      },
      delete: () => {
        throw new Error("a creative-finance Pax tool must never write");
      },
    },
  };
});

const { paxStructureCreativeFinanceTerms, paxGetCreativeFinanceDecision } = await import(
  "../../server/ai/creativeFinanceTools"
);
const { computeScenario } = await import("../../shared/economics/scenario");
const { ALL_ENGINES } = await import("../../server/services/economics/engines");
const { toolDefinitions, PAUSE_SAFE_TOOLS, APPROVAL_REQUIRED_TOOLS, getToolsForRole } = await import("../../server/ai/tools");
const { PAUSE_SAFE_SUPPORT_TOOLS, supportToolDefinitions } = await import("../../server/ai/supportAgent");
const { INTENT_META } = await import("../../server/services/appIntents/intentScopes");

/** A wrap over a subject-to loan, every term stated. A 0% rate is deliberately absent so a defaulted 0 is not the answer. */
const TERMS = {
  wrapPriceCents: 25_000_000,
  downPaymentCents: 2_500_000,
  wrapRatePct: 8.5,
  wrapTermMonths: 360,
  balloonMonths: 84,
  subjectToBalanceCents: 15_000_000,
  subjectToPaymentCents: 95_000,
  subjectToRatePct: 3.75,
  subjectToTermMonths: 300,
};

beforeEach(() => {
  h.where = [];
  h.selects = 0;
  h.results = [];
});

describe("structure_creative_finance_terms — the desk's engine, recording nothing", () => {
  it("its figures equal the registered creative_finance_terms engine's own output, to the cent", async () => {
    const out = await paxStructureCreativeFinanceTerms({ ...TERMS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const engine = computeScenario(
      { subjectType: "property", subjectId: 1, label: "x", engineId: "creative_finance_terms", inputs: { ...TERMS } },
      ALL_ENGINES,
    );
    const m = (id: string) => engine.metrics.find((x) => x.id === id)!.value;
    expect(out.data.engineId).toBe("creative_finance_terms");
    expect(out.data.metrics).toEqual(engine.metrics);
    expect(out.data).toMatchObject({
      monthlySpreadCents: m("monthly_cash_flow"),
      balloonAmountCents: m("balloon_amount"),
      totalInterestCents: m("total_interest"),
      wrapSpreadThroughBalloonCents: m("profit"),
      underlyingCarryThroughBalloonCents: m("total_cost"),
      recorded: false,
    });
    expect(out.data.terms).toEqual(engine.inputs);
    // Non-trivial numbers, so equality above is not 0 === 0.
    expect(m("balloon_amount")).toBeGreaterThan(0);
    expect(m("total_interest")).toBeGreaterThan(0);
  });

  it("says the subject-to figures are the operator's unverified statement, and that it is no determination", async () => {
    const out = await paxStructureCreativeFinanceTerms({ ...TERMS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(String(out.data.subjectToStatement)).toMatch(/operator's statement about someone else's loan/);
    expect(String(out.data.subjectToStatement)).toMatch(/not verified them against the servicer/);
    expect(String(out.data.coverage)).toMatch(/Nothing is recorded/);
    expect(String(out.data.coverage)).toMatch(/says nothing about whether this structure is permitted/);
  });

  it("touches no database", async () => {
    await paxStructureCreativeFinanceTerms({ ...TERMS });
    expect(h.selects).toBe(0);
  });

  it("covers all nine of the desk's terms — the same nine the desk route's schema names", () => {
    const desk = stripComments(readFileSync("server/routes-creative-finance-decision.ts", "utf8"));
    const termsBlock = desk.slice(desk.indexOf("terms: z.object({"), desk.indexOf("}),", desk.indexOf("terms: z.object({")));
    const deskKeys = [...termsBlock.matchAll(/^\s*(\w+):\s*(?:cents|pct|months),/gm)].map((m) => m[1]);
    expect(deskKeys).toHaveLength(9);
    expect(deskKeys.sort()).toEqual(Object.keys(TERMS).sort());
  });

  it.each(Object.keys(TERMS))("a missing %s is refused through the engine's own refusal, never defaulted", async (key) => {
    const given: Record<string, unknown> = { ...TERMS };
    delete given[key];
    const out = await paxStructureCreativeFinanceTerms(given);
    expect(out.ok, `${key} missing must refuse`).toBe(false);
    if (out.ok) return;
    expect(out.refusal.why).toContain(`"${key}"`);
    expect(out.refusal.why).toMatch(/required/);
  });

  it("a null or non-numeric term is refused, never coerced", async () => {
    for (const bad of [null, "", "nine percent", {}]) {
      const out = await paxStructureCreativeFinanceTerms({ ...TERMS, subjectToRatePct: bad });
      expect(out.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("an inconsistent structure is refused with the engine's reason", async () => {
    const out = await paxStructureCreativeFinanceTerms({ ...TERMS, downPaymentCents: TERMS.wrapPriceCents });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusal.why).toMatch(/downPaymentCents must be less than wrapPriceCents/);
    const late = await paxStructureCreativeFinanceTerms({ ...TERMS, balloonMonths: 301 });
    expect(late.ok).toBe(false);
  });

  it("a figure supplied alongside the terms is ignored — the engine computes, it never accepts one", async () => {
    const plain = await paxStructureCreativeFinanceTerms({ ...TERMS });
    const steered = await paxStructureCreativeFinanceTerms({ ...TERMS, monthly_cash_flow: 99_999_999, profit: 1, balloon_amount: 2 });
    expect(steered).toEqual(plain);
  });
});

describe("get_creative_finance_decision — the query Postgres would see", () => {
  const render = (cond: unknown) => new PgDialect().sqlToQuery(cond as SQL);

  it("is scoped to the session org and reads only the creative_finance pack", async () => {
    const out = await paxGetCreativeFinanceDecision(7301, { property_id: 55 });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.decision).toBeNull();
    expect(String(out.data.statement)).toMatch(/No creative-finance decision is recorded for this property in this account/);
    expect(String(out.data.statement)).toMatch(/do not reconstruct one/);

    expect(h.where).toHaveLength(1);
    const q = render(h.where[0]);
    expect(q.sql).toMatch(/"decision_snapshots"\."organization_id" = \$\d/);
    expect(q.sql).toMatch(/"decision_snapshots"\."strategy_pack_id" = \$\d/);
    expect(q.sql).toMatch(/"decision_snapshots"\."subject_id" = \$\d/);
    expect(q.params).toContain(7301);
    expect(q.params).toContain("creative_finance");
    expect(q.params).toContain(55);
    for (const other of ["buy_and_hold", "multifamily", "wholesale", "notes"]) expect(q.params).not.toContain(other);
  });

  it("the cited scenario (where the terms live) is read inside the session org too", async () => {
    h.results = [
      [
        {
          id: 9,
          kind: "finance",
          choice: "Wrap it",
          rationale: "r",
          decidedAt: new Date(0),
          reviewDueAt: null,
          scenarios: [{ scenarioId: 4242, label: "l", engineId: "creative_finance_terms", engineVersion: "v", predicted: [] }],
        },
      ],
      [{ assumptions: [{ key: "term_wrapRatePct", value: 8.5, unit: "percent", origin: "user", basis: "b" }] }],
    ];
    const out = await paxGetCreativeFinanceDecision(7301, { property_id: 55 });
    expect(out.ok && (out.data.decision as any).terms).toEqual([
      { term: "wrapRatePct", value: 8.5, unit: "percent", origin: "user", operatorStated: true, basis: "b" },
    ]);
    expect(h.where).toHaveLength(2);
    const q = render(h.where[1]);
    expect(q.sql).toMatch(/"scenarios"\."organization_id" = \$\d/);
    expect(q.params).toContain(7301);
    expect(q.params).toContain(4242);
  });

  it("a property id that is not a whole number is refused before any query", async () => {
    for (const bad of [undefined, null, "", "12 Elm St", -3, 0, 1.5]) {
      const out = await paxGetCreativeFinanceDecision(7301, { property_id: bad });
      expect(out.ok, String(bad)).toBe(false);
    }
    expect(h.selects).toBe(0);
  });
});

const src = (p: string) => stripComments(readFileSync(p, "utf8"));

/** The text of one `case "<name>": { ... }` block, brace-matched from its label. */
function caseBlock(code: string, label: string): string {
  const at = code.indexOf(`case "${label}": {`);
  expect(at, `case "${label}" must exist`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = code.indexOf("{", at); i < code.length; i++) {
    if (code[i] === "{") depth++;
    if (code[i] === "}" && --depth === 0) return code.slice(at, i + 1);
  }
  throw new Error(`unterminated case "${label}"`);
}

const PAIRS = [
  ["get_creative_finance_decision", "get_creative_finance_decision_view", "paxGetCreativeFinanceDecision(org.id, { property_id: args.property_id })"],
  ["structure_creative_finance_terms", "structure_creative_finance_terms_view", "paxStructureCreativeFinanceTerms(args)"],
] as const;

describe("terms desk tools: wiring", () => {
  it.each(PAIRS)("%s and its support twin call the same shared function, with the session org", (chatName, supportName, call) => {
    const chat = caseBlock(src("server/ai/tools.ts"), chatName);
    const support = caseBlock(src("server/ai/supportAgent.ts"), supportName);
    for (const block of [chat, support]) {
      expect(block).toContain('await import("./creativeFinanceTools")');
      expect(block).toContain(call);
      expect(block).toContain("creativeFinanceOutcomeToResult(");
      expect(block).not.toMatch(/args\.(org|organization)/i);
    }
  });

  it.each(PAIRS)("%s is pause-safe, never approval-required, financial_read, with a pause-safe twin", (chatName, supportName) => {
    expect(PAUSE_SAFE_TOOLS.has(chatName)).toBe(true);
    expect(APPROVAL_REQUIRED_TOOLS.has(chatName)).toBe(false);
    expect(PAUSE_SAFE_SUPPORT_TOOLS.has(supportName)).toBe(true);
    expect((INTENT_META as Record<string, { scope: string }>)[chatName]?.scope).toBe("financial_read");
    expect((supportToolDefinitions as Record<string, unknown>)[supportName]).toBeTruthy();
  });

  it("both tools are in the bundles that carry the creative-finance origination read", () => {
    for (const role of ["underwriting", "documents", "executive", "assistant"]) {
      const tools = getToolsForRole(role).map((t) => t.function.name);
      for (const [chatName] of PAIRS) expect(tools, role).toContain(chatName);
    }
  });

  it("structure_creative_finance_terms requires every one of the nine terms, and get_creative_finance_decision only a property", () => {
    const defs = toolDefinitions as unknown as Record<string, { parameters: { properties: Record<string, unknown>; required: string[] } }>;
    expect([...defs.structure_creative_finance_terms.parameters.required].sort()).toEqual(Object.keys(TERMS).sort());
    expect(Object.keys(defs.structure_creative_finance_terms.parameters.properties).sort()).toEqual(Object.keys(TERMS).sort());
    expect(defs.get_creative_finance_decision.parameters.required).toEqual(["property_id"]);
    expect(Object.keys(defs.get_creative_finance_decision.parameters.properties)).toEqual(["property_id"]);
  });

  it("the descriptions promise no determination, no reconstruction, and nothing signed or sent", () => {
    const defs = toolDefinitions as unknown as Record<string, { description: string }>;
    const d = defs.get_creative_finance_decision.description.toLowerCase();
    expect(d).toMatch(/never reconstruct one/);
    expect(d).toMatch(/never says whether a structure is permitted/);
    expect(d).toMatch(/never records, signs or sends/);
    const s = defs.structure_creative_finance_terms.description.toLowerCase();
    expect(s).toMatch(/never assume one/);
    expect(s).toMatch(/records nothing/);
    expect(s).toMatch(/signs and sends nothing/);
    for (const text of [d, s]) {
      expect(text).not.toMatch(/\b(is|are) (compliant|exempt)\b/);
      // "permitted" may appear only inside the refusal to say whether.
      expect(text.replace(/whether (a|the|this) structure is permitted/g, "")).not.toMatch(/permitted/);
    }
  });
});
