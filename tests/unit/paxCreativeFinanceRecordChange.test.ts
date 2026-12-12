/**
 * record_creative_finance_decision_change — the creative-finance record
 * change (creative_finance scorecard V5, Pax bar (c), the record-change
 * half). What runs without a database; the end-to-end round trip against
 * rows the real desk route wrote is pinned in
 * paxCreativeFinanceRecordChange.realdb.test.ts.
 *
 *   - the change is recorded through the SAME kit the terms desk records
 *     with (recordUnderwrittenDecision), under the desk's own authority,
 *     in the approving person's name — never through a parallel write;
 *   - the kit receives all nine terms as numbers, and the nine operator
 *     statements shaped exactly as the desk route shapes them (origin
 *     "user"; the subject-to basis carries the unverified statement);
 *   - every refusal happens BEFORE the kit is reached: no signed-in
 *     person, a bad call, a short rationale, a past review date, any
 *     missing or non-numeric term, a property outside this account, and
 *     a property with no recorded decision to change;
 *   - the engine's own refusal (through the kit) surfaces as a refusal;
 *   - wiring: approval-required at every stance, never pause-safe, no
 *     support twin (writes never get one), financial_write scope, and the
 *     dispatch case stays closed without the trusted approval.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({
  where: [] as unknown[],
  results: [] as unknown[][],
  property: null as Record<string, unknown> | null,
  kitCalls: [] as Array<{ orgId: number; input: Record<string, any> }>,
  kitError: null as Error | null,
}));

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
      select: () => chain(),
      insert: () => {
        throw new Error("the Pax tool must write only through the underwriting kit");
      },
      update: () => {
        throw new Error("the Pax tool must write only through the underwriting kit");
      },
      delete: () => {
        throw new Error("the Pax tool must write only through the underwriting kit");
      },
    },
  };
});
vi.mock("../../server/services/underwriting/verticalDecision", () => ({
  loadOrgProperty: async () => h.property,
  describeProperty: (p: { address: string | null; county: string | null; state: string | null }) =>
    p.address || [p.county && `${p.county} County`, p.state].filter(Boolean).join(", ") || "property",
  recordUnderwrittenDecision: async (orgId: number, input: Record<string, any>) => {
    if (h.kitError) throw h.kitError;
    h.kitCalls.push({ orgId, input });
    return {
      scenarioId: 777,
      decisionId: 888,
      metrics: [
        { id: "monthly_cash_flow", value: 81234, unit: "cents" },
        { id: "balloon_amount", value: 19_000_000, unit: "cents" },
        { id: "total_interest", value: 11_000_000, unit: "cents" },
        { id: "profit", value: 5_000_000, unit: "cents" },
        { id: "total_cost", value: 9_000_000, unit: "cents" },
      ],
      assumptions: [],
    };
  },
  previewUnderwriting: () => {
    throw new Error("not used by the record change");
  },
}));

const { paxRecordCreativeFinanceDecisionChange } = await import("../../server/ai/creativeFinanceTools");
const { ScenarioEngineError } = await import("../../shared/economics/scenario");
const { toolDefinitions, PAUSE_SAFE_TOOLS, APPROVAL_REQUIRED_TOOLS, getToolsForRole } = await import("../../server/ai/tools");
const { PAUSE_SAFE_SUPPORT_TOOLS, supportToolDefinitions } = await import("../../server/ai/supportAgent");
const { INTENT_META } = await import("../../server/services/appIntents/intentScopes");

const TERMS = {
  wrapPriceCents: 26_500_000,
  downPaymentCents: 2_500_000,
  wrapRatePct: 9.0,
  wrapTermMonths: 360,
  balloonMonths: 60,
  subjectToBalanceCents: 15_000_000,
  subjectToPaymentCents: 95_000,
  subjectToRatePct: 3.75,
  subjectToTermMonths: 300,
};
const REVIEW = new Date(Date.now() + 30 * 86_400_000).toISOString();
const ARGS = {
  property_id: 55,
  ...TERMS,
  kind: "offer",
  choice: "Offer at the revised spread",
  rationale: "The seller countered; the revised wrap still clears our floor.",
  review_due_at: REVIEW,
};
const PREV = [{ id: 47, kind: "finance", choice: "Wrap it" }];

beforeEach(() => {
  h.where = [];
  h.results = [PREV.map((r) => ({ ...r }))];
  h.property = { id: 55, address: "1 Oak Ln", county: "Travis", state: "TX", apn: null };
  h.kitCalls = [];
  h.kitError = null;
});

describe("record_creative_finance_decision_change — the desk's kit, the approver's name", () => {
  it("records through recordUnderwrittenDecision with the desk's authority, the nine terms and the desk-shaped statements", async () => {
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data).toMatchObject({
      recorded: true,
      propertyId: 55,
      changesDecisionId: 47,
    });
    const d = out.data.decision as any;
    expect(d).toMatchObject({
      id: 888,
      scenarioId: 777,
      strategyPack: "creative_finance",
      kind: "offer",
      choice: "Offer at the revised spread",
      monthlySpreadCents: 81234,
      balloonAmountCents: 19_000_000,
    });
    expect(new Date(d.reviewDueAt).toISOString()).toBe(REVIEW);
    expect(String(out.data.coverage)).toMatch(/the earlier decision stays on file exactly as frozen/);
    expect(String(out.data.coverage)).toMatch(/says nothing about whether this structure is permitted/);
    expect(out.receipt).toMatchObject({
      before: { decisionId: 47, kind: "finance", choice: "Wrap it" },
      after: { decisionId: 888, kind: "offer", choice: "Offer at the revised spread" },
    });

    expect(h.kitCalls).toHaveLength(1);
    const { orgId, input } = h.kitCalls[0];
    expect(orgId).toBe(7301);
    expect(input).toMatchObject({
      subjectType: "property",
      subjectId: 55,
      engineId: "creative_finance_terms",
      strategyPackId: "creative_finance",
      authority: "org_member:creative_finance_decide",
      actorRef: "user-1",
      kind: "offer",
      choice: "Offer at the revised spread",
      rationale: ARGS.rationale,
      scenarioLabel: "Creative-finance terms - 1 Oak Ln",
    });
    expect(input.inputs).toEqual(TERMS);
    expect(input.reviewDueAt).toBeInstanceOf(Date);

    // The nine statements, shaped exactly as the desk route shapes them.
    expect(input.assumptions).toHaveLength(9);
    const byKey = Object.fromEntries(input.assumptions.map((a: any) => [a.key, a]));
    for (const [k, v] of Object.entries(TERMS)) {
      expect(byKey[`term_${k}`], k).toMatchObject({ value: v, origin: "user" });
    }
    for (const k of ["subjectToBalanceCents", "subjectToPaymentCents", "subjectToRatePct", "subjectToTermMonths"]) {
      expect(byKey[`term_${k}`].basis).toMatch(/has not verified it against the servicer or the note/);
    }
    expect(byKey["term_wrapPriceCents"].basis).toBe("A term of the wrap the operator is structuring, as the operator stated it.");

    // The change target was read inside the session org, under the one pack.
    expect(h.where).toHaveLength(1);
    const q = new PgDialect().sqlToQuery(h.where[0] as SQL);
    expect(q.sql).toMatch(/"decision_snapshots"\."organization_id" = \$\d/);
    expect(q.sql).toMatch(/"decision_snapshots"\."strategy_pack_id" = \$\d/);
    expect(q.params).toContain(7301);
    expect(q.params).toContain("creative_finance");
    expect(q.params).toContain(55);
  });

  it("a numeric-string term is accepted as the number it states; an omitted review date records none", async () => {
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", {
      ...ARGS,
      wrapRatePct: "9.25",
      review_due_at: undefined,
    });
    expect(out.ok).toBe(true);
    expect(h.kitCalls[0].input.inputs.wrapRatePct).toBe(9.25);
    expect(h.kitCalls[0].input.reviewDueAt).toBeNull();
  });

  it("no signed-in person: refused before anything is read or recorded — a decision needs a decider", async () => {
    for (const userId of [null, undefined, ""]) {
      const out = await paxRecordCreativeFinanceDecisionChange(7301, userId, { ...ARGS });
      expect(out.ok, String(userId)).toBe(false);
      if (!out.ok) expect(out.refusal.what).toBe("The decision change was not recorded");
    }
    expect(h.kitCalls).toHaveLength(0);
    expect(h.where).toHaveLength(0);
  });

  it("a property outside this account is refused, and the kit is never reached", async () => {
    h.property = null;
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.refusal.what).toMatch(/No property with that number is in this account/);
    expect(h.kitCalls).toHaveLength(0);
  });

  it("a property with no recorded decision has nothing to change — refused, kit never reached", async () => {
    h.results = [[]];
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.refusal.why).toMatch(/a change amends a recorded call; it does not make the first one/);
      expect(out.refusal.unlock).toMatch(/terms desk/);
    }
    expect(h.kitCalls).toHaveLength(0);
  });

  it.each(Object.keys(TERMS))("a missing %s is refused by name, never carried forward or assumed", async (key) => {
    const given: Record<string, unknown> = { ...ARGS };
    delete given[key];
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", given);
    expect(out.ok, `${key} missing must refuse`).toBe(false);
    if (!out.ok) expect(out.refusal.why).toContain(`"${key}"`);
    expect(h.kitCalls).toHaveLength(0);
  });

  it("a fractional cent amount and a non-numeric term are refused", async () => {
    for (const bad of [{ wrapPriceCents: 100.5 }, { balloonMonths: "sixty" }, { subjectToRatePct: null }, { wrapTermMonths: {} }]) {
      const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS, ...bad });
      expect(out.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(h.kitCalls).toHaveLength(0);
  });

  it("a call the desk does not record, a thin rationale and a past review date are each refused", async () => {
    for (const bad of [
      { kind: "hold" },
      { kind: "" },
      { choice: "   " },
      { rationale: "changed" },
      { review_due_at: new Date(Date.now() - 86_400_000).toISOString() },
      { review_due_at: "next Friday" },
    ]) {
      const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS, ...bad });
      expect(out.ok, JSON.stringify(bad)).toBe(false);
    }
    expect(h.kitCalls).toHaveLength(0);
  });

  it("a property id that is not a whole number is refused before any read", async () => {
    for (const bad of [undefined, null, "", "12 Elm St", -3, 0, 1.5]) {
      const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS, property_id: bad });
      expect(out.ok, String(bad)).toBe(false);
    }
    expect(h.kitCalls).toHaveLength(0);
    expect(h.where).toHaveLength(0);
  });

  it("the engine's refusal through the kit surfaces as a refusal, in the engine's words", async () => {
    h.kitError = new ScenarioEngineError("downPaymentCents must be less than wrapPriceCents");
    const out = await paxRecordCreativeFinanceDecisionChange(7301, "user-1", { ...ARGS });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.refusal.what).toBe("The decision change was not recorded");
      expect(out.refusal.why).toMatch(/downPaymentCents must be less than wrapPriceCents/);
    }
  });
});

const src = (p: string) => stripComments(readFileSync(p, "utf8"));

describe("record_creative_finance_decision_change — wiring", () => {
  it("is defined with the desk's full change contract: property, all nine terms, the call, the choice and the rationale", () => {
    const defs = toolDefinitions as unknown as Record<
      string,
      { parameters: { properties: Record<string, unknown>; required: string[] }; description: string }
    >;
    const def = defs.record_creative_finance_decision_change;
    expect(def).toBeTruthy();
    expect([...def.parameters.required].sort()).toEqual(
      ["property_id", ...Object.keys(TERMS), "kind", "choice", "rationale"].sort(),
    );
    expect(Object.keys(def.parameters.properties).sort()).toEqual(
      ["property_id", ...Object.keys(TERMS), "kind", "choice", "rationale", "review_due_at"].sort(),
    );
    const d = def.description.toLowerCase();
    expect(d).toMatch(/only after the customer approves/);
    expect(d).toMatch(/never invent one/);
    expect(d).toMatch(/never says whether a structure is permitted/);
    expect(d).toMatch(/signs and sends nothing/);
    expect(d).not.toMatch(/\b(is|are) (compliant|exempt)\b/);
  });

  it("is approval-required at every stance, never pause-safe, financial_write, with NO support twin", () => {
    expect(APPROVAL_REQUIRED_TOOLS.has("record_creative_finance_decision_change")).toBe(true);
    expect(PAUSE_SAFE_TOOLS.has("record_creative_finance_decision_change")).toBe(false);
    expect((INTENT_META as Record<string, { scope: string }>)["record_creative_finance_decision_change"]?.scope).toBe(
      "financial_write",
    );
    expect((supportToolDefinitions as Record<string, unknown>)["record_creative_finance_decision_change_view"]).toBeUndefined();
    expect(PAUSE_SAFE_SUPPORT_TOOLS.has("record_creative_finance_decision_change_view")).toBe(false);
  });

  it("rides the same role bundles as the other creative-finance tools", () => {
    for (const role of ["underwriting", "documents", "executive", "assistant"]) {
      const tools = getToolsForRole(role).map((t) => t.function.name);
      expect(tools, role).toContain("record_creative_finance_decision_change");
      expect(tools, role).toContain("get_creative_finance_decision");
    }
  });

  it("the dispatch case stays closed without the trusted approval, and passes the session org and the approver", () => {
    const tools = src("server/ai/tools.ts");
    const at = tools.indexOf('case "record_creative_finance_decision_change": {');
    expect(at).toBeGreaterThan(-1);
    const block = tools.slice(at, tools.indexOf("\n      case \"", at + 10));
    expect(block).toContain("if (!trustedApproval)");
    expect(block).toContain("paxRecordCreativeFinanceDecisionChange(org.id, options?.userId ?? null, args)");
    expect(block).not.toMatch(/args\.(org|organization)/i);
  });

  it("the resolver register pins it write-pinned-absent — writes never get a support variant", () => {
    const register = JSON.parse(readFileSync("scripts/resolver-dispositions.json", "utf8")) as {
      entries: Array<{ tool: string; disposition: string }>;
    };
    const entry = register.entries.find((e) => e.tool === "record_creative_finance_decision_change");
    expect(entry?.disposition).toBe("write-pinned-absent");
  });

  it("the family module still writes nothing directly — the kit is the only write path", () => {
    const family = src("server/ai/creativeFinanceTools.ts");
    expect(family).not.toMatch(/\.(insert|update|delete)\(/);
    expect(family).toContain("recordUnderwrittenDecision");
    expect(family).not.toMatch(/args\./);
  });
});
