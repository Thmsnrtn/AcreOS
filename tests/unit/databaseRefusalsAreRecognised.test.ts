/**
 * Drizzle hands on its own error with the database's inside it, so the code of
 * a refusal ("23505", already taken) is on `err.cause`. Code that compares
 * `err.code` alone never matches, and the case it was written for becomes a
 * failure. Five places did: the nightly clean-up, the buy box, the founder's
 * letters, the parcel release pointer and the overnight follow-ups.
 *
 * Every comparison with a database code in server/ must come from
 * pgErrorCode(), or read the cause itself.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
function serverFiles(dir = path.join(ROOT, "server")): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : serverFiles(p);
    return e.name.endsWith(".ts") && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

const STATE = `["'\`](?:22|23|25|40|42|53|55|57)[0-9A-Z]{3}["'\`]`;
/** A comparison with a code written out, or with a constant holding one. */
function comparisons(src: string): { at: number; text: string }[] {
  const names = [...src.matchAll(new RegExp(`const (\\w+) = ${STATE}`, "g"))].map((m) => m[1]);
  const value = `(?:${[STATE, ...names.map((n) => `${n}\\b`)].join("|")})`;
  return [...src.matchAll(new RegExp(`([^;{}\\n]*?)\\s*[!=]==?\\s*${value}`, "g"))].map((m) => ({ at: m.index!, text: m[1] }));
}

/** Does the value being compared come from the database's own error, wherever it sits? */
function readsTheCause(src: string, c: { at: number; text: string }): boolean {
  if (/pgErrorCode\(|\.cause\b/.test(c.text)) return true;
  const name = /(\w+)\s*$/.exec(c.text)?.[1];
  const declared = name ? src.lastIndexOf(`const ${name} =`, c.at) : -1;
  return declared >= 0 && /pgErrorCode\(|cause\b/.test(src.slice(declared, src.indexOf(";\n", declared)));
}

const FOUND = serverFiles().flatMap((p) => {
  const src = stripComments(fs.readFileSync(p, "utf8"));
  return comparisons(src).map((c) => ({ file: path.relative(ROOT, p), text: c.text.trim(), ok: readsTheCause(src, c) }));
});

describe("a refusal by the database is recognised through Drizzle's own error", () => {
  it("finds the comparisons, in every shape they are written in", () => {
    expect(FOUND.length).toBeGreaterThanOrEqual(16);
    const files = new Set(FOUND.map((f) => f.file));
    for (const file of [
      "server/jobs/dataRetention.ts", // a named constant
      "server/jobs/scheduler.ts", // a const read on the lines above
      "server/services/orgDeletion.ts", // two codes in one condition
      "server/routes-rent-ledger.ts", // the cause read in place
      "server/storage/gisRepo.ts", // pgErrorCode
    ])
      expect(files, file).toContain(file);
  });

  it("none of them looks only at the outer error", () => {
    expect(FOUND.filter((f) => !f.ok).map((f) => `${f.file}: ${f.text}`)).toEqual([]);
  });

  it("the check itself sees the mistake", () => {
    for (const bad of [`if ((err as { code?: string })?.code === "23505") return;`, `if (e.code !== "23505") throw e;`, `const code = (err as E)?.code;\nif (code === "42P01") return;`, `const GONE = "42P01";\nif (err.code === GONE) return;`]) {
      const [c] = comparisons(bad);
      expect(c, bad).toBeDefined();
      expect(readsTheCause(bad, c), bad).toBe(false);
    }
  });
});
