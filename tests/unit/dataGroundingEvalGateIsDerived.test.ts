/**
 * The data-grounding eval gate is DERIVED from `ai_eval_gate_runs`, and a
 * missing or failing eval keeps every Pax turn at its tier ceiling.
 *
 * Founder rulings batch 2026-12-17B item 2(a) (PP-2). The gate that lets Pax
 * route an answer onto a cheaper model was `export const
 * DATA_GROUNDING_EVAL_GREEN = true`: a literal no eval could turn red. These
 * tests prove the replacement on three levels:
 *
 *   1. THE RULE (`deriveDataGroundingEvalVerdict`): green only when every rung
 *      the policy routes down to has a latest LIVE run, on the served prompt
 *      version, that passed. Stub runs, other prompt versions and other rungs
 *      do not count; a newer failure beats an older pass.
 *   2. THE PRODUCTION PATH (`routePaxModelForTurn`, which executive.ts calls,
 *      with NO gate argument): a closed gate keeps an eval-supported turn at
 *      the ceiling; passing runs, and only passing runs, open it.
 *   3. THE POPULATION: no server module declares a boolean-literal eval gate
 *      again — any `const` whose name says eval + green/pass, initialised to
 *      `true`/`false`, anywhere in server/ or shared/ (parsed, so a comment
 *      naming the old constant is not a finding).
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveDataGroundingEvalVerdict,
  refreshDataGroundingEvalGate,
  resetDataGroundingEvalGateForTests,
  currentDataGroundingEvalVerdict,
  isDataGroundingEvalGreen,
  type EvalGateRunFact,
} from "../../server/ai/dataGroundingEvalGate";
import {
  routePaxModelForTurn,
  modelCapabilityRung,
  routableFloorRungs,
  PAX_ROUTE_MODEL_HAIKU,
  PAX_ROUTE_MODEL_SONNET,
  PAX_ROUTE_MODEL_OPUS,
} from "../../server/ai/paxModelTier";
import { DEFAULT_PAX_PROMPT_VERSION } from "../../server/ai/paxPromptVersions";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks the server tree through a shared helper; the coverage run does not fit it in 30s.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const run = (over: Partial<EvalGateRunFact> & { modelKey: string }): EvalGateRunFact => ({
  paxPromptVersion: DEFAULT_PAX_PROMPT_VERSION,
  judgeMode: "live",
  passed: true,
  createdAt: new Date("2027-01-10T00:00:00Z"),
  ...over,
});
const at = (iso: string) => new Date(iso);
const REQUIRED = routableFloorRungs();
const derive = (rows: EvalGateRunFact[]) => deriveDataGroundingEvalVerdict(rows, REQUIRED, modelCapabilityRung);

afterEach(() => resetDataGroundingEvalGateForTests());

describe("the rule: green only on a passing latest live run for every routable rung", () => {
  it("the policy routes down to two rungs (Haiku and Sonnet) — the population the rule must cover", () => {
    expect([...new Set(REQUIRED)].sort()).toEqual(
      [modelCapabilityRung(PAX_ROUTE_MODEL_HAIKU), modelCapabilityRung(PAX_ROUTE_MODEL_SONNET)].sort(),
    );
  });

  it("no rows → closed", () => {
    expect(derive([])).toMatchObject({ green: false, reason: "no_live_run_for_rung" });
  });

  it("passing live runs for both rungs → green, whichever id family names the model", () => {
    // The eval writes Anthropic ids (claude-haiku-4-5); routing uses OpenRouter ids.
    expect(derive([run({ modelKey: "claude-haiku-4-5" }), run({ modelKey: PAX_ROUTE_MODEL_SONNET })]))
      .toMatchObject({ green: true, reason: "green" });
  });

  it("one rung with no run → closed", () => {
    expect(derive([run({ modelKey: PAX_ROUTE_MODEL_HAIKU })])).toMatchObject({ green: false, reason: "no_live_run_for_rung" });
  });

  it("a run of a DIFFERENT rung never stands in for a missing one (an Opus pass certifies nothing about Haiku)", () => {
    expect(derive([run({ modelKey: PAX_ROUTE_MODEL_OPUS }), run({ modelKey: PAX_ROUTE_MODEL_SONNET })]))
      .toMatchObject({ green: false, reason: "no_live_run_for_rung" });
  });

  it("a stub run measured nothing and is ignored, even when it 'passed'", () => {
    expect(derive([run({ modelKey: PAX_ROUTE_MODEL_HAIKU, judgeMode: "stub" }), run({ modelKey: PAX_ROUTE_MODEL_SONNET })]))
      .toMatchObject({ green: false, reason: "no_live_run_for_rung" });
  });

  it("a run of a prompt version Pax does not serve is ignored", () => {
    const other = DEFAULT_PAX_PROMPT_VERSION === "v3" ? "v2" : "v3";
    expect(derive([run({ modelKey: PAX_ROUTE_MODEL_HAIKU, paxPromptVersion: other }), run({ modelKey: PAX_ROUTE_MODEL_SONNET })]))
      .toMatchObject({ green: false, reason: "no_live_run_for_rung" });
  });

  it("a NEWER failing run beats an older pass → closed", () => {
    expect(derive([
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU, createdAt: at("2027-01-01T00:00:00Z") }),
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU, passed: false, createdAt: at("2027-01-05T00:00:00Z") }),
      run({ modelKey: PAX_ROUTE_MODEL_SONNET }),
    ])).toMatchObject({ green: false, reason: "latest_live_run_failed" });
  });

  it("a newer pass after an older failure → green (rows in any order)", () => {
    expect(derive([
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU, createdAt: at("2027-01-05T00:00:00Z") }),
      run({ modelKey: PAX_ROUTE_MODEL_SONNET }),
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU, passed: false, createdAt: at("2027-01-01T00:00:00Z") }),
    ])).toMatchObject({ green: true });
  });
});

describe("the production path: routePaxModelForTurn reads the derived gate", () => {
  const turn = () => routePaxModelForTurn({
    organizationId: 1,
    tierCeilingModel: PAX_ROUTE_MODEL_OPUS,
    userText: "what's the flood zone?",
    surface: "test",
  });

  it("boots CLOSED: before any read, an eval-supported turn stays at the ceiling", () => {
    expect(currentDataGroundingEvalVerdict()).toMatchObject({ green: false, reason: "not_yet_read" });
    const r = turn();
    expect(r).toMatchObject({ model: PAX_ROUTE_MODEL_OPUS, downgraded: false, reason: "eval_not_green" });
  });

  it("with no database there is nothing to read: the gate stays closed", async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      await refreshDataGroundingEvalGate();
      expect(currentDataGroundingEvalVerdict()).toMatchObject({ green: false, reason: "no_database" });
      expect(isDataGroundingEvalGreen()).toBe(false);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });

  it("a failed first read stays closed", async () => {
    await refreshDataGroundingEvalGate(async () => { throw new Error("db down"); });
    expect(currentDataGroundingEvalVerdict()).toMatchObject({ green: false, reason: "read_failed" });
    expect(turn().downgraded).toBe(false);
  });

  it("an empty table keeps the ceiling", async () => {
    await refreshDataGroundingEvalGate(async () => []);
    expect(turn()).toMatchObject({ model: PAX_ROUTE_MODEL_OPUS, downgraded: false, reason: "eval_not_green" });
  });

  it("a failing latest run keeps the ceiling", async () => {
    await refreshDataGroundingEvalGate(async () => [
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU, passed: false }),
      run({ modelKey: PAX_ROUTE_MODEL_SONNET }),
    ]);
    expect(turn()).toMatchObject({ model: PAX_ROUTE_MODEL_OPUS, downgraded: false });
  });

  it("passing live runs for every routable rung, READ from the table, open the gate and the turn routes down", async () => {
    await refreshDataGroundingEvalGate(async () => [
      run({ modelKey: PAX_ROUTE_MODEL_HAIKU }),
      run({ modelKey: PAX_ROUTE_MODEL_SONNET }),
    ]);
    expect(turn()).toMatchObject({ model: PAX_ROUTE_MODEL_HAIKU, downgraded: true });
  });
});

describe("the population: no boolean-literal eval gate anywhere in server/ or shared/", () => {
  const GATE_NAME = /eval/i;
  const GATE_WORD = /green|pass/i;
  const FILE_FLOOR = 1800;

  /** Every `const <name> = true|false` whose name says eval + green/pass. */
  function literalGates(sf: ts.SourceFile): string[] {
    const found: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const name = n.name.text;
        const init = n.initializer;
        const isBoolLiteral = init.kind === ts.SyntaxKind.TrueKeyword || init.kind === ts.SyntaxKind.FalseKeyword;
        if (isBoolLiteral && GATE_NAME.test(name) && GATE_WORD.test(name)) {
          found.push(`${rel(sf.fileName)}::${name}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
  }

  it("finds none, over a floored population", { timeout: REPO_SWEEP_TIMEOUT_MS }, () => {
    const files = [...listServerSources(), ...listServerSources(path.join(REPO_ROOT, "shared"))];
    expect(files.length).toBeGreaterThanOrEqual(FILE_FLOOR);
    const hits = files.flatMap((f) => literalGates(parseSource(f, fs.readFileSync(f, "utf8"))));
    expect(hits).toEqual([]);
  });

  it("canary: the old shape is caught, and a comment naming it is not", () => {
    const sf = (src: string) => ts.createSourceFile("/repo/server/x.ts", src, ts.ScriptTarget.Latest, true);
    expect(literalGates(sf("export const DATA_GROUNDING_EVAL_GREEN = true;"))).toHaveLength(1);
    expect(literalGates(sf("const evalPassed = false;"))).toHaveLength(1);
    expect(literalGates(sf("// export const DATA_GROUNDING_EVAL_GREEN = true;\nconst x = 1;"))).toHaveLength(0);
    expect(literalGates(sf("const evalGreen = isDataGroundingEvalGreen();"))).toHaveLength(0);
  });
});
