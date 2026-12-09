/**
 * Every foreign key shared/schema declares exists in a database built from
 * this repository, with the declared ON DELETE action, and is validated —
 * against a REAL database.
 *
 * Data audit D-4 (#1099): ten declared tenant references had never been
 * created, because the tables' CREATE statements carried no REFERENCES. Org
 * erasure still reached the rows through its sweep, but the database
 * enforced nothing: a row could name an organization, strategy or profile
 * that did not exist. `cached_lookups.first_fetched_by` was declared NO ACTION
 * while the DDL created SET NULL. The column-mirror gate compares names only,
 * so it could see neither problem.
 *
 * POPULATION: every PgTable exported by `@shared/schema` or by any module
 * under `shared/schema/` or `shared/models/` (glob, so a table outside the
 * barrel is still read). Each declared key is compared with `pg_constraint`
 * by child table, columns, parent table and parent columns, not by name.
 * A declared table missing from the database must be named in
 * NOT_BUILT_HERE; a silently skipped table would hide its keys.
 */
import { describe, expect, it } from "vitest";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "@shared/schema";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("declaredForeignKeysExist.realdb.test.ts");

const MODULES: Array<Record<string, unknown>> = [
  schema as Record<string, unknown>,
  ...Object.values(import.meta.glob<Record<string, unknown>>("../../shared/schema/*.ts", { eager: true })),
  ...Object.values(import.meta.glob<Record<string, unknown>>("../../shared/models/*.ts", { eager: true })),
];

/** Declared tables a repo-built database does not create, and why. */
const NOT_BUILT_HERE: Record<string, string> = {};

/** Measured 2026-12-06: 703 declared keys over 768+ tables. A floor, not a target. */
const DECLARED_FK_FLOOR = 650;

const ACTION: Record<string, string> = { a: "no action", r: "restrict", c: "cascade", n: "set null", d: "set default" };

type Declared = { key: string; child: string; onDelete: string };

function declaredForeignKeys(): { keys: Map<string, Declared>; tables: Set<string> } {
  const keys = new Map<string, Declared>();
  const tables = new Set<string>();
  const seen = new Set<unknown>();
  for (const mod of MODULES) {
    for (const v of Object.values(mod)) {
      if (!is(v, PgTable) || seen.has(v)) continue;
      seen.add(v);
      const cfg = getTableConfig(v);
      tables.add(cfg.name);
      for (const fk of cfg.foreignKeys) {
        const ref = fk.reference();
        const parent = getTableConfig(ref.foreignTable).name;
        const key = `${cfg.name}(${ref.columns.map((c) => c.name).join(",")})->${parent}(${ref.foreignColumns.map((c) => c.name).join(",")})`;
        keys.set(key, { key, child: cfg.name, onDelete: fk.onDelete ?? "no action" });
      }
    }
  }
  return { keys, tables };
}

describe.runIf(realDbAvailable)("declared foreign keys exist in the database (data audit D-4)", () => {
  it("every declared key exists, with its declared ON DELETE, and is validated", async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    try {
      const { keys, tables } = declaredForeignKeys();
      expect(keys.size, "declared keys read from the schema modules").toBeGreaterThanOrEqual(DECLARED_FK_FLOOR);

      const dbTables = new Set(
        ((await db.execute(sql`
          SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p')`)) as unknown as {
          rows: Array<{ relname: string }>;
        }).rows.map((r) => r.relname),
      );
      const notBuilt = [...tables].filter((t) => !dbTables.has(t)).sort();
      expect(notBuilt, "declared tables this database does not have — name each in NOT_BUILT_HERE with the reason").toEqual(
        Object.keys(NOT_BUILT_HERE).sort(),
      );

      const rows = ((await db.execute(sql`
        SELECT cl.relname AS child,
               (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY k(n, ord)
                  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n) AS cols,
               pl.relname AS parent,
               (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY k(n, ord)
                  JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n) AS pcols,
               con.confdeltype AS del, con.convalidated AS validated
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid
        JOIN pg_class pl ON pl.oid = con.confrelid
        JOIN pg_namespace ns ON ns.oid = cl.relnamespace
        WHERE con.contype = 'f' AND ns.nspname = current_schema()`)) as unknown as {
        rows: Array<{ child: string; cols: string; parent: string; pcols: string; del: string; validated: boolean }>;
      }).rows;
      expect(rows.length, "foreign keys read from pg_constraint").toBeGreaterThanOrEqual(DECLARED_FK_FLOOR);

      const inDb = new Map(rows.map((r) => [`${r.child}(${r.cols})->${r.parent}(${r.pcols})`, r]));
      const missing: string[] = [];
      const wrongAction: string[] = [];
      const notValidated: string[] = [];
      for (const d of keys.values()) {
        if (NOT_BUILT_HERE[d.child]) continue;
        const r = inDb.get(d.key);
        if (!r) missing.push(`${d.key} ON DELETE ${d.onDelete}`);
        else {
          if (ACTION[r.del] !== d.onDelete) wrongAction.push(`${d.key}: declared ${d.onDelete}, database ${ACTION[r.del]}`);
          if (!r.validated) notValidated.push(d.key);
        }
      }
      expect(missing, "declared in shared/schema, never created — add a migration").toEqual([]);
      expect(wrongAction, "declared ON DELETE differs from the database").toEqual([]);
      expect(notValidated, "created NOT VALID and never validated").toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
