/**
 * Journey-proof harness — the realdb rehearsal's residue check.
 *
 * A spec's `cleanupTables` is a hand-kept list of the tables its walk
 * writes. A list that misses one does not fail the cleanup: the org row
 * deletes (no foreign key, or a cascading one), and the walk's rows stay in
 * the database for every later test to read. This reads the WHOLE declared
 * population instead — every table in shared/schema with an
 * organization_id or org_id column — and returns each table that still
 * holds a row of the walk org, plus the walk org itself and the walk user
 * if either survived. A harness test asserts it is empty.
 *
 * POPULATION: the Drizzle schema, not the database catalog. Measured
 * 2026-12-10 against a database built with `db:build-from-repo`: the schema
 * declares 425 org-scoped tables; the built database has three more
 * (autonomous_decisions, lead_photos, payoff_quotes) that exist only in
 * migrations, and none is written by a walk that runs through product
 * routes, which use the schema. Every query is a Drizzle builder — no raw
 * SQL template — so the raw-SQL column gate (rawSqlColumnsExist) reads
 * nothing it cannot resolve here.
 *
 * Imported only by rehearsal test files, after their mocks are registered;
 * server code is imported lazily for the same reason as drivers/realdb.ts.
 */
import { count, eq, getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable, type PgColumn } from "drizzle-orm/pg-core";

/** Fewer org-scoped tables than this means the schema walk broke, not that the walk is clean. */
const ORG_SCOPED_TABLE_FLOOR = 400;

export async function walkResidue(orgId: number | string, tag: string): Promise<string[]> {
  const { db } = await import("../../../server/db");
  const schema: Record<string, unknown> = await import("@shared/schema");
  const { organizations, users } = await import("@shared/schema");

  const scoped = new Map<string, { table: PgTable; column: PgColumn }>();
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const name = getTableName(value);
    if (scoped.has(name)) continue;
    const column = Object.values(getTableColumns(value)).find((c) => c.name === "organization_id" || c.name === "org_id");
    if (column) scoped.set(name, { table: value, column: column as PgColumn });
  }
  if (scoped.size < ORG_SCOPED_TABLE_FLOOR) {
    throw new Error(`walkResidue found only ${scoped.size} org-scoped tables in shared/schema — the schema walk is broken, not the walk clean`);
  }

  const numericOrg = Number(orgId);
  const residue: string[] = [];
  for (const [name, { table, column }] of [...scoped].sort(([a], [b]) => a.localeCompare(b))) {
    // Some org columns are text; compare in the column's own type.
    const value = column.dataType === "string" ? String(orgId) : numericOrg;
    const [row] = await db.select({ n: count() }).from(table).where(eq(column, value));
    if (Number(row?.n) > 0) residue.push(`${name}: ${row.n}`);
  }
  const [org] = await db.select({ n: count() }).from(organizations).where(eq(organizations.id, numericOrg));
  if (Number(org?.n) > 0) residue.push(`organizations: ${org.n}`);
  const [user] = await db.select({ n: count() }).from(users).where(eq(users.id, `${tag}-user`));
  if (Number(user?.n) > 0) residue.push(`users: ${user.n}`);
  return residue;
}
