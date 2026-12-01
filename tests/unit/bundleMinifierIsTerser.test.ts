/**
 * The client bundles are minified with terser, not Vite's esbuild default
 * (bundle diet, 2026-12-01). Terser's compress passes shrink the same module
 * graph — measured on main 90f2dd0e, customer output: 8,132,563 B (esbuild)
 * -> 8,095,603 B (terser). Two things must stay true:
 *
 *   1. the minifier is set in the config BOTH outputs are built from — read
 *      from the real `buildConfig()` object, not from the file's text, so a
 *      commented-out or misspelled setting fails here;
 *   2. terser is a declared devDependency. Before this change it existed only
 *      as vite's optional peer, so a lockfile prune could have removed the
 *      very package the build names — the build would then fail (or worse,
 *      silently fall back) with nothing pointing at the cause. Anyone who
 *      wants esbuild back removes the setting AND this test together.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildConfig } from "../../vite.config";

const ROOT = path.join(__dirname, "../..");

describe("client bundles are minified with terser for both outputs", () => {
  for (const output of ["customer", "founder"] as const) {
    it(`${output} build`, () => {
      expect(buildConfig(output).build?.minify).toBe("terser");
    });
  }

  it("terser is a declared devDependency", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    expect(pkg.devDependencies?.terser).toBeTruthy();
  });
});
