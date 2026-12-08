/**
 * The tax-identifier backfill is a deploy-time step (founder decision
 * 2026-12-05, #1043): it runs at boot on staging and production, refuses
 * without a usable key, and ends by verifying zero plaintext rows remain.
 *
 * idempotent: true — in-memory deps plus one source read, no DB.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

const logged = vi.hoisted(() => ({ lines: [] as Array<{ level: string; text: string }> }));
vi.mock("../../server/utils/logger", () => {
  const mk = (level: string) => (...a: unknown[]) =>
    void logged.lines.push({ level, text: a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") });
  return { logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") } };
});

const KEY = "c".repeat(64);
process.env.FIELD_ENCRYPTION_KEY = KEY;

import { encrypt, decrypt, isEncrypted } from "../../server/services/fieldEncryption";
import {
  TAX_IDENTIFIER_COLUMNS,
  runTaxIdentifierBackfillStep,
  type TaxIdentifierBackfillDeps,
} from "../../server/services/taxIdentifierBackfill";
import { stripComments } from "../helpers/stripComments";

const PLAIN = "123-45-6789";
type Rows = Record<string, Array<{ id: number; value: string }>>;

function memory(rows: Rows, opts: { failWrites?: boolean } = {}) {
  let writes = 0;
  const deps: TaxIdentifierBackfillDeps = {
    readPage: async (c, after, limit) =>
      (rows[`${c.table}.${c.column}`] ?? [])
        .filter((r) => after === null || r.id > (after as number))
        .sort((a, b) => a.id - b.id)
        .slice(0, limit)
        .map((r) => ({ ...r })),
    compareAndSet: async (c, id, expected, sealed) => {
      if (opts.failWrites) return false;
      const row = (rows[`${c.table}.${c.column}`] ?? []).find((r) => r.id === id);
      if (!row || row.value !== expected) return false;
      row.value = sealed;
      writes++;
      return true;
    },
  };
  return { deps, writes: () => writes };
}
const col = (t: string) => TAX_IDENTIFIER_COLUMNS.find((c) => c.table === t)!;
const k = (t: string) => `${col(t).table}.${col(t).column}`;

beforeEach(() => void (logged.lines.length = 0));

describe("runTaxIdentifierBackfillStep", () => {
  it("seals mixed plaintext/encrypted input, then verifies zero remain", async () => {
    const env = encrypt("98-7654321");
    const rows: Rows = { [k("contractors")]: [{ id: 1, value: PLAIN }, { id: 2, value: env }], [k("leads")]: [{ id: 5, value: "55-5555555" }] };
    const { deps } = memory(rows);
    const r = await runTaxIdentifierBackfillStep(deps);
    expect(r.status).toBe("encrypted");
    expect(rows[k("contractors")]!.every((x) => isEncrypted(x.value))).toBe(true);
    expect(decrypt(rows[k("contractors")]![0]!.value)).toBe(PLAIN);
    expect(rows[k("contractors")]![1]!.value).toBe(env);
    expect(decrypt(rows[k("leads")]![0]!.value)).toBe("55-5555555");
    expect(logged.lines.some((l) => /verified zero plaintext/.test(l.text))).toBe(true);
  });

  it("is idempotent: a second run changes zero rows", async () => {
    const rows: Rows = { [k("organizations")]: [{ id: 1, value: PLAIN }] };
    const m = memory(rows);
    await runTaxIdentifierBackfillStep(m.deps);
    const after = JSON.stringify(rows);
    const w = m.writes();
    const r = await runTaxIdentifierBackfillStep(m.deps);
    expect(r.status).toBe("clean");
    expect(m.writes()).toBe(w);
    expect(JSON.stringify(rows)).toBe(after);
  });

  it("refuses and changes nothing when the key is missing, malformed, or the self-test fails", async () => {
    for (const env of [{}, { FIELD_ENCRYPTION_KEY: "short" }] as NodeJS.ProcessEnv[]) {
      const rows: Rows = { [k("contractors")]: [{ id: 1, value: PLAIN }] };
      const m = memory(rows);
      const r = await runTaxIdentifierBackfillStep(m.deps, { ...env, NODE_ENV: "production" });
      expect(r.status).toBe("refused");
      expect(m.writes()).toBe(0);
      expect(rows[k("contractors")]![0]!.value).toBe(PLAIN);
    }
    expect(logged.lines.some((l) => l.level === "error" && /refused/.test(l.text))).toBe(true);
  });

  it("a non-zero remainder is an error-level log, not a silent pass", async () => {
    const rows: Rows = { [k("contractors")]: [{ id: 1, value: PLAIN }] };
    const { deps } = memory(rows, { failWrites: true });
    const r = await runTaxIdentifierBackfillStep(deps);
    expect(r).toMatchObject({ status: "remainder", remaining: 1 });
    expect(logged.lines.some((l) => l.level === "error" && /remain/.test(l.text) && /remaining=1/.test(l.text))).toBe(true);
  });

  it("never logs a tax identifier", async () => {
    const rows: Rows = { [k("contractors")]: [{ id: 1, value: PLAIN }] };
    await runTaxIdentifierBackfillStep(memory(rows).deps);
    await runTaxIdentifierBackfillStep(memory(rows, { failWrites: true }).deps, {});
    const blob = logged.lines.map((l) => l.text).join("\n");
    expect(blob).not.toContain("6789");
    expect(blob.length).toBeGreaterThan(0);
  });

  it("a thrown database error is contained and reported without its message", async () => {
    const deps: TaxIdentifierBackfillDeps = {
      readPage: async () => { throw new Error("boom 123-45-6789"); },
      compareAndSet: async () => false,
    };
    const r = await runTaxIdentifierBackfillStep(deps);
    expect(r.status).toBe("refused");
    expect(logged.lines.map((l) => l.text).join("\n")).not.toContain("6789");
  });
});

describe("the step is registered where the deploy calls it (not built-but-unwired)", () => {
  const src = stripComments(fs.readFileSync(path.join(__dirname, "../../server/index.ts"), "utf8"));

  it("server/index.ts imports the service and calls the step inside the listen callback", () => {
    const listen = src.indexOf("httpServer.listen(");
    const call = src.indexOf("runTaxIdentifierBackfillStep()");
    expect(listen).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(listen);
    expect(src).toMatch(/import\(\s*"\.\/services\/taxIdentifierBackfill"\s*\)/);
  });

  it("the call is not left inside a string or a dead branch of an `if (false)`", () => {
    expect(src).not.toMatch(/if\s*\(\s*false\s*\)[^]{0,300}runTaxIdentifierBackfillStep/);
  });
});
