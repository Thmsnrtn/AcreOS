/**
 * The email-shape check is linear, answers exactly what the regex it replaced
 * answered, and that regex cannot come back.
 *
 * `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` is quadratic when the domain holds many dots
 * and the input fails late; two of its four copies (the send path's recipient
 * check and lead enrichment) ran on unbounded input (G-1 internal review,
 * polynomial-redos class). `isEmailShape` (shared/security/emailShape.ts) is
 * now the one shape check.
 *
 *   1. Differential fuzz against the ORIGINAL regex, kept here as the oracle.
 *   2. 1 MB of the regex's worst case in well under 100 ms.
 *   3. POPULATION: no production source under server/, shared/ or client/src
 *      holds the quadratic core `[^\s@]+\.[^\s@]+` in code (comments
 *      stripped by a real scan), over a floor of files, with a canary for
 *      the scan; and the four former sites each call isEmailShape.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { isEmailShape } from "../../shared/security/emailShape";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ORACLE = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

describe("isEmailShape answers exactly what the regex answered", () => {
  it("on hand-picked shapes", () => {
    const cases = [
      "a@b.c", "ada@example.com", "a.b@c.d.e", "@b.c", "a@.c", "a@b.", "a@b", "a@@b.c", "a@b@c.d", "a b@c.d",
      "a@b .c", "a@b.c\n", "\ta@b.c", "a@b..c", "a@..c", "a@b .c", "a@b c.d", "", "@", "a@", "a@.",
      "a@b.c.", "a@.b.c", "x@y.z　", "ü@ß.de",
    ];
    for (const s of cases) expect(isEmailShape(s), JSON.stringify(s)).toBe(ORACLE(s));
  });

  it("on 60,000 fuzzed strings", () => {
    const r = rng(0xe3a11);
    const alphabet = ["a", "Z", "1", "@", ".", " ", "\t", "\n", " ", " ", "﻿", "-", "_", "+"];
    for (let i = 0; i < 60_000; i++) {
      let s = "";
      const n = Math.floor(r() * 10);
      for (let j = 0; j < n; j++) s += alphabet[Math.floor(r() * alphabet.length)];
      expect(isEmailShape(s), JSON.stringify(s)).toBe(ORACLE(s));
    }
  });
});

describe("isEmailShape is linear", () => {
  it.each([
    ["dotted domain failing late", "a@" + "a.".repeat(512 * 1024) + "@"],
    ["dotted domain with trailing space", "a@" + ".".repeat(1024 * 1024) + " "],
    ["at-signs only", "@".repeat(1024 * 1024)],
  ])("%s at 1 MB", (_label, s) => {
    const t = performance.now();
    expect(isEmailShape(s)).toBe(false);
    expect(performance.now() - t).toBeLessThan(100);
  });
});

// ── Population: the quadratic core may not return in production code ────────
const ROOT = path.resolve(__dirname, "../..");
const SCAN_DIRS = ["server", "shared", "client/src"];
const FILE_FLOOR = 2_000;
const QUADRATIC_CORE = "[^\\s@]+\\.[^\\s@]+";
const FORMER_SITES = [
  "server/services/emailService.ts",
  "server/services/leadEnrichment.ts",
  "server/services/esign/signerRequest.ts",
  "shared/trust/ownerIdentifiers.ts",
];

function walk(dir: string, out: string[]) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
}
const holdsCore = (src: string) => stripComments(src).includes(QUADRATIC_CORE);

describe("the quadratic email regex cannot come back", () => {
  it("the scan sees code and ignores comments (canary)", () => {
    expect(holdsCore("const R = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/;")).toBe(true);
    expect(holdsCore("// was /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/\nconst x = 1;")).toBe(false);
    expect(holdsCore("/* was /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/ */ const x = 1;")).toBe(false);
  });

  it("no production source holds it, over a floor of files", () => {
    const files: string[] = [];
    for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files);
    expect(files.length).toBeGreaterThanOrEqual(FILE_FLOOR);
    for (const site of FORMER_SITES) expect(files).toContain(path.join(ROOT, site));
    const offenders = files.filter((f) => holdsCore(fs.readFileSync(f, "utf-8"))).map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it.each(FORMER_SITES)("%s calls isEmailShape", (site) => {
    const code = stripComments(fs.readFileSync(path.join(ROOT, site), "utf-8"));
    expect(code).toMatch(/\bisEmailShape\(/);
  });
});
