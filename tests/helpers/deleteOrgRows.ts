/**
 * Remove every row a real-database test left behind for its own organizations.
 *
 * The tables are read from the database, not listed here, so a tool under test
 * that writes to a table the test never thought of is still cleaned up. Rows
 * reference each other, so the delete is repeated until a pass removes nothing.
 */
import { sql } from "drizzle-orm";

interface Executor {
  execute: (q: ReturnType<typeof sql>) => Promise<unknown>;
}

const rowsOf = (r: unknown): Array<Record<string, unknown>> => (r as { rows?: Array<Record<string, unknown>> }).rows ?? [];

export async function deleteOrgRows(db: Executor, orgIds: number[]): Promise<void> {
  const ids = orgIds.filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return;
  const list = sql.raw(ids.join(","));
  await db.execute(sql`DELETE FROM ai_messages WHERE conversation_id IN (SELECT id FROM ai_conversations WHERE organization_id IN (${list}))`);
  const mine = (r: Record<string, unknown>) => r.table_schema === "public";
  const columns = rowsOf(await db.execute(sql`SELECT * FROM information_schema.columns`)).filter(mine);
  const base = new Set(
    rowsOf(await db.execute(sql`SELECT * FROM information_schema.tables`)).filter(mine)
      .filter((r) => r.table_type === "BASE TABLE").map((r) => String(r.table_name)),
  );
  const tables = columns
    .filter((c) => c.column_name === "organization_id" && c.data_type === "integer" && base.has(String(c.table_name)))
    .map((c) => String(c.table_name));
  if (tables.length < 100) throw new Error(`deleteOrgRows found only ${tables.length} organization tables`);
  for (let pass = 0; pass < 6; pass++) {
    let left = 0;
    for (const t of tables) {
      const table = sql.raw(`"${t}"`);
      const [n] = rowsOf(await db.execute(sql`SELECT count(*)::int AS n FROM ${table} WHERE organization_id IN (${list})`));
      if (!Number(n?.n)) continue;
      left++;
      // A row still referenced from a table later in the list goes on the next pass.
      await db.execute(sql`DELETE FROM ${table} WHERE organization_id IN (${list})`).catch(() => undefined);
    }
    if (left === 0) break;
  }
  await db.execute(sql`DELETE FROM organizations WHERE id IN (${list})`);
}
