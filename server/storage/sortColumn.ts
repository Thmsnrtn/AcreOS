import { getTableColumns, type AnyColumn, type Table } from "drizzle-orm";

/**
 * The column a paginated list may sort by. `sortBy` arrives as any string from
 * the query (`z.string()` in the list routes), and the repos used to index the
 * TABLE OBJECT with it through `(table as any)[sortBy]` — so a key that is a
 * property but not a column (`constructor`, `toString`) handed a function to
 * asc()/desc() instead of falling back. Only a real column of `table` is
 * accepted; anything else gets `fallback`.
 */
export function sortColumnOf<T extends Table>(table: T, sortBy: string, fallback: AnyColumn): AnyColumn {
  const columns: Record<string, AnyColumn> = getTableColumns(table);
  return Object.prototype.hasOwnProperty.call(columns, sortBy) ? columns[sortBy] : fallback;
}
