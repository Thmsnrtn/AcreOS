/**
 * A Pax loop runs only the tools it offered the model.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * The main chat (`processChat`, `processChatStream`) offers a per-role list
 * and drops land-knowledge retrieval when its flag is off; each VA agent
 * offers its own short list (the executive briefing agent: six reads). Both
 * loops then handed whatever name the model returned to `executeTool`, which
 * runs anything in the catalog. The offer was the only scope, and an offer is
 * a suggestion to the model, not a boundary. The support resolver had the same
 * shape and was cured on 2026-12-08 (`supportResolverRunsOnlyItsScope.test.ts`).
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * Each model-named dispatch is one expression (server/ai/offeredTools.ts):
 *   refuseUnofferedTool(offeredTools, name, org.id) ?? await executeTool(name, …)
 * The refusal is null only when `name` is in the set read off the very list
 * sent to the model; otherwise it stands in for the result and `executeTool`
 * is never reached. `executeTool` stays the call at the site, so the gates
 * that follow the chat into the catalog (the AI-origin graph, the purpose
 * ledger census, the Stop and sub-agent parses) read the same code they did.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 * 1. The helper, in both directions.
 * 2. The VA agents, behaviourally: every agent profile, driven by a model that
 *    names every REAL catalog tool it was not offered. None may run. The offer
 *    is read from the model request itself, not from a copy of the profile.
 * 3. executive.ts, by TypeScript parse (driving processChat needs a provider
 *    client and the whole registry; `paxSubagentActsForItsSpawner` set the
 *    precedent): every model-named `executeTool` is the right side of that
 *    `??`, its left side refuses the SAME name, and the offered set it checks
 *    is built from the identifier the same function sends the model as `tools`. Built from anything else (the
 *    full catalog, a wider role) it would be a boundary in name only.
 * 4. The population: every call of `executeTool` or `executeSupportTool` in
 *    server/ whose tool name is not a string literal
 *    is in REGISTER with its disposition. A new model loop that dispatches a
 *    model-supplied name without the scope fails here, in a file nobody
 *    thought to list.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

const H = vi.hoisted(() => {
  const executed: string[] = [];
  return {
    executed,
    calls: [] as Array<{ name: string; args: unknown; options: unknown }>,
    agentRow: { id: 501, agentType: "executive", organizationId: 77 },
    org: { id: 77, name: "Scope Land", isFounder: false },
  };
});

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/ai/tools", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/ai/tools")>();
  return {
    ...real,
    executeTool: vi.fn(async (name: string, args: unknown, _org: unknown, options: unknown) => {
      H.executed.push(name);
      H.calls.push({ name, args, options });
      return { success: true, data: { ran: name } };
    }),
  };
});
vi.mock("../../server/storage", () => ({
  storage: {
    getOrganization: vi.fn(async () => H.org),
    getVaAgentByType: vi.fn(async (_o: number, t: string) => ({ ...H.agentRow, agentType: t })),
    updateVaAgent: vi.fn(async () => undefined),
    createVaAction: vi.fn(async (a: Record<string, unknown>) => ({ id: 1, ...a })),
    logActivity: vi.fn(async () => undefined),
  },
}));
vi.mock("../../server/storage/vaBriefingFigures", () => ({ vaBriefingFigures: vi.fn() }));
const model = vi.hoisted(() => ({
  pick: (_offered: string[]) => [] as string[],
  offered: [] as string[],
  requests: [] as Array<{ tools?: Array<{ function?: { name?: string } }>; messages: Array<Record<string, unknown>> }>,
}));
vi.mock("../../server/services/aiSpendGuard", () => ({
  assertAiSpendAllowed: vi.fn(async () => undefined),
  meteredChatCompletion: vi.fn(async (_client: unknown, req: (typeof model.requests)[number]) => {
    model.requests.push(JSON.parse(JSON.stringify(req)));
    if (model.requests.length === 1) {
      model.offered = (req.tools ?? []).map((t) => String(t.function?.name));
      const names = model.pick(model.offered);
      if (names.length > 0) {
        return {
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: names.map((n, i) => ({ id: `c${i}`, type: "function", function: { name: n, arguments: "{}" } })),
            },
          }],
        };
      }
    }
    return { choices: [{ message: { role: "assistant", content: "ANALYSIS: done\nACTIONS: none\nRECOMMENDATION: none" } }] };
  }),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { executeTool, toolDefinitions } from "../../server/ai/tools";
import { offeredToolNames, refuseUnofferedTool } from "../../server/ai/offeredTools";
import { vaAgentService, VA_AGENT_PROFILES, type VaAgentType } from "../../server/ai/vaService";
import type { Organization } from "@shared/schema";

// It walks every file under server/ (the population in section 4).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ORG = H.org as unknown as Organization;
const CATALOG = Object.keys(toolDefinitions as Record<string, unknown>);
const AGENTS = Object.keys(VA_AGENT_PROFILES) as VaAgentType[];

beforeEach(() => {
  H.executed.length = 0;
  H.calls.length = 0;
  model.requests.length = 0;
  model.offered = [];
  model.pick = () => [];
  vi.mocked(executeTool).mockClear();
  process.env.AI_INTEGRATIONS_OPENAI_API_KEY ||= "test-placeholder-not-a-key";
});

// ── 1. The helper ───────────────────────────────────────────────────────────

describe("refuseUnofferedTool", () => {
  it("reads the offer off the list itself, and nothing else", () => {
    const offered = offeredToolNames([
      { function: { name: "get_leads" } },
      { function: { name: "" } },
      { function: null },
      {},
      { function: { name: "get_notes" } },
    ]);
    expect([...offered].sort()).toEqual(["get_leads", "get_notes"]);
    expect(offeredToolNames(undefined).size).toBe(0);
  });

  it("a tool that was not offered is refused in the standard shape, and the model is told", () => {
    const r = refuseUnofferedTool(new Set(["get_leads"]), "send_email", 77);
    expect(r).not.toBeNull();
    expect(r!.success).toBe(false);
    expect(r!.error).toMatch(/did not run/);
    expect(r!.refusal.what).toBe("That tool did not run");
  });

  it("an empty offer refuses every catalog tool", () => {
    for (const name of CATALOG) expect(refuseUnofferedTool(new Set(), name, 77), name).not.toBeNull();
  });

  it("an offered tool is not refused (positive control)", () => {
    const offered = new Set(CATALOG);
    for (const name of CATALOG) expect(refuseUnofferedTool(offered, name, 77), name).toBeNull();
  });
});

// ── 2. The VA agents, behaviourally ─────────────────────────────────────────

describe("every VA agent runs only what it was offered", () => {
  it("reads a real population (vacuity)", () => {
    expect(CATALOG.length).toBeGreaterThanOrEqual(110); // 123 measured 2026-12-16
    expect(AGENTS.length).toBeGreaterThanOrEqual(6);
  });

  for (const agentType of ["executive", "sales", "acquisitions", "marketing", "collections", "research"] as VaAgentType[]) {
    it(`${agentType}: no catalog tool outside its offer runs`, async () => {
      model.pick = (offered) => CATALOG.filter((n) => !offered.includes(n));
      const result = await vaAgentService.processAgentTask(77, agentType, "Review the account.");
      // The offer was read from the request the model received.
      expect(model.offered.length, "the agent offered nothing").toBeGreaterThan(0);
      expect(model.offered.filter((n) => !CATALOG.includes(n))).toEqual([]);
      const outOfScope = CATALOG.filter((n) => !model.offered.includes(n));
      expect(outOfScope.length, "the population this test reads").toBeGreaterThanOrEqual(100);

      expect(H.executed).toEqual([]);
      const toolMessages = model.requests[1]!.messages.filter((m) => m.role === "tool");
      expect(toolMessages).toHaveLength(outOfScope.length);
      for (const m of toolMessages) {
        expect(String(m.content)).toMatch(/did not run/);
      }
      // A refused name is not reported as a tool the agent used.
      expect(result.toolsUsed).toEqual([]);
    });
  }

  it("an offered tool still runs (positive control: a loop that runs nothing is not 'scoped')", async () => {
    model.pick = (offered) => [offered[0]!];
    const result = await vaAgentService.processAgentTask(77, "executive", "Review the account.");
    expect(H.executed).toEqual([model.offered[0]]);
    expect(result.toolsUsed).toEqual([model.offered[0]]);
  });
});

// ── 3 + 4. The parse and the population ─────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");
const DISPATCH = new Set(["executeTool", "executeSupportTool"]);

type Site = { file: string; line: number; callee: string; nameArg: string; node: ts.CallExpression; sf: ts.SourceFile };

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Every dispatch call in server/ whose tool name is not a string literal. */
function nonLiteralSites(): Site[] {
  const sites: Site[] = [];
  for (const abs of walk(path.join(ROOT, "server"))) {
    const src = fs.readFileSync(abs, "utf8");
    if (!/\bexecute(?:Support)?Tool\s*\(/.test(stripComments(src))) continue;
    const sf = ts.createSourceFile(abs, src, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && DISPATCH.has(n.expression.text)) {
        const callee = n.expression.text;
        const nameArg = n.arguments[0];
        if (nameArg && !ts.isStringLiteralLike(nameArg)) {
          sites.push({
            file: path.relative(ROOT, abs).split(path.sep).join("/"),
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            callee,
            nameArg: nameArg.getText(sf),
            node: n,
            sf,
          });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return sites;
}

/**
 * Every place in server/ a tool runs under a name that is not a literal, by
 * file and callee, with how its scope is held. Counts are exact: a new site
 * is a decision, and it is made here.
 */
const REGISTER: Record<string, { callee: string; count: number; held: string }> = {
  "server/ai/executive.ts": { callee: "executeTool", count: 4, held: "behind refuseUnofferedTool; parse below" },
  "server/ai/vaService.ts": { callee: "executeTool", count: 1, held: "behind refuseUnofferedTool; behaviour above, parse below" },
  "server/ai/paxSupportResolver.ts": { callee: "executeSupportTool", count: 1, held: "RESOLVER_TOOL_SET at dispatch; supportResolverRunsOnlyItsScope.test.ts" },
  "server/ai/supportAgent.ts": { callee: "executeSupportTool", count: 1, held: "the interactive agent is offered the whole support catalog; pinned below" },
  "server/services/paxAskExecutors.ts#executeTool": { callee: "executeTool", count: 1, held: "replays a stored ask a person approved; the name was dispatched when the ask was minted" },
  "server/services/paxAskExecutors.ts#executeSupportTool": { callee: "executeSupportTool", count: 1, held: "replays a stored ask a person approved" },
  "server/services/appIntents/catalog.ts": { callee: "executeTool", count: 1, held: "registry handler; the name is bound at registration, and external dispatch is scoped in mcp/streamableHttp.ts" },
  "server/services/negotiationOrchestrator.ts": { callee: "executeTool", count: 1, held: "a local executor whose switch is its own catalog; unknown names return Unknown tool" },
};

/** The loops whose model-named dispatch must sit behind the offer. */
const GUARDED = new Set(["server/ai/executive.ts", "server/ai/vaService.ts"]);

function registerKey(s: Site): string {
  const both = REGISTER[`${s.file}#${s.callee}`];
  return both ? `${s.file}#${s.callee}` : s.file;
}

describe("every non-literal tool dispatch in server/ is accounted for", () => {
  const sites = nonLiteralSites();

  it("reads a real population (vacuity, per member)", () => {
    expect(sites.length).toBeGreaterThanOrEqual(11);
    for (const [key, entry] of Object.entries(REGISTER)) {
      const found = sites.filter((s) => registerKey(s) === key && s.callee === entry.callee);
      expect(found.length, `${key}: the parser found ${found.length} ${entry.callee} site(s), the register says ${entry.count}`).toBe(entry.count);
    }
  });

  it("no site is outside the register", () => {
    const unlisted = sites.filter((s) => {
      const entry = REGISTER[registerKey(s)];
      return !entry || entry.callee !== s.callee;
    });
    expect(
      unlisted.map((s) => `${s.file}:${s.line} ${s.callee}(${s.nameArg}, …)`),
      "a tool runs here under a name that is not a literal. If the name comes from a model, " +
        "guard it with `refuseUnofferedTool(offered, name, orgId) ?? await executeTool(name, …)`; otherwise register it with how its scope is held",
    ).toEqual([]);
  });

  it("no model loop dispatches a model-named tool except behind the offer", () => {
    for (const s of sites) {
      if (s.callee === "executeTool" && /\btoolCall\.function\.name\b/.test(s.nameArg) && !GUARDED.has(s.file)) {
        expect(s.file, `${s.file}:${s.line} runs toolCall.function.name with no offer check`).toBe(
          "server/services/negotiationOrchestrator.ts",
        );
      }
    }
  });

  it("in the offer-scoped loops, every executeTool is the right side of `refuseUnofferedTool(offer, sameName, …) ??`", () => {
    const scoped = sites.filter((s) => GUARDED.has(s.file));
    expect(scoped.length).toBe(5);
    for (const s of scoped) {
      const where = `${s.file}:${s.line}`;
      // executeTool(…) ← await ← the right side of `??`.
      const awaited = s.node.parent;
      expect(ts.isAwaitExpression(awaited), `${where}: executeTool is not awaited directly`).toBe(true);
      const bin = awaited.parent;
      expect(
        ts.isBinaryExpression(bin) && bin.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && bin.right === awaited,
        `${where}: executeTool is not the right side of a \`??\``,
      ).toBe(true);
      const left = (bin as ts.BinaryExpression).left;
      expect(
        ts.isCallExpression(left) && left.expression.getText(s.sf) === "refuseUnofferedTool",
        `${where}: the left side of the \`??\` is not refuseUnofferedTool(…)`,
      ).toBe(true);
      const guard = left as ts.CallExpression;
      // It refuses the same name the dispatch runs.
      expect(guard.arguments[1]?.getText(s.sf), `${where}: the guard checks a different name`).toBe(s.nameArg);

      // The enclosing function.
      let fn: ts.Node | undefined = s.node.parent;
      while (fn && !(ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn))) fn = fn.parent;
      expect(fn, `${where} sits in no named function`).toBeDefined();

      const offeredId = guard.arguments[0]!;
      expect(ts.isIdentifier(offeredId), `${where}: the offer is not a named set`).toBe(true);
      const offeredName = (offeredId as ts.Identifier).text;

      // Its declaration in the same function: `const <offered> = offeredToolNames(<tools>)`.
      let builtFrom: string | null = null;
      let declared = 0;
      const sentAsTools = new Set<string>();
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === offeredName) {
          declared++;
          const init = n.initializer;
          if (init && ts.isCallExpression(init) && init.expression.getText(s.sf) === "offeredToolNames" &&
              init.arguments.length === 1 && ts.isIdentifier(init.arguments[0]!)) {
            builtFrom = (init.arguments[0] as ts.Identifier).text;
          }
        }
        // What the function hands the model as `tools`: `tools: X`, `tools: X.length > 0 ? X : undefined`, or `tools,`.
        if (ts.isPropertyAssignment(n) && n.name.getText(s.sf) === "tools") {
          const v = n.initializer;
          if (ts.isIdentifier(v)) sentAsTools.add(v.text);
          if (ts.isConditionalExpression(v) && ts.isIdentifier(v.whenTrue)) sentAsTools.add(v.whenTrue.text);
        }
        if (ts.isShorthandPropertyAssignment(n) && n.name.text === "tools") sentAsTools.add("tools");
        ts.forEachChild(n, visit);
      };
      visit(fn!);

      expect(declared, `${where}: ${offeredName} is declared ${declared} times in its function`).toBe(1);
      expect(builtFrom, `${where}: ${offeredName} is not offeredToolNames(<identifier>)`).not.toBeNull();
      expect(sentAsTools.size, `${where}: the function sends the model no tools list this test can read`).toBeGreaterThan(0);
      expect(
        [...sentAsTools],
        `${where}: the offer is built from ${builtFrom}, but the model is sent ${[...sentAsTools].join(", ")}`,
      ).toEqual([builtFrom]);
    }
  });

  it("the interactive support agent's exemption is true: it is offered the whole support catalog", () => {
    const s = sites.find((x) => x.file === "server/ai/supportAgent.ts")!;
    let fn: ts.Node | undefined = s.node.parent;
    while (fn && !ts.isFunctionDeclaration(fn)) fn = fn.parent;
    let toolsInit: string | null = null;
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "tools" && n.initializer) {
        toolsInit = n.initializer.getText(s.sf);
      }
      ts.forEachChild(n, visit);
    };
    visit(fn!);
    expect(toolsInit, "the support agent's tools list moved; re-decide its register line").not.toBeNull();
    expect(toolsInit!).toMatch(/^Object\.values\(supportToolDefinitions\)\.map\(/);
    // A narrowed offer would make this exemption a hole: it would need the scope.
    expect(toolsInit!).not.toMatch(/\.filter\(/);
  });
});
