/**
 * BD-7 (bundle diet, 2026-12): recharts is fully retired — every chart in
 * the app renders through the in-house SVG kit in
 * client/src/components/ui/chart.tsx (d3 math only), and the library is
 * out of both bundles. This gate pins the retirement so the dependency
 * can never silently creep back:
 *
 *   1. No file under client/src or design-system/src imports recharts
 *      (static, dynamic, or require). Comments naming the library are
 *      fine — stripComments runs first, as in the BD-2 gate.
 *   2. package.json declares no recharts, and package-lock.json carries
 *      no node_modules/recharts entry (the chunk-graph leg of the gate
 *      is the production build itself: with no importer and no manual
 *      chunk rule, no vendor-charts chunk can be emitted).
 *   3. vite.config.ts carries no recharts wiring: the shared-Babel-helpers
 *      plugin that existed only to dedupe recharts' inlined helpers
 *      (script/vite-shared-babel-helpers.ts, retired with the library)
 *      and the 'vendor-charts' manualChunks rule are both gone.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.join(__dirname, "../..");
const KIT = path.join(ROOT, "client/src/components/ui/chart.tsx");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name) && !/\.test\./.test(name)) out.push(p);
  }
  return out;
}

describe("recharts is not imported or declared anywhere", () => {
  const files = [
    ...walk(path.join(ROOT, "client/src")),
    ...walk(path.join(ROOT, "design-system/src")),
  ];
  const RECHARTS_IMPORT =
    /\bfrom\s+["']recharts(?:\/|["'])|\bimport\s*\(\s*["']recharts(?:\/|["'])|\brequire\s*\(\s*["']recharts(?:\/|["'])|\bimport\s+["']recharts(?:\/|["'])/;

  it("reads the source population (vacuity floor)", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files).toContain(KIT);
  });

  it("no source file imports recharts", () => {
    const importers = files
      .filter((f) => RECHARTS_IMPORT.test(stripComments(readFileSync(f, "utf8"))))
      .map((f) => path.relative(ROOT, f));
    expect(importers).toEqual([]);
  });

  it("package.json declares no recharts", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const declared = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ].filter((name) => name === "recharts" || name.startsWith("recharts/"));
    expect(declared).toEqual([]);
  });

  it("package-lock.json carries no recharts package entry", () => {
    const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8")) as {
      packages?: Record<string, unknown>;
    };
    const entries = Object.keys(lock.packages ?? {}).filter(
      (key) => key === "node_modules/recharts" || key.startsWith("node_modules/recharts/"),
    );
    expect(entries).toEqual([]);
  });

  it("vite.config.ts carries no recharts wiring", () => {
    const config = readFileSync(path.join(ROOT, "vite.config.ts"), "utf8");
    expect(config).not.toContain("recharts");
    expect(config).not.toContain("vendor-charts");
  });
});
