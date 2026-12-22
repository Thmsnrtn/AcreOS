/**
 * Founder ruling 15 (2026-12-21): `recall_facts` is off the external MCP
 * surface, and stays fully available inside Pax.
 *
 * Pax recall is user-scoped (ruling 5): a fact is recalled for the signed-in
 * person it was remembered for. An API key is not a person, so an external
 * agent has nobody to recall for. The tool stays registered for Pax, which
 * always runs as a signed-in user.
 *
 * Every assertion here reads the REAL registry and the REAL dispatcher, not a
 * fixture. That way, putting the name back on the allowlist is what turns this
 * red, at the endpoint an external agent actually reaches.
 *
 * The population is every place an external agent learns or reaches the tool
 * list:
 *   1. POST /api/mcp `tools/list`  (server/mcp/streamableHttp.ts dispatch)
 *   2. POST /api/mcp `tools/call`  (same dispatch, by name)
 *   3. the public discovery file client/public/.well-known/llms.txt, which
 *      tells agents which tools exist. It had drifted to 34 tools, including
 *      remember_fact and spawn_subagent, which the endpoint has refused since
 *      2026-09-29. It is now pinned to the live surface below.
 * The stdio server (server/mcp/index.ts) and the legacy server/mcp-server.ts
 * register their own fixed tool sets. Neither has a memory tool; the last
 * test pins that.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { listExternalSafeIntents, isExternalSafeIntent, keyMaySatisfyIntent } from "../../server/mcp/safeIntents";
import { __mcpInternals } from "../../server/mcp/streamableHttp";
import { getIntent, getToolsForRoleFromRegistry } from "../../server/services/appIntents";
import { PAUSE_SAFE_TOOLS, toolDefinitions } from "../../server/ai/tools";
import { stripComments } from "../helpers/stripComments";

const ROOT = resolve(__dirname, "../..");
const { dispatch, JSONRPC_METHOD_NOT_FOUND } = __mcpInternals;

// A key holding every public read scope, the most an external agent can hold.
const ALL_READ = ["leads:read", "deals:read", "properties:read", "notes:read"];
const fullKey = { organization: { id: 1, name: "Ruling 15 Org" } as never, scopes: ALL_READ };

describe("ruling 15: recall_facts is not on the external MCP surface", () => {
  it("the external list reads the real registry (vacuity) and omits recall_facts", () => {
    const names = listExternalSafeIntents().map((i) => i.name);
    expect(names.length).toBeGreaterThan(10);
    expect(names).toContain("get_leads");
    expect(names).not.toContain("recall_facts");
  });

  it("the real intent is refused by the external rule, whatever scopes the key holds", () => {
    const intent = getIntent("recall_facts");
    expect(intent).toBeDefined();
    expect(isExternalSafeIntent(intent!)).toBe(false);
    expect(keyMaySatisfyIntent(intent!, ALL_READ)).toBe(false);
  });

  it("tools/list at the endpoint never lists it, even to a key holding every read scope", async () => {
    const res = (await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, fullKey)) as any;
    const names: string[] = res.result.tools.map((t: { name: string }) => t.name);
    expect(names.length).toBeGreaterThan(10);
    expect(names).not.toContain("recall_facts");
  });

  it("tools/call at the endpoint answers method-not-found, as for a tool that does not exist", async () => {
    const res = (await dispatch(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall_facts", arguments: {} } },
      fullKey,
    )) as any;
    expect(res.result).toBeUndefined();
    expect(res.error.code).toBe(JSONRPC_METHOD_NOT_FOUND);
  });
});

describe("ruling 15: recall_facts stays inside Pax", () => {
  it("is still a registered intent with a handler", () => {
    const intent = getIntent("recall_facts");
    expect(intent?.name).toBe("recall_facts");
    expect(typeof intent?.handler).toBe("function");
    expect(toolDefinitions.recall_facts?.name).toBe("recall_facts");
  });

  it("every Pax role that remembers can still recall", () => {
    for (const role of ["executive", "assistant", "acquisitions", "underwriting", "marketing", "research"]) {
      const names = getToolsForRoleFromRegistry(role).map((t) => t.function.name);
      expect(names, role).toContain("recall_facts");
    }
  });

  it("is still pause-safe inside Pax (a read, not an action)", () => {
    expect(PAUSE_SAFE_TOOLS.has("recall_facts")).toBe(true);
  });
});

describe("the public discovery file names exactly the tools the endpoint serves", () => {
  const llms = readFileSync(resolve(ROOT, "client/public/.well-known/llms.txt"), "utf8");
  const heading = llms.match(/^### Read-mostly tools exposed over MCP \((\d+)\)$/m);
  const section = llms.split(/^### Read-mostly tools exposed over MCP.*$/m)[1]?.split(/^## /m)[0] ?? "";
  const listed = [...section.matchAll(/^- ([a-z0-9_]+) — /gm)].map((m) => m[1]).sort();

  it("finds the tool section (vacuity: a reworded heading cannot pass as an empty list)", () => {
    expect(heading).not.toBeNull();
    expect(listed.length).toBeGreaterThan(10);
    expect(Number(heading![1])).toBe(listed.length);
  });

  it("lists the live external surface, no more and no fewer", () => {
    const live = listExternalSafeIntents().map((i) => i.name).sort();
    expect(listed).toEqual(live);
    expect(listed).not.toContain("recall_facts");
    expect(listed).not.toContain("remember_fact");
    expect(listed).not.toContain("spawn_subagent");
  });
});

describe("the other MCP servers register no memory tool", () => {
  for (const file of ["server/mcp/index.ts", "server/mcp-server.ts"]) {
    it(file, () => {
      const src = stripComments(readFileSync(resolve(ROOT, file), "utf8"));
      expect(src.length).toBeGreaterThan(1000);
      expect(src).not.toMatch(/["'`](recall_facts|remember_fact)["'`]/);
    });
  }
});
