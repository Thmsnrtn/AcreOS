/**
 * Founder ruling 2026-12-20 (#1043 7889212889, bundle Slice 2 option A): the
 * founder console loads no PostHog. Product analytics measure customers; the
 * founder is not one, and posthog-js was ~108 KB of the founder bundle.
 *
 * The founder build swaps client/src/lib/analytics.ts for the no-op twin
 * client/src/lib/analytics.founder.ts at RESOLVE time, so every importer —
 * `@/lib/analytics`, `./lib/analytics`, `../lib/analytics`, an aliased import —
 * is covered by the one rule, and no importer has to remember it.
 *
 * These pins read the real `buildConfig()` object and the real plugin, not
 * the config file's text. The built-output proof is the founder chunk-graph
 * check in scripts/check-bundle-size.js (see bundleBudgetIsDownOnly.test.ts).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { buildConfig, founderNoAnalyticsPlugin } from "../../vite.config";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const REAL = path.join(ROOT, "client/src/lib/analytics.ts");
const TWIN = path.join(ROOT, "client/src/lib/analytics.founder.ts");

function exportedNames(file: string): string[] {
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const st of src.statements) {
    const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) : undefined;
    const exported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && (ts.isFunctionDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) && st.name) {
      names.push(st.name.text);
    } else if (exported && ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) names.push(d.name.text);
    } else if (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) names.push(e.name.text);
    }
  }
  return names.sort();
}

function pluginNames(output: "customer" | "founder"): string[] {
  // Hand-rolled flatten: Array#flat(Infinity) over vite's PluginOption type is
  // "excessively deep" for tsc (tests-typecheck gate).
  const flatten = (x: unknown): unknown[] => (Array.isArray(x) ? x.flatMap(flatten) : [x]);
  return flatten(buildConfig(output).plugins ?? [])
    .filter(Boolean)
    .map((p) => (p as { name?: string }).name ?? "");
}

type Resolve = (source: string, importer?: string) => Promise<{ id: string } | null>;
async function resolveThroughPlugin(source: string, importer: string | undefined, fake: Resolve) {
  const plugin = founderNoAnalyticsPlugin();
  const hook = plugin.resolveId as unknown as (this: { resolve: Resolve }, s: string, i: string | undefined, o: object) => Promise<string | null>;
  return hook.call({ resolve: (s, i) => fake(s, i) }, source, importer, {});
}

describe("the founder console loads no PostHog (ruling 7889212889, Slice 2A)", () => {
  it("the no-op twin exports exactly what the real module exports, so no founder importer breaks", () => {
    const real = exportedNames(REAL);
    expect(real.length).toBeGreaterThanOrEqual(6); // vacuity: the parser found the real exports
    expect(exportedNames(TWIN)).toEqual(real);
  });

  it("the twin imports nothing at runtime — no posthog-js, no real analytics module", () => {
    const code = stripComments(readFileSync(TWIN, "utf8"));
    expect(code).not.toMatch(/posthog/i);
    const runtimeImports = [...code.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(runtimeImports).toEqual([]);
    expect(code).not.toMatch(/\bimport\s*\(/);
  });

  it("the real module is still the one that loads posthog-js (the twin is a swap, not a silent rename)", () => {
    expect(stripComments(readFileSync(REAL, "utf8"))).toMatch(/from\s+["']posthog-js(\/[^"']*)?["']/);
  });

  it("the founder build carries the swap plugin and the customer build does not", () => {
    expect(pluginNames("founder")).toContain("acreos-founder-no-analytics");
    expect(pluginNames("customer")).not.toContain("acreos-founder-no-analytics");
  });

  it("every spelling that resolves to the real module is redirected to the twin", async () => {
    const fake: Resolve = async (s) =>
      /(^|\/|@\/)lib\/analytics$/.test(s) ? { id: REAL } : s === "posthog-js" ? { id: path.join(ROOT, "node_modules/posthog-js/dist/module.js") } : null;
    for (const [source, importer] of [
      ["@/lib/analytics", path.join(ROOT, "client/src/FounderApp.tsx")],
      ["./lib/analytics", path.join(ROOT, "client/src/founder-main.tsx")],
      ["../lib/analytics", path.join(ROOT, "client/src/hooks/use-auth.ts")],
    ] as const) {
      expect(await resolveThroughPlugin(source, importer, fake)).toBe(TWIN);
    }
  });

  it("a query suffix on the resolved id does not slip past the swap", async () => {
    const fake: Resolve = async () => ({ id: `${REAL}?v=abc123` });
    expect(await resolveThroughPlugin("@/lib/analytics", path.join(ROOT, "client/src/App.tsx"), fake)).toBe(TWIN);
  });

  it("anything else is left alone, including a module whose name merely contains 'analytics'", async () => {
    const other = path.join(ROOT, "client/src/lib/analytics-events.ts");
    const fake: Resolve = async (s) => (s.includes("analytics-events") ? { id: other } : { id: path.join(ROOT, "client/src/lib/x.ts") });
    const importer = path.join(ROOT, "client/src/App.tsx");
    expect(await resolveThroughPlugin("@/lib/analytics-events", importer, fake)).toBeNull();
    expect(await resolveThroughPlugin("@/lib/telemetry", importer, fake)).toBeNull();
    expect(await resolveThroughPlugin("@/lib/analytics", undefined, fake)).toBeNull(); // an entry, not an import
  });
});
