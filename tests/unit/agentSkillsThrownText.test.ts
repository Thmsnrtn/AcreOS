/**
 * agent-skills.ts bound its 34 catch variables as `any` and read
 * `error.message || "<skill> failed"`. They are now `unknown` and read
 * through `thrownMessageOr` / `thrownText`. The text a skill result carries
 * must be what the idiom gave for every throwable it handled; the intended
 * differences (D1) are pinned explicitly below:
 *   - a null/undefined rejection used to throw a TypeError INSIDE the catch
 *     (so the dispatcher reported "Cannot read properties of null…"); it now
 *     gives the skill's own fallback;
 *   - bare `error.message` fields report a non-Error throw's own text instead
 *     of `undefined`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

let getNoteImpl: () => Promise<unknown> = async () => undefined;
vi.mock("../../server/storage", () => ({ storage: { getNote: () => getNoteImpl() } }));
let brokerLookup: (category: string) => Promise<unknown> = async () => ({ success: false });
vi.mock("../../server/services/data-source-broker", () => ({
  dataSourceBroker: { lookup: (category: string) => brokerLookup(category) },
}));
vi.mock("../../server/services/paxPause", () => ({
  getPaxPauseState: async () => ({ paused: false }),
  paxPauseRefusalMessage: () => "paused",
}));

import { thrownMessageOr } from "../../server/utils/thrownText";
import { SkillRegistry, type Skill } from "../../server/services/agent-skills";
import { stripComments } from "../helpers/stripComments";

/** `error.message || fallback`, as the old catches read it (throws on null/undefined, like the idiom). */
function oldIdiom(v: unknown, fallback: string): unknown {
  return (v as { message?: unknown }).message || fallback;
}

const HANDLED: Array<[string, unknown]> = [
  ["Error", new Error("db down")],
  ["Error subclass", new RangeError("out of range")],
  ["empty-message Error", new Error("")],
  ["thrown string", "boom-string"],
  ["thrown number", 42],
  ["thrown false", false],
  ["object with string message", { message: "plain object" }],
  ["object with empty message", { message: "" }],
  ["object with null message", { message: null }],
  ["object without message", { code: "E_FAIL" }],
];

describe("thrownMessageOr reads exactly what `error.message || fallback` read", () => {
  for (const [label, v] of HANDLED) {
    it(label, () => {
      expect(thrownMessageOr(v, "Fallback failed")).toBe(oldIdiom(v, "Fallback failed"));
    });
  }
  it("D1: null/undefined give the fallback where the idiom threw", () => {
    expect(() => oldIdiom(null, "F")).toThrow(TypeError);
    expect(() => oldIdiom(undefined, "F")).toThrow(TypeError);
    expect(thrownMessageOr(null, "F")).toBe("F");
    expect(thrownMessageOr(undefined, "F")).toBe("F");
  });
});

function throwingSkill(thrown: unknown): Skill {
  return {
    id: "testThrower",
    name: "Test thrower",
    description: "throws what it is told to",
    agentTypes: ["research"],
    inputSchema: z.object({ n: z.number().optional() }),
    costEstimate: "free",
    execute: async () => {
      throw thrown;
    },
  } as Skill;
}

describe("SkillRegistry.executeSkill reports a skill's throw as the idiom did", () => {
  for (const [label, v] of HANDLED) {
    it(label, async () => {
      const reg = new SkillRegistry();
      reg.registerSkill(throwingSkill(v));
      const r = await reg.executeSkill("testThrower", {}, { organizationId: 1 } as never);
      expect(r.success).toBe(false);
      expect(r.error).toBe(oldIdiom(v, "Skill execution failed: testThrower"));
    });
  }

  it("a ZodError still reads as invalid parameters", async () => {
    const reg = new SkillRegistry();
    reg.registerSkill(throwingSkill(new Error("never reached")));
    const r = await reg.executeSkill("testThrower", { n: "not-a-number" }, { organizationId: 1 } as never);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^Invalid parameters: /);
    expect(r.error).toContain("number");
  });

  it("D1: a null rejection gives the dispatcher fallback, not a TypeError's text", async () => {
    const reg = new SkillRegistry();
    reg.registerSkill(throwingSkill(null));
    const r = await reg.executeSkill("testThrower", {}, { organizationId: 1 } as never);
    expect(r.error).toBe("Skill execution failed: testThrower");
  });
});

describe("a real skill's catch (processPayoff)", () => {
  beforeEach(() => {
    getNoteImpl = async () => undefined;
  });
  const run = async () =>
    new SkillRegistry().executeSkill("processPayoff", { noteId: 7 }, { organizationId: 1 } as never);

  it("an Error reports its message", async () => {
    getNoteImpl = async () => {
      throw new Error("db down");
    };
    expect((await run()).error).toBe("db down");
  });
  it("a thrown string gives the skill's fallback, as before", async () => {
    getNoteImpl = async () => {
      throw "db-string";
    };
    expect((await run()).error).toBe("Payoff calculation failed");
  });
  it("D1: a null rejection gives the skill's fallback, not a TypeError's text", async () => {
    getNoteImpl = async () => {
      throw null;
    };
    expect((await run()).error).toBe("Payoff calculation failed");
  });
});

describe("a bare-field catch (lookupEnvironmental per-category errors)", () => {
  it("reports an Error's message and, D1, a thrown string's own text instead of undefined", async () => {
    brokerLookup = async (category) => {
      if (category === "flood_zone") throw new Error("fema down");
      if (category === "wetlands") throw "nwi-string";
      return { success: false };
    };
    const r = await new SkillRegistry().executeSkill(
      "lookupEnvironmental",
      { latitude: 30.27, longitude: -97.74, categories: ["flood_zone", "wetlands"] },
      { organizationId: 1 } as never,
    );
    expect(r.success).toBe(true);
    const results = (r.data as { lookupResults: Record<string, { success: boolean; error?: unknown }> }).lookupResults;
    expect(results.flood_zone).toEqual({ success: false, error: "fema down" });
    expect(results.wetlands).toEqual({ success: false, error: "nwi-string" });
  });
});

describe("agent-skills.ts reads its catch bindings as unknown", () => {
  const src = stripComments(readFileSync(resolve(__dirname, "../../server/services/agent-skills.ts"), "utf8"));

  it("read a non-trivial source (vacuity)", () => {
    expect(src.length).toBeGreaterThan(50_000);
    expect(src).toContain("export class SkillRegistry");
  });
  it("no catch binding is `any`; 34 are `unknown`", () => {
    expect(src.match(/catch\s*\(\s*\w+\s*:\s*any\b/g) ?? []).toEqual([]);
    expect((src.match(/catch \((error|err): unknown\)/g) ?? []).length).toBeGreaterThanOrEqual(34);
  });
  it("the only `: any` left is the skill-params contract (3 sites)", () => {
    const hits = src.split("\n").filter((l) => /:\s*any\b/.test(l)).map((l) => l.trim());
    expect(hits).toEqual(["data?: any;", "execute: (params: any, context: AgentContext) => Promise<SkillResult>;", "params: any,"]);
  });
  it("no catch reads .message off an untyped binding", () => {
    expect(src.match(/\b(error|err)\.message\b/g) ?? []).toEqual([]);
    expect((src.match(/thrownMessageOr\(error, /g) ?? []).length).toBeGreaterThanOrEqual(29);
  });
});
