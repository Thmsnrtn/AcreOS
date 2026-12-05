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
import { randomUUID } from "crypto";
import { getTableColumns, getTableName } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { and, asc, eq, gt, isNotNull, notLike } from "drizzle-orm";
import { contractors, leads, organizations, acquiredNotes } from "@shared/schema";
import { decrypt, encrypt, isAnyEncryptedEnvelope } from "./fieldEncryption";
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
      // Canonical envelopes are skipped in SQL so a boot-time run over a clean
      // table reads nothing; legacy-shaped envelopes still come back and are
      // left alone by needsEncryption().
      const base = and(isNotNull(t[c.key]!), notLike(t[c.key]!, "enc:v1:%"));
      const where = afterId === null ? base : and(base, gt(t.id!, afterId as never));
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

// ─── Deploy-time step ────────────────────────────────────────────────────────

export type TaxIdentifierStepResult =
  | { status: "refused"; reason: string }
  | { status: "clean"; reports: TaxIdentifierColumnReport[] }
  | { status: "encrypted"; reports: TaxIdentifierColumnReport[] }
  | { status: "remainder"; remaining: number; reports: TaxIdentifierColumnReport[] };

/**
 * Why the step must not touch data, or null when it may. Encrypting under an
 * absent key would use the ephemeral per-boot dev key and make every sealed
 * value unreadable after the next restart, so a missing key refuses.
 */
function refusalReason(env: NodeJS.ProcessEnv): string | null {
  const key = env.FIELD_ENCRYPTION_KEY || env.ENCRYPTION_KEY;
  if (!key) return "FIELD_ENCRYPTION_KEY is not set";
  if (!/^[0-9a-f]{64}$/i.test(key)) return "FIELD_ENCRYPTION_KEY is not 64 hex characters";
  try {
    const probe = `selftest-${randomUUID()}`;
    const sealed = encrypt(probe);
    if (!sealed.startsWith("enc:v1:") || sealed.includes(probe) || decrypt(sealed) !== probe) {
      return "envelope self-test failed";
    }
  } catch {
    return "envelope self-test failed";
  }
  return null;
}

const total = (rs: TaxIdentifierColumnReport[], f: "wouldEncrypt" | "encrypted" | "skippedConcurrent") =>
  rs.reduce((n, r) => n + r[f], 0);

/**
 * Run once per boot (server/index.ts), on staging and production alike:
 * refuse if the key is unusable, count plaintext (dry run), seal it, then
 * re-count and require zero. Idempotent; concurrent machines are safe because
 * every UPDATE is compare-and-set. Never throws, never logs a value.
 */
export async function runTaxIdentifierBackfillStep(
  deps?: TaxIdentifierBackfillDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TaxIdentifierStepResult> {
  const refusal = refusalReason(env);
  if (refusal) {
    const msg = `[taxIdentifierBackfill] refused; no rows changed: ${refusal}`;
    if (env.NODE_ENV === "production") logger.error(msg);
    else logger.warn(msg);
    return { status: "refused", reason: refusal };
  }
  try {
    const d = deps ?? (await defaultTaxIdentifierBackfillDeps());
    const dry = await backfillTaxIdentifiers(d, { write: false });
    const pending = total(dry, "wouldEncrypt");
    logger.info("[taxIdentifierBackfill] dry-run count", { plaintextRows: pending });
    if (pending === 0) return { status: "clean", reports: dry };
    const written = await backfillTaxIdentifiers(d, { write: true });
    const verify = await backfillTaxIdentifiers(d, { write: false });
    const remaining = total(verify, "wouldEncrypt");
    if (remaining > 0) {
      logger.error(
        `[taxIdentifierBackfill] plaintext tax identifiers remain after backfill: remaining=${remaining} ` +
          `encrypted=${total(written, "encrypted")} skippedConcurrent=${total(written, "skippedConcurrent")}`,
      );
      return { status: "remainder", remaining, reports: verify };
    }
    logger.info("[taxIdentifierBackfill] verified zero plaintext rows remain", {
      encrypted: total(written, "encrypted"),
    });
    return { status: "encrypted", reports: written };
  } catch (err) {
    // Message only: a driver error can echo a bound parameter.
    logger.error(`[taxIdentifierBackfill] step failed: ${err instanceof Error ? err.name : "unknown"}`);
    return { status: "refused", reason: "step failed" };
  }
}
