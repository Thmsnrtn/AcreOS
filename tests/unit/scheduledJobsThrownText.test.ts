/**
 * runScheduledJobs.ts read every catch binding as `any` (37 sites). Each is
 * now `unknown`, and its text goes through `thrownText`, which must give
 * exactly what the old idiom `${err?.message ?? err}` gave — for every kind
 * of value JavaScript can throw — so no job log line changes.
 *
 * The one intended difference: the pax-nudges catch read a bare
 * `err.message`, which printed "undefined" for a thrown string and threw
 * inside the catch for a null/undefined rejection. It now reports the text.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { thrownText, thrownStack } from "../../server/utils/thrownText";
import { stripComments } from "../helpers/stripComments";

/** The idiom the 17 sovereign log lines used, written without `any`. */
function oldIdiom(v: unknown): string {
  if (v === null || v === undefined) return `${v}`;
  const message = (v as { message?: unknown }).message;
  return `${message ?? v}`;
}

class CustomFailure extends Error {
  constructor() {
    super("custom failure");
    this.name = "CustomFailure";
  }
}

const POPULATION: Array<[string, unknown]> = [
  ["Error", new Error("db down")],
  ["Error subclass", new TypeError("not a function")],
  ["custom Error class", new CustomFailure()],
  ["Error with empty message", new Error("")],
  ["thrown string", "boom-string"],
  ["thrown empty string", ""],
  ["thrown number", 42],
  ["thrown zero", 0],
  ["thrown false", false],
  ["null rejection", null],
  ["undefined rejection", undefined],
  ["object with string message", { message: "from a plain object" }],
  ["object with numeric message", { message: 503 }],
  ["object with null message", { message: null }],
  ["object with undefined message", { message: undefined }],
  ["object without message", { code: "E_FAIL" }],
  ["array", ["a", "b"]],
];

describe("thrownText reads exactly what ${err?.message ?? err} read", () => {
  for (const [label, value] of POPULATION) {
    it(label, () => {
      expect(thrownText(value)).toBe(oldIdiom(value));
    });
  }

  it("covers every kind of throwable (vacuity)", () => {
    const kinds = new Set<string>(POPULATION.map(([, v]) => (v === null ? "null" : typeof v)));
    for (const k of ["object", "string", "number", "boolean", "undefined", "null"]) {
      expect(kinds.has(k)).toBe(true);
    }
  });

  it("never reads 'undefined' for a thrown string, unlike a bare .message", () => {
    expect(thrownText("boom-string")).toBe("boom-string");
    expect(thrownText(undefined)).toBe("undefined");
    expect(() => thrownText(null)).not.toThrow();
  });
});

describe("thrownStack", () => {
  it("gives the first N characters of an Error's stack", () => {
    const e = new Error("x");
    expect(thrownStack(e, 500)).toBe((e.stack ?? "").slice(0, 500));
    expect(thrownStack(e, 5)).toHaveLength(5);
  });
  it("gives an object's string stack, as the optional chain did", () => {
    expect(thrownStack({ stack: "abcdef" }, 3)).toBe("abc");
  });
  it("gives '' for values with no string stack", () => {
    for (const v of ["boom", 1, null, undefined, { stack: 7 }, {}]) {
      expect(thrownStack(v, 500)).toBe("");
    }
  });
});

describe("runScheduledJobs.ts reads its catch bindings as unknown", () => {
  const path = resolve(__dirname, "../../server/jobs/runScheduledJobs.ts");
  const raw = readFileSync(path, "utf8");
  const src = stripComments(raw);

  it("read a non-trivial source (vacuity)", () => {
    expect(src.length).toBeGreaterThan(100_000);
    expect(src).toContain("export");
  });

  it("has no `: any` outside comments", () => {
    expect(src.match(/:\s*any\b/g) ?? []).toEqual([]);
  });

  it("types every catch binding unknown (37 sites)", () => {
    expect(src.match(/catch\s*\(\s*\(?\s*\w+\s*:\s*any\b/g) ?? []).toEqual([]);
    expect((src.match(/\(err: unknown\)/g) ?? []).length).toBeGreaterThanOrEqual(37);
  });

  it("no longer reads err?.message / err?.stack through an optional chain", () => {
    expect(src.match(/\berr\?\.(message|stack)\b/g) ?? []).toEqual([]);
    expect((src.match(/thrownText\(err\)/g) ?? []).length).toBeGreaterThanOrEqual(18);
    expect(src).toContain("thrownStack(err, 500)");
  });

  it("pax-nudges reports the thrown text, not a bare err.message", () => {
    const line = src.split("\n").find((l) => l.includes("Pax nudges error"));
    expect(line).toBeDefined();
    expect(line).toContain("thrownText(err)");
    expect(line).not.toMatch(/\berr\.message\b/);
  });
});
