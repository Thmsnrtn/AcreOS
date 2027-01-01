/**
 * Every place that counts one of the customer's monthly Pax messages follows
 * founder ruling 24 (2026-12-22, #1043): a failed answer is taken back.
 *
 * The behaviour is proved in paxFailedAnswersAreFree.realdb.test.ts. This
 * reads the whole of server/ so a new writer cannot skip the rule:
 *   - an `ai_request` event, or any event whose type is not a plain string, is
 *     written only by paxMessageCount.ts; nothing else inserts usage events;
 *   - every place that is handed a counted message, by countPaxMessage or by a
 *     function that passes one on, is listed here, and takes it back on the
 *     ordinary path and in its catch.
 * Parsed, not searched, so a comment naming a call is not a call.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const OWNER = "server/services/paxMessageCount.ts";
const REPO = "server/storage/workspaceActivityRepo.ts";
/** Functions that hand their caller a counted message, and the file of each that passes one on. */
const COUNTS = ["countPaxMessage", "startPaxTurn", "startScheduledTurn"];
const PASSES_ON = ["server/services/paxTurnStart.ts", "server/services/scheduledPromptStops.ts"];
/** file → how many places in it are handed a counted message and keep it. */
const COUNTED: Record<string, number> = {
  "server/services/task-runner.ts": 1,
  "server/routes-ai.ts": 2,
  "server/routes-campaigns.ts": 1,
  "server/routes-document-intelligence.ts": 1,
  "server/routes-leads.ts": 1,
};

function sources(dir = path.join(ROOT, "server")): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.(test|spec|d)\.ts$/.test(e.name) ? [p] : [];
  });
}

const nameOf = (c: ts.CallExpression) =>
  ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : ts.isIdentifier(c.expression) ? c.expression.text : "";

function scan(file: string, text: string) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const writers: string[] = [];
  const counts: Array<{ onPath: boolean; inCatch: boolean }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = nameOf(node);
      const [first, type] = node.arguments;
      // The data-source broker's private trackUsage(sourceId, cents, hit) is another thing.
      const isStorage = ts.isPropertyAccessExpression(node.expression) && node.expression.expression.kind !== ts.SyntaxKind.ThisKeyword;
      if (name === "trackUsage" && isStorage && !(type && ts.isStringLiteralLike(type) && type.text !== "ai_request")) writers.push("trackUsage");
      if (name === "insert" && first?.getText(sf).endsWith("usageEvents")) writers.push("insert");
      if (COUNTS.includes(name)) {
        let t: ts.Node | undefined = node.parent;
        while (t && !(ts.isTryStatement(t) && node.pos >= t.tryBlock.pos && node.end <= t.tryBlock.end)) t = t.parent;
        const settles = (block: ts.Node | undefined, after = 0) => {
          let found = false;
          const look = (n: ts.Node) => {
            if (ts.isCallExpression(n) && nameOf(n) === "settle" && n.pos > after && ts.isAwaitExpression(n.parent)) found = true;
            ts.forEachChild(n, look);
          };
          if (block) look(block);
          return found;
        };
        const tryNode = t as ts.TryStatement | undefined;
        counts.push({ onPath: settles(tryNode?.tryBlock, node.end), inCatch: settles(tryNode?.catchClause) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { writers, counts };
}

describe("every counted Pax message can be taken back", () => {
  const found = sources().map((f) => {
    const rel = path.relative(ROOT, f).replaceAll("\\", "/");
    return { rel, ...scan(rel, fs.readFileSync(f, "utf8")) };
  });

  it("only paxMessageCount.ts writes an ai_request event", () => {
    expect(found.length).toBeGreaterThan(1000);
    const writers = Object.fromEntries(found.filter((f) => f.writers.length).map((f) => [f.rel, f.writers]));
    expect(writers, "count the message through countPaxMessage, so a failed answer is taken back").toEqual({
      [OWNER]: ["trackUsage", "trackUsage"],
      [REPO]: ["insert"],
    });
  });

  it("every place that counts one is listed, and settles on both ways out", () => {
    for (const rel of PASSES_ON) expect(found.find((f) => f.rel === rel)?.counts, rel).toHaveLength(1);
    const callers = found.filter((f) => f.counts.length && !PASSES_ON.includes(f.rel));
    expect(Object.fromEntries(callers.map((f) => [f.rel, f.counts.length])), "a new caller: prove its failure path, then list it").toEqual(COUNTED);
    for (const f of callers) {
      for (const c of f.counts) expect(c, f.rel).toEqual({ onPath: true, inCatch: true });
    }
  });

  it("the scan sees each shape it forbids, and not a comment about one", () => {
    const of = (src: string) => scan("x.ts", src);
    expect(of('storage.trackUsage(o.id, "ai_request")').writers).toEqual(["trackUsage"]);
    expect(of("const E = 'ai_request'; storage.trackUsage(o.id, E, 1)").writers).toEqual(["trackUsage"]);
    expect(of("tx.insert(schema.usageEvents).values({})").writers).toEqual(["insert"]);
    expect(of('storage.trackUsage(o.id, "sms_sent"); // trackUsage(o.id, "ai_request")').writers).toEqual([]);
    expect(of("async () => { try { await countPaxMessage(1); await m.settle('x'); } catch { } }").counts).toEqual([{ onPath: true, inCatch: false }]);
    expect(of("async () => { try { await countPaxMessage(1); } catch { await m.settle('x'); } }").counts).toEqual([{ onPath: false, inCatch: true }]);
  });
});
