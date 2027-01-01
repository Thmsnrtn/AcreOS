/**
 * Org-scoped record clearing — the engine behind POST /api/clear-demo-data.
 *
 * The old implementation deleted six tables and threw a foreign-key
 * violation (→ 500) the moment any lead/deal/property had dependent rows
 * (offers, conversations, campaign responses…). ~90 tables reference the
 * root tables with NO ACTION/RESTRICT rules, and the set grows with the
 * schema — so instead of a hand-maintained list, this walks the live FK
 * graph from Postgres's own catalog at call time:
 *
 *   1. Compute the closure of tables that transitively BLOCK deletion of
 *      the roots (NO ACTION / RESTRICT foreign keys only — SET NULL and
 *      CASCADE edges never block and are left to Postgres).
 *   2. Delete org rows from every closure table, children before parents,
 *      via bounded multi-pass: a table that still has dependent rows
 *      simply fails that pass and succeeds on a later one. Pass count is
 *      bounded by FK-graph depth, capped at MAX_PASSES.
 *   3. Tables without an organization_id column are scoped through their
 *      parents: delete rows whose FK column points at a victim row
 *      (recursively org-scoped, depth-capped).
 *
 * Deliberately NOT one big transaction: the operation is idempotent and
 * retry-safe, and per-statement failures are expected control flow in the
 * multi-pass walk (a poisoned transaction would abort the whole run).
 */
import { sql } from "drizzle-orm";
import { db } from "../storage";
import { retireNotesBeforeClear } from "../storage/noteRepo";
import { logger } from "../utils/logger";

/** Tables the Settings "Clear data" action promises to empty for the org. */
export const CLEAR_ROOT_TABLES = [
  "payments",
  "notes",
  "deals",
  "properties",
  "leads",
  "activity_log",
] as const;

const MAX_PASSES = 10;
const SCOPE_DEPTH = 4;

export interface FkEdge {
  child: string;
  childCol: string;
  parent: string;
  parentCol: string;
}

export interface ClearOutcome {
  cleared: Record<string, number>;
  passes: number;
  /** Tables that could not be emptied (should be [] on success). */
  blocked: string[];
}

function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

/**
 * Closure of tables whose rows can block deletion of `roots`:
 * roots plus every table with a blocking FK path INTO the closure.
 * Exported for unit tests.
 */
export function computeBlockingClosure(
  edges: FkEdge[],
  roots: readonly string[],
): Set<string> {
  const closure = new Set<string>(roots);
  let grew = true;
  while (grew) {
    grew = false;
    for (const e of edges) {
      if (closure.has(e.parent) && !closure.has(e.child)) {
        closure.add(e.child);
        grew = true;
      }
    }
  }
  return closure;
}

/**
 * SQL subquery selecting `table`.`col` values belonging to `orgId`.
 * Org-scoped tables resolve directly; orgless tables resolve through
 * their blocking FK parents, depth-capped. Returns null when the table
 * can't be org-scoped within the depth budget. Exported for unit tests.
 */
export function buildVictimSubquery(
  table: string,
  col: string,
  orgId: number,
  edges: FkEdge[],
  orgTables: Set<string>,
  closure: Set<string>,
  depth: number = SCOPE_DEPTH,
  seen: Set<string> = new Set(),
): string | null {
  if (orgTables.has(table)) {
    return `SELECT ${ident(col)} FROM ${ident(table)} WHERE organization_id = ${Math.trunc(orgId)}`;
  }
  if (depth <= 0 || seen.has(table)) return null;
  const nextSeen = new Set(seen).add(table);
  const parts: string[] = [];
  for (const e of edges) {
    if (e.child !== table || !closure.has(e.parent)) continue;
    const parentSub = buildVictimSubquery(
      e.parent, e.parentCol, orgId, edges, orgTables, closure, depth - 1, nextSeen,
    );
    if (parentSub) {
      parts.push(
        `SELECT ${ident(col)} FROM ${ident(table)} WHERE ${ident(e.childCol)} IN (${parentSub})`,
      );
    }
  }
  return parts.length > 0 ? parts.join(" UNION ") : null;
}

/**
 * Every NO ACTION / RESTRICT foreign key in the public schema.
 *
 * Read from pg_constraint. The same question asked of information_schema
 * (four of its views joined) took about 31 seconds on this schema, past the
 * pool's 30-second statement limit, so "Clear data" failed before it deleted
 * anything. Same rows, measured 2026-12-23: 416 of 416.
 */
async function loadBlockingEdges(): Promise<FkEdge[]> {
  const result = await db.execute(sql`
    SELECT child.relname      AS child,
           child_col.attname  AS child_col,
           parent.relname     AS parent,
           parent_col.attname AS parent_col
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class child ON child.oid = c.conrelid
    JOIN pg_catalog.pg_class parent ON parent.oid = c.confrelid
    CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k(child_num, parent_num)
    JOIN pg_catalog.pg_attribute child_col
      ON child_col.attrelid = c.conrelid AND child_col.attnum = k.child_num
    JOIN pg_catalog.pg_attribute parent_col
      ON parent_col.attrelid = c.confrelid AND parent_col.attnum = k.parent_num
    WHERE c.contype = 'f'
      AND c.connamespace = 'public'::regnamespace
      AND c.confdeltype IN ('a', 'r')
  `);
  return (result.rows as Array<Record<string, unknown>>).map((r) => ({
    child: String(r.child),
    childCol: String(r.child_col),
    parent: String(r.parent),
    parentCol: String(r.parent_col),
  }));
}

async function loadOrgScopedTables(tables: Set<string>): Promise<Set<string>> {
  const result = await db.execute(sql`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'organization_id'
  `);
  const all = new Set(
    (result.rows as Array<Record<string, unknown>>).map((r) => String(r.table_name)),
  );
  return new Set([...tables].filter((t) => all.has(t)));
}

export async function clearOrganizationRecords(orgId: number): Promise<ClearOutcome> {
  if (!Number.isInteger(orgId) || orgId <= 0) {
    throw new Error(`clearOrganizationRecords: invalid orgId ${orgId}`);
  }
  const edges = await loadBlockingEdges();
  const closure = computeBlockingClosure(edges, CLEAR_ROOT_TABLES);
  const orgTables = await loadOrgScopedTables(closure);
  // Refuses while an autopay debit is clearing: its record would be deleted
  // with the note, and the borrower's money would arrive with nobody told.
  await retireNotesBeforeClear(orgId);

  const cleared: Record<string, number> = {};
  const pending = new Set(closure);
  let passes = 0;

  while (pending.size > 0 && passes < MAX_PASSES) {
    passes++;
    let settledThisPass = 0;
    for (const table of [...pending]) {
      try {
        let deleted = 0;
        if (orgTables.has(table)) {
          const r = await db.execute(
            sql.raw(`DELETE FROM ${ident(table)} WHERE organization_id = ${Math.trunc(orgId)}`),
          );
          deleted = r.rowCount ?? 0;
        } else {
          // Orgless table: remove only the rows pointing at this org's
          // victim rows — enough to unblock the parents, nothing more.
          for (const e of edges) {
            if (e.child !== table || !closure.has(e.parent)) continue;
            const sub = buildVictimSubquery(
              e.parent, e.parentCol, orgId, edges, orgTables, closure,
            );
            if (!sub) continue;
            const r = await db.execute(
              sql.raw(`DELETE FROM ${ident(table)} WHERE ${ident(e.childCol)} IN (${sub})`),
            );
            deleted += r.rowCount ?? 0;
          }
        }
        if (deleted > 0) cleared[table] = (cleared[table] ?? 0) + deleted;
        pending.delete(table);
        settledThisPass++;
      } catch {
        // Expected mid-walk: dependent rows remain — retry next pass.
      }
    }
    if (settledThisPass === 0) break; // no table can make progress — bail
  }

  const blocked = [...pending].sort();
  if (blocked.length > 0) {
    logger.error("clearOrganizationRecords left tables blocked", { orgId, blocked, passes });
  } else {
    logger.info("clearOrganizationRecords completed", {
      orgId,
      passes,
      tables: Object.keys(cleared).length,
      rows: Object.values(cleared).reduce((a, b) => a + b, 0),
    });
  }
  return { cleared, passes, blocked };
}
