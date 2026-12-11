/**
 * Two regexes on unauthenticated request paths were quadratic, so a single
 * request of bounded size could hold the event loop:
 *
 *   /on\w+\s*=/i     every query value of every request (sanitizeQueryParams)
 *                    — "on".repeat(8192) measured ~45 ms;
 *   /\s+county$/i    the public parcel route's county slug (and 7 other sites)
 *                    — 16 KB of spaces measured ~88 ms.
 *
 * Both are replaced by one-pass code with the SAME answer. This gate holds:
 *   1. EQUIVALENCE — differential fuzzing against the original regex, so the
 *      rewrite can be neither stricter nor looser than what it replaced;
 *   2. BOUND — the worst-case inputs, at 4× the URL size bound, finish fast;
 *   3. POPULATION — neither regex literal comes back anywhere in server/,
 *      shared/ or client/src/ (comments stripped), with a file floor and
 *      canaries for the scan.
 */
import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { removeCountySuffix } from "../../shared/parcel/countySuffix";
import { sanitizeQueryParams } from "../../server/middleware/security";
import { countySlugOf } from "../../server/services/publicParcelReport";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "..", "..");

/** A deterministic PRNG, so a failure reproduces. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
function randomString(next: () => number, alphabet: string[], maxLen: number): string {
  const n = Math.floor(next() * (maxLen + 1));
  let out = "";
  for (let i = 0; i < n; i++) out += alphabet[Math.floor(next() * alphabet.length)];
  return out;
}

/** True when sanitizeQueryParams refuses a request whose only query value is `value`. */
function sanitizerRefuses(value: string): boolean {
  const req = { query: { q: value } } as any;
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as any;
  let passed = false;
  sanitizeQueryParams(req, res, () => {
    passed = true;
  });
  return !passed;
}

describe("removeCountySuffix ≡ s.replace(/\\s+county$/i, '')", () => {
  it("named cases", () => {
    expect(removeCountySuffix("Travis County")).toBe("Travis");
    expect(removeCountySuffix("travis   COUNTY")).toBe("travis");
    expect(removeCountySuffix("Travis")).toBe("Travis");
    expect(removeCountySuffix("County")).toBe("County");
    expect(removeCountySuffix(" county")).toBe("");
    expect(removeCountySuffix("Travis County ")).toBe("Travis County ");
    expect(removeCountySuffix("Travis County")).toBe("Travis");
    expect(removeCountySuffix("Traviscounty")).toBe("Traviscounty");
  });

  it("differential fuzz: 40,000 strings agree with the regex", () => {
    const next = rng(20261209);
    const alphabet = ["c", "o", "u", "n", "t", "y", "C", "O", "U", "N", "T", "Y", "x", " ", "\t", "\n", " ", " ", "﻿", "İ", "K", "ý"];
    for (let i = 0; i < 40_000; i++) {
      const s = randomString(next, alphabet, 14) + (next() < 0.5 ? " county" : next() < 0.5 ? "County" : "");
      expect(removeCountySuffix(s), JSON.stringify(s)).toBe(s.replace(/\s+county$/i, ""));
    }
  });
});

describe("countySlugOf ≡ the original slug pipeline", () => {
  // The edge trim was /^-+|-+$/g, which is polynomial on long dash runs. The
  // collapse before it leaves no two dashes adjacent, so /^-|-$/g is the same
  // trim in one pass. Fuzzed against the ORIGINAL pipeline, dashes included.
  const original = (c: string) =>
    c.toLowerCase().replace(/\s+county$/i, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

  it("differential fuzz: 40,000 names agree with the original pipeline", () => {
    const next = rng(91209);
    const alphabet = ["a", "Z", "9", "-", "-", " ", "\t", ".", "'", "é", "c", "o", "u", "n", "t", "y"];
    for (let i = 0; i < 40_000; i++) {
      const c = randomString(next, alphabet, 14) + (next() < 0.4 ? " County" : "");
      expect(countySlugOf(c), JSON.stringify(c)).toBe(original(c));
    }
  });

  it("is bounded on a long dash run", () => {
    const t0 = performance.now();
    countySlugOf("-".repeat(64 * 1024) + "x");
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

describe("sanitizeQueryParams' event-handler check ≡ /on\\w+\\s*=/i", () => {
  it("named cases", () => {
    expect(sanitizerRefuses("onerror=alert(1)")).toBe(true);
    expect(sanitizerRefuses("x ONclick  =y")).toBe(true);
    expect(sanitizerRefuses("button_onload\t=")).toBe(true);
    expect(sanitizerRefuses("on=")).toBe(false); // "on" needs one more word character
    expect(sanitizerRefuses("onerror")).toBe(false);
    expect(sanitizerRefuses("onerror -=")).toBe(false);
    expect(sanitizerRefuses("location=Ontario")).toBe(false);
  });

  it("differential fuzz: 40,000 values agree with the regex (no other trigger in the alphabet)", () => {
    const next = rng(1209);
    // No "<", ":" or CR/LF, so only the event-handler check can refuse.
    const alphabet = ["o", "n", "O", "N", "e", "r", "_", "1", " ", "\t", " ", " ", "=", "-", "x", "é"];
    for (let i = 0; i < 40_000; i++) {
      const v = randomString(next, alphabet, 16);
      expect(sanitizerRefuses(v), JSON.stringify(v)).toBe(/on\w+\s*=/i.test(v));
    }
  });
});

describe("bounded on the inputs that were quadratic", () => {
  // 64 KB is 4× Node's default URL/header bound. The old regexes take seconds
  // here (quadratic: ~45 ms and ~88 ms at 16 KB); linear code takes well
  // under a millisecond. The bound is generous so a busy runner cannot flake it.
  const N = 64 * 1024;
  it.each([
    ["onononon…", () => sanitizerRefuses("on".repeat(N / 2))],
    ["on + word run, no '='", () => sanitizerRefuses("on" + "a".repeat(N))],
    ["spaces then x", () => removeCountySuffix(" ".repeat(N) + "x")],
    ["spaces then county", () => removeCountySuffix(" ".repeat(N) + "county")],
  ])("%s finishes in under 100 ms", (_label, fn) => {
    const t0 = performance.now();
    fn();
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

// ── Population ───────────────────────────────────────────────────────────────

const FORBIDDEN: Array<[string, RegExp]> = [
  ["/\\s+county$/ — use removeCountySuffix (shared/parcel/countySuffix.ts)", /\/\\s\+county\$\//],
  ["/on\\w+\\s*=/ — use the linear check in server/middleware/security.ts", /\/on\\w\+\\s\*=\//],
];

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name)) out.push(full);
  }
}

describe("population — neither quadratic regex comes back", () => {
  it(
    "no regex literal of either shape in server/, shared/ or client/src/",
    () => {
      const files: string[] = [];
      for (const d of ["server", "shared", join("client", "src")]) walk(join(ROOT, d), files);
      expect(files.length).toBeGreaterThan(2500);
      const found: string[] = [];
      for (const f of files) {
        const code = stripComments(readFileSync(f, "utf8"));
        for (const [why, re] of FORBIDDEN) if (re.test(code)) found.push(`${relative(ROOT, f)}: ${why}`);
      }
      expect(found).toEqual([]);
    },
    REPO_SWEEP_TIMEOUT_MS,
  );

  it("canary: each shape in code is seen, and the same text in a comment is not", () => {
    const [[, county], [, handler]] = FORBIDDEN;
    expect(county.test(stripComments('const a = s.replace(/\\s+county$/i, "");'))).toBe(true);
    expect(handler.test(stripComments("const b = /on\\w+\\s*=/i.test(v);"))).toBe(true);
    expect(county.test(stripComments('// was s.replace(/\\s+county$/i, "")\nconst a = 1;'))).toBe(false);
    expect(handler.test(stripComments("/* was /on\\w+\\s*=/i */ const b = 1;"))).toBe(false);
  });
});
