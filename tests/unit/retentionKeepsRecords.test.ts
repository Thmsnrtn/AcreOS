/**
 * The nightly purge deletes activity_log rows after 90 days. Some of those rows
 * are not history, they are the record itself: an imported document, the text
 * somebody sent to opt out. This finds them from the code that writes and reads
 * them, so a new one that the purge would delete fails here.
 *
 * The purge is run against a stand-in database and its DELETE is read as the
 * database would receive it.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ statements: [] as { sql: string; params: unknown[] }[] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => {
  const dialect = new PgDialect();
  return {
    db: {
      execute: async (q: SQL) => {
        h.statements.push(dialect.sqlToQuery(q));
        return { rowCount: 0, rows: [] };
      },
    },
  };
});

const ROOT = path.resolve(__dirname, "../..");
function serverFiles(dir = path.join(ROOT, "server")): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : serverFiles(p);
    return e.name.endsWith(".ts") && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}
const SOURCES = serverFiles().map((p) => ({ file: path.relative(ROOT, p), src: stripComments(fs.readFileSync(p, "utf8")) }));

/** The text from `open` (index of a bracket) to the bracket that closes it. */
function balanced(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if ("([{".includes(src[i])) depth++;
    else if (")]}".includes(src[i]) && --depth === 0) return src.slice(open, i + 1);
  }
  throw new Error("unbalanced source");
}

/** An action as written in the code: a literal, or the name of a constant in the same repo. */
function actionValue(text: string): string {
  const literal = /^["'`]([^"'`$]+)["'`]$/.exec(text.trim());
  if (literal) return literal[1];
  for (const { src } of SOURCES) {
    const m = new RegExp(`const ${text.trim()} = ["'\`]([^"'\`]+)["'\`]`).exec(src);
    if (m) return m[1];
  }
  throw new Error(`cannot tell which action ${text} is`);
}

async function keptActions(): Promise<string[]> {
  h.statements.length = 0;
  const { runDataRetention } = await import("../../server/jobs/dataRetention");
  await runDataRetention();
  const purge = h.statements.filter((s) => /^DELETE FROM "activity_log"/.test(s.sql));
  expect(purge).toHaveLength(1);
  const list = /action NOT IN \(([^)]*)\)/.exec(purge[0].sql);
  expect(list, purge[0].sql).not.toBeNull();
  return [...list![1].matchAll(/\$(\d+)/g)].map((m) => String(purge[0].params[Number(m[1]) - 1]));
}

/** Every `tcpa_…` action written to the activity log: texts to opt out and back in. */
function consentActions(): string[] {
  const found = new Set<string>();
  for (const { src } of SOURCES) {
    for (const m of src.matchAll(/\.insert\(activityLog\)\s*\.values\(/g)) {
      const row = balanced(src, m.index! + m[0].length - 1);
      const action = /\baction:\s*["']([^"']+)["']/.exec(row)?.[1];
      if (action?.startsWith("tcpa_")) found.add(action);
    }
  }
  return [...found].sort();
}

/** Every read of the activity log that asks for one kind of row and has no start date. */
function readersWithNoStartDate(): { file: string; action: string }[] {
  const out: { file: string; action: string }[] = [];
  for (const { file, src } of SOURCES) {
    for (const m of src.matchAll(/eq\(\s*activityLog\.action\s*,\s*([^)]+?)\s*\)/g)) {
      // The condition list this sits in: back to the `and(` that holds it.
      const start = src.lastIndexOf("and(", m.index!);
      const conditions = balanced(src, start + 3);
      if (/gte?\(\s*activityLog\.createdAt/.test(conditions)) continue;
      out.push({ file, action: actionValue(m[1]) });
    }
  }
  return out;
}

describe("the nightly purge keeps the records that live in the activity log", () => {
  it("every text about opting out or back in", async () => {
    const written = consentActions();
    expect(written).toEqual(["tcpa_carrier_opt_in_not_applied", "tcpa_opt_in", "tcpa_opt_in_not_applied", "tcpa_opt_out"]);
    const kept = await keptActions();
    for (const action of written) expect(kept, action).toContain(action);
  });

  it("every kind of row that something reads however old it is", async () => {
    const readers = readersWithNoStartDate();
    expect(readers.map((r) => r.action).sort()).toEqual(["document_imported", "wire_change_reported"]);
    const kept = await keptActions();
    for (const { file, action } of readers) expect(kept, `${file} reads ${action} rows of any age`).toContain(action);
  });
});
