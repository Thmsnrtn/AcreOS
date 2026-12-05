/**
 * Tax identifiers are encrypted at rest, and the population is enumerated.
 *
 * Census: every column of every pgTable whose SQL name looks like a tax
 * identifier (tin / ein / ssn / tax_id / taxpayer / w9 value) must be in
 * TAX_IDENTIFIER_COLUMNS (the backfill's population) AND in the response-guard
 * registry as ciphertext — or be recorded here as reviewed non-sensitive. A new
 * plaintext TIN column therefore fails this test until it is both encrypted
 * and backfilled.
 *
 * Behaviour: the backfill seals plaintext into an `enc:v1:` envelope that
 * round-trips, leaves envelopes alone, is idempotent, honours dry-run, never
 * overwrites a concurrent change, and never carries a value in its report or
 * logs.
 *
 * idempotent: true — Drizzle metadata plus in-memory deps, no DB.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../server/utils/logger", () => {
  const rec = (...a: unknown[]) => void logged.lines.push(JSON.stringify(a));
  return { logger: { info: rec, warn: rec, error: rec, debug: rec } };
});

process.env.FIELD_ENCRYPTION_KEY = "b".repeat(64);

import * as schema from "@shared/schema";
import { SECRET_COLUMNS } from "../../server/utils/secretColumns";
import { decrypt, encrypt, isEncrypted } from "../../server/services/fieldEncryption";
import {
  TAX_IDENTIFIER_COLUMNS,
  backfillTaxIdentifiers,
  type TaxIdentifierBackfillDeps,
  type TaxIdentifierColumn,
} from "../../server/services/taxIdentifierBackfill";

const TAX_NAME = /(^|_)(tin|ein|ssn|tax_?id|taxpayer\w*)(_|$)|encrypted_tin|w9_(number|tin)/i;
/** Label / reference columns that name a tax identifier without holding one. */
const NOT_A_VALUE = /_(type|kind|id_type|document_id|verified_at|captured_at)$/;

const REVIEWED_NOT_SENSITIVE: Record<string, string> = {
  "causes.ein": "public-record EIN of a vetted 501(c)(3) charity, shown by design",
  "cause_nominations.ein": "member-submitted public-record charity EIN",
};

function allTables(): Array<{ name: string; cols: Array<{ column: string }> }> {
  const out: Array<{ name: string; cols: Array<{ column: string }> }> = [];
  for (const v of Object.values(schema as Record<string, unknown>)) {
    if (is(v, PgTable)) {
      const t = v as PgTable;
      out.push({ name: getTableName(t), cols: Object.values(getTableColumns(t)).map((c) => ({ column: (c as { name: string }).name })) });
    }
  }
  return out;
}

function census(tables = allTables()): string[] {
  const hits: string[] = [];
  for (const t of tables) {
    for (const c of t.cols) {
      if (TAX_NAME.test(c.column) && !NOT_A_VALUE.test(c.column)) hits.push(`${t.name}.${c.column}`);
    }
  }
  return hits.sort();
}

describe("tax-identifier column census", () => {
  const registered = new Set(TAX_IDENTIFIER_COLUMNS.map((c) => `${c.table}.${c.column}`));

  it("reads a real population (vacuity floors)", () => {
    expect(allTables().length).toBeGreaterThanOrEqual(600);
    expect(TAX_IDENTIFIER_COLUMNS.length).toBeGreaterThanOrEqual(4);
    expect(census().length).toBeGreaterThanOrEqual(4);
  });

  it("every tax-identifier column is in the backfill population or reviewed", () => {
    const missing = census().filter((id) => !registered.has(id) && !(id in REVIEWED_NOT_SENSITIVE));
    expect(missing, `Encrypt these via fieldEncryption and add to TAX_IDENTIFIER_COLUMNS:\n  ${missing.join("\n  ")}`).toEqual([]);
  });

  it("reviewed entries still name flagged columns and are not also registered", () => {
    const flagged = new Set(census());
    for (const id of Object.keys(REVIEWED_NOT_SENSITIVE)) {
      expect(flagged.has(id), `${id} no longer flagged`).toBe(true);
      expect(registered.has(id), `${id} both registered and reviewed`).toBe(false);
    }
  });

  it("every registered column is stripped from responses as ciphertext", () => {
    for (const c of TAX_IDENTIFIER_COLUMNS) {
      const e = SECRET_COLUMNS.find((s) => s.table === c.table && s.column === c.column);
      expect(e, `${c.table}.${c.column} missing from secretColumns`).toBeTruthy();
      expect(e!.kind).toBe("ciphertext");
      expect(e!.match).toBe("anywhere");
    }
  });

  it("census canary: a new plaintext tax column is flagged, a label column is not", () => {
    const fake = [{ name: "vendors", cols: [{ column: "ssn" }, { column: "tax_id_type" }, { column: "w9_document_id" }, { column: "payee_tin" }] }];
    expect(census(fake)).toEqual(["vendors.payee_tin", "vendors.ssn"]);
  });
});

// ── Behaviour ────────────────────────────────────────────────────────────────

const PLAIN = "123-45-6789";
function memory(rows: Record<string, Array<{ id: number; value: string }>>) {
  const writes: string[] = [];
  const deps: TaxIdentifierBackfillDeps = {
    readPage: async (c, after, limit) => {
      const all = rows[`${c.table}.${c.column}`] ?? [];
      return all.filter((r) => after === null || r.id > (after as number)).sort((a, b) => a.id - b.id).slice(0, limit).map((r) => ({ ...r }));
    },
    compareAndSet: async (c, id, expected, sealed) => {
      const row = (rows[`${c.table}.${c.column}`] ?? []).find((r) => r.id === id);
      if (!row || row.value !== expected) return false;
      row.value = sealed;
      writes.push(`${c.table}.${c.column}`);
      return true;
    },
  };
  return { deps, writes };
}

describe("backfillTaxIdentifiers", () => {
  const one: TaxIdentifierColumn = TAX_IDENTIFIER_COLUMNS.find((c) => c.table === "contractors")!;
  const key = `${one.table}.${one.column}`;
  beforeEach(() => void (logged.lines.length = 0));

  it("seals plaintext into an envelope that round-trips", async () => {
    const rows = { [key]: [{ id: 1, value: PLAIN }] };
    const { deps } = memory(rows);
    const [r] = await backfillTaxIdentifiers(deps, { write: true, columns: [one] });
    expect(r!.encrypted).toBe(1);
    expect(rows[key]![0]!.value).not.toContain("6789");
    expect(isEncrypted(rows[key]![0]!.value)).toBe(true);
    expect(decrypt(rows[key]![0]!.value)).toBe(PLAIN);
  });

  it("is idempotent and leaves existing envelopes untouched", async () => {
    const env = encrypt("98-7654321");
    const rows = { [key]: [{ id: 1, value: PLAIN }, { id: 2, value: env }] };
    const { deps } = memory(rows);
    await backfillTaxIdentifiers(deps, { write: true, columns: [one] });
    const after = rows[key]!.map((r) => r.value);
    const [again] = await backfillTaxIdentifiers(deps, { write: true, columns: [one] });
    expect(again!.encrypted).toBe(0);
    expect(again!.alreadyEncrypted).toBe(2);
    expect(rows[key]!.map((r) => r.value)).toEqual(after);
    expect(rows[key]![1]!.value).toBe(env);
  });

  it("dry run writes nothing and reports what it would do", async () => {
    const rows = { [key]: [{ id: 1, value: PLAIN }] };
    const { deps, writes } = memory(rows);
    const [r] = await backfillTaxIdentifiers(deps, { write: false, columns: [one] });
    expect(r!.wouldEncrypt).toBe(1);
    expect(writes).toEqual([]);
    expect(rows[key]![0]!.value).toBe(PLAIN);
  });

  it("never overwrites a value changed since it was read", async () => {
    const rows = { [key]: [{ id: 1, value: PLAIN }] };
    const { deps } = memory(rows);
    const racing: TaxIdentifierBackfillDeps = {
      ...deps,
      readPage: async (c, a, l) => {
        const page = await deps.readPage(c, a, l);
        rows[key]![0]!.value = encrypt("55-5555555"); // concurrent writer wins
        return page;
      },
    };
    const [r] = await backfillTaxIdentifiers(racing, { write: true, columns: [one] });
    expect(r!.skippedConcurrent).toBe(1);
    expect(decrypt(rows[key]![0]!.value)).toBe("55-5555555");
  });

  it("pages past the page size and covers every registered column", async () => {
    const rows: Record<string, Array<{ id: number; value: string }>> = {};
    for (const c of TAX_IDENTIFIER_COLUMNS) {
      rows[`${c.table}.${c.column}`] = Array.from({ length: 450 }, (_, i) => ({ id: i + 1, value: `${100000000 + i}` }));
    }
    const { deps } = memory(rows);
    const reports = await backfillTaxIdentifiers(deps, { write: true });
    expect(reports.map((r) => r.column).sort()).toEqual(TAX_IDENTIFIER_COLUMNS.map((c) => `${c.table}.${c.column}`).sort());
    for (const r of reports) expect(r.encrypted).toBe(450);
    for (const list of Object.values(rows)) expect(list.every((r) => isEncrypted(r.value))).toBe(true);
  });

  it("report and logs never carry a tax identifier", async () => {
    const rows = { [key]: [{ id: 1, value: PLAIN }] };
    const { deps } = memory(rows);
    const reports = await backfillTaxIdentifiers(deps, { write: true, columns: [one] });
    const blob = JSON.stringify(reports) + logged.lines.join("\n");
    expect(blob).not.toContain("123-45-6789");
    expect(blob).not.toContain("6789");
    expect(logged.lines.length).toBeGreaterThan(0);
  });

  it("empty, whitespace and legacy-envelope values are not rewritten", async () => {
    const legacy = "ab12:cd34:ef56";
    const rows = { [key]: [{ id: 1, value: "" }, { id: 2, value: "  " }, { id: 3, value: legacy }, { id: 4, value: PLAIN }] };
    const { deps } = memory(rows);
    const [r] = await backfillTaxIdentifiers(deps, { write: true, columns: [one] });
    expect(r!.encrypted).toBe(1);
    expect(rows[key]!.slice(0, 3).map((x) => x.value)).toEqual(["", "  ", legacy]);
  });
});
