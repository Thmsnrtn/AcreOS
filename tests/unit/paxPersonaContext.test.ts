/**
 * P-13 slice 1b, proof plan T3 (desk spec `p13-slice1-spec-2026-12.md` §6).
 *
 * The persona part of a Pax chat prompt, for a seeded TAX-type org and a
 * NOTES-type org: (a) the org's system-A voice, (b) the calling user's own
 * personalization when an opted-in row exists, (c) no system-B vertical
 * section, and (d) the same bytes on both chat paths.
 *
 * (d) is held by construction and pinned on the parse: both `processChat`
 * and `processChatStream` set `_verticalCtx` from exactly
 * `await composePaxPersonaContext(org.id, userId)` and feed it into
 * `_basePrompt`. Only the db and the org's investor-type lookup are replaced;
 * the voice text, the appendix builder and the composition are the real ones.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const state = vi.hoisted(() => ({
  rows: new Map<string, Record<string, unknown>>(),
  selectFails: false,
  investorTypeByOrg: new Map<number, string | null>(),
}));

vi.mock("../../server/db", () => {
  const chain = {
    select: () => ({
      from: () => ({
        where: (cond: { userId: string }) => ({
          limit: async () => {
            if (state.selectFails) throw new Error("db down");
            const r = state.rows.get(cond.userId);
            return r ? [r] : [];
          },
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
  };
  return { db: chain };
});
vi.mock("drizzle-orm", async () => {
  const actual = await vi.importActual<typeof import("drizzle-orm")>("drizzle-orm");
  return { ...actual, eq: (_col: unknown, value: string) => ({ userId: value }) };
});
vi.mock("../../server/services/paxPersona", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/paxPersona")>("../../server/services/paxPersona");
  return { ...actual, getOrgInvestorType: async (orgId: number) => state.investorTypeByOrg.get(orgId) ?? null };
});

import { composePaxPersonaContext } from "../../server/services/pax/personaContext";
import { paxVerticalContext } from "../../server/services/paxPersona";
import { buildExperienceLevelTone, buildGoalsFraming } from "../../server/services/pax/verticalSystemPrompt";
import { PERSONAS } from "../../server/services/pax/personas";
import { PAX_VERTICALS } from "@shared/schema/pax-verticals";

const TAX_ORG = 701;
const NOTES_ORG = 702;

function row(userId: string, over: Record<string, unknown> = {}) {
  return {
    id: 1,
    userId,
    organizationId: "x",
    vertical: "land_investing", // a stale/irrelevant pick — must have NO prompt effect
    experienceLevel: "expert",
    investmentGoals: ["cash_flow"],
    geographicFocus: "Maricopa County",
    displayedName: "Robin",
    capturedAt: new Date(),
    updatedAt: new Date(),
    lastUsedAt: null,
    optedInPersonalization: true,
    ...over,
  };
}

function assertNoSystemBVoice(out: string) {
  expect(out).not.toContain("## Vertical context");
  expect(out).not.toContain("Terminology cues");
  for (const v of PAX_VERTICALS) expect(out).not.toContain(PERSONAS[v].systemPromptAppendix.slice(0, 60));
}

beforeEach(() => {
  state.rows.clear();
  state.selectFails = false;
  state.investorTypeByOrg.clear();
  state.investorTypeByOrg.set(TAX_ORG, "auction_hunter");
  state.investorTypeByOrg.set(NOTES_ORG, "note_investor");
});

describe("composePaxPersonaContext — the persona part of both chat prompts (T3)", () => {
  for (const [label, org, type] of [
    ["tax-type org", TAX_ORG, "auction_hunter"],
    ["notes-type org", NOTES_ORG, "note_investor"],
  ] as const) {
    it(`${label}: the org's system-A voice, then the user's own personalization — and nothing else`, async () => {
      const voice = paxVerticalContext(type);
      expect(voice.length).toBeGreaterThan(50); // the voice under test is real, not ""
      state.rows.set("user_r", row("user_r"));
      const out = await composePaxPersonaContext(org, "user_r");
      expect(out.startsWith(voice)).toBe(true);
      const rest = out.slice(voice.length);
      expect(rest.startsWith("\n\n[USER CONTEXT]\n")).toBe(true);
      expect(rest).toContain(buildExperienceLevelTone("expert"));
      expect(rest).toContain(buildGoalsFraming(["cash_flow"]));
      expect(rest).toContain("Address the customer as Robin when natural.");
      expect(rest).toContain("Geographic focus: Maricopa County.");
      assertNoSystemBVoice(out);
    });

    it(`${label}: no row, opted out, vertical-only, null user or a failed read → the voice alone, never a default persona`, async () => {
      const voice = paxVerticalContext(type);
      expect(await composePaxPersonaContext(org, "user_none")).toBe(voice);
      expect(await composePaxPersonaContext(org, null)).toBe(voice);
      state.rows.set("user_off", row("user_off", { optedInPersonalization: false }));
      expect(await composePaxPersonaContext(org, "user_off")).toBe(voice);
      state.rows.set("user_v", row("user_v", { experienceLevel: null, investmentGoals: [], displayedName: null, geographicFocus: null }));
      expect(await composePaxPersonaContext(org, "user_v")).toBe(voice);
      state.rows.set("user_r", row("user_r"));
      state.selectFails = true;
      expect(await composePaxPersonaContext(org, "user_r")).toBe(voice);
    });
  }

  it("one user's personalization never reaches another user's prompt", async () => {
    state.rows.set("user_a", row("user_a", { displayedName: "Alex" }));
    state.rows.set("user_b", row("user_b", { displayedName: "Blair", geographicFocus: "Travis County" }));
    const a = await composePaxPersonaContext(NOTES_ORG, "user_a");
    expect(a).toContain("Alex");
    expect(a).not.toContain("Blair");
    expect(a).not.toContain("Travis County");
  });
});

describe("both chat paths compose the persona part identically (T3 (d), on the parse)", () => {
  const file = path.resolve(__dirname, "../../server/ai/executive.ts");
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  function fn(name: string): ts.FunctionDeclaration {
    const f = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === name);
    expect(f, name).toBeDefined();
    return f!;
  }
  function initializerOf(f: ts.FunctionDeclaration, variable: string): string[] {
    const found: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === variable && n.initializer) {
        found.push(n.initializer.getText(sf).replace(/\s+/g, " "));
      }
      ts.forEachChild(n, visit);
    };
    visit(f);
    return found;
  }

  for (const name of ["processChat", "processChatStream"]) {
    it(`${name}: _verticalCtx is exactly the persona door's output, and it feeds _basePrompt`, () => {
      const f = fn(name);
      expect(initializerOf(f, "_verticalCtx")).toEqual(["await composePaxPersonaContext(org.id, userId)"]);
      const base = initializerOf(f, "_basePrompt");
      expect(base).toHaveLength(1);
      expect(base[0]).toMatch(/^profile\.systemPrompt \+ _verticalCtx \+/);
    });
  }
});
