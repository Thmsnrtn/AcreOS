/**
 * Tax-identifier encryption backfill.
 *
 * Every column that stores a TIN/EIN/SSN is written through the canonical
 * fieldEncryption envelope (`enc:v1:`), but readers deliberately pass a legacy
 * plaintext value through (fieldEncryption's gradual-migration convention), so
 * a row stored before the write path was fixed stays plaintext until
 * something rewrites it. This module rewrites those rows.
 *
 * `TAX_IDENTIFIER_COLUMNS` is the single enumeration of the population: the
 * backfill walks it, and tests/unit/taxIdentifierColumns.test.ts proves it
 * covers every tax-identifier column in the schema.
 *
 * Rules:
 *   - DRY RUN unless `write` is true.
 *   - IDEMPOTENT: a value already in any recognised envelope is left alone, and
 *     the UPDATE is guarded on the value read, so a concurrent write is never
 *     clobbered and a second run changes nothing.
 *   - Counts only — a tax identifier is never logged, returned or thrown.
 */
import { getTableColumns, getTableName } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { contractors, leads, organizations, acquiredNotes } from "@shared/schema";
import { encrypt, isAnyEncryptedEnvelope } from "./fieldEncryption";
import { logger } from "../utils/logger";

export interface TaxIdentifierColumn {
  /** SQL table name. */
  readonly table: string;
  /** JS property name of the column on the Drizzle table. */
  readonly key: string;
  /** SQL column name. */
  readonly column: string;
  readonly source: PgTable;
}

function taxColumn<T extends PgTable>(table: T, key: keyof T["$inferSelect"] & string): TaxIdentifierColumn {
  const cols = getTableColumns(table) as Record<string, PgColumn>;
  const col = cols[key];
  if (!col) throw new Error(`taxIdentifierBackfill: ${getTableName(table)} has no column ${key}`);
  if (!cols.id) throw new Error(`taxIdentifierBackfill: ${getTableName(table)} has no id key`);
  return { table: getTableName(table), key, column: col.name, source: table };
}

/** Every column that holds a recipient/payer TIN, EIN or SSN. */
export const TAX_IDENTIFIER_COLUMNS: readonly TaxIdentifierColumn[] = Object.freeze([
  taxColumn(leads, "taxId"),
  taxColumn(organizations, "ein"),
  taxColumn(contractors, "taxIdEncrypted"),
  taxColumn(acquiredNotes, "payerEncryptedTin"),
]);

/** A stored value that still needs sealing: non-empty and not in any envelope. */
function needsEncryption(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !isAnyEncryptedEnvelope(value);
}

interface TaxRow {
  id: number | string;
  value: string;
}

export interface TaxIdentifierBackfillDeps {
  /** Keyset page of non-null values, ordered by id, strictly after `afterId`. */
  readPage: (col: TaxIdentifierColumn, afterId: number | string | null, limit: number) => Promise<TaxRow[]>;
  /** Replace `expected` with `sealed` on row `id`; false when the row changed meanwhile. */
  compareAndSet: (col: TaxIdentifierColumn, id: number | string, expected: string, sealed: string) => Promise<boolean>;
}

export interface TaxIdentifierColumnReport {
  column: string;
  scanned: number;
  alreadyEncrypted: number;
  encrypted: number;
  wouldEncrypt: number;
  skippedConcurrent: number;
}

const PAGE = 200;

export async function backfillTaxIdentifiers(
  deps: TaxIdentifierBackfillDeps,
  opts: { write: boolean; columns?: readonly TaxIdentifierColumn[] },
): Promise<TaxIdentifierColumnReport[]> {
  const reports: TaxIdentifierColumnReport[] = [];
  for (const col of opts.columns ?? TAX_IDENTIFIER_COLUMNS) {
    const r: TaxIdentifierColumnReport = {
      column: `${col.table}.${col.column}`,
      scanned: 0,
      alreadyEncrypted: 0,
      encrypted: 0,
      wouldEncrypt: 0,
      skippedConcurrent: 0,
    };
    let after: number | string | null = null;
    for (;;) {
      const page = await deps.readPage(col, after, PAGE);
      if (page.length === 0) break;
      for (const row of page) {
        r.scanned++;
        if (!needsEncryption(row.value)) {
          r.alreadyEncrypted++;
          continue;
        }
        if (!opts.write) {
          r.wouldEncrypt++;
          continue;
        }
        const ok = await deps.compareAndSet(col, row.id, row.value, encrypt(row.value));
        if (ok) r.encrypted++;
        else r.skippedConcurrent++;
      }
      after = page[page.length - 1]!.id;
      if (page.length < PAGE) break;
    }
    reports.push(r);
    logger.info("[taxIdentifierBackfill] column processed", { ...r, write: opts.write });
  }
  return reports;
}

export async function defaultTaxIdentifierBackfillDeps(): Promise<TaxIdentifierBackfillDeps> {
  const { db } = await import("../db");
  const cols = (c: TaxIdentifierColumn) => getTableColumns(c.source) as Record<string, PgColumn>;
  return {
    readPage: async (c, afterId, limit) => {
      const t = cols(c);
      const where = afterId === null
        ? isNotNull(t[c.key]!)
        : and(isNotNull(t[c.key]!), gt(t.id!, afterId as never));
      const rows = (await db
        .select({ id: t.id!, value: t[c.key]! })
        .from(c.source)
        .where(where)
        .orderBy(asc(t.id!))
        .limit(limit)) as Array<{ id: number | string; value: string }>;
      return rows;
    },
    compareAndSet: async (c, id, expected, sealed) => {
      const t = cols(c);
      const updated = await db
        .update(c.source)
        .set({ [c.key]: sealed } as never)
        .where(and(eq(t.id!, id as never), eq(t[c.key]!, expected)))
        .returning({ id: t.id! });
      return updated.length > 0;
    },
  };
}
