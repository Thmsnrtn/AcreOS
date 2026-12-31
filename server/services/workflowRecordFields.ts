/**
 * Which fields a workflow's "Update record" step may write.
 *
 * Drizzle drops a key that is not a column, and the repositories drop identity,
 * audit and single-writer columns, both without a word. A step naming one would
 * report "updated" having changed nothing, so the engine asks here first.
 */
import { getTableColumns } from "drizzle-orm";
import { deals, leads, properties } from "@shared/schema";
import { LEAD_OWN_WRITER_KEYS } from "@shared/contracts/serverOwnedFields";
import { omitProtectedFields } from "../utils/updatePayload";

/** The names in `updates` that would not be written. Empty when all of them would. */
export function unwritableRecordFields(entityType: string | undefined, updates: Record<string, unknown>): string[] {
  const table = entityType === "lead" ? leads : entityType === "property" ? properties : entityType === "deal" ? deals : null;
  if (!table) return []; // the step refuses the record type itself
  const columns = getTableColumns(table);
  const kept = omitProtectedFields(updates);
  const ownWriter: readonly string[] = entityType === "lead" ? LEAD_OWN_WRITER_KEYS : [];
  return Object.keys(updates).filter((key) => !Object.hasOwn(columns, key) || !Object.hasOwn(kept, key) || ownWriter.includes(key));
}
