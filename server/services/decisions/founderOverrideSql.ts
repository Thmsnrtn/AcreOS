import { sql, type SQL } from "drizzle-orm";
import { decisionsInboxItems } from "@shared/schema";
import { MACHINE_RESOLUTION_STAMP_PREFIXES } from "@shared/decisions/founderOverride";

/**
 * SQL twin of `isFounderOverride` (shared/decisions/founderOverride.ts): true
 * when founder_override_action holds something the founder did, false when it
 * is null, empty, or a machine stamp (`[AUTO] `, `[AUTO-REJECT] `,
 * `[DEFAULT after `). Built from the same prefix list, compared with
 * starts_with so no character in a prefix is a pattern.
 *
 * `column` defaults to the drizzle column. A raw-SQL reader that names the
 * column bare passes `sql.identifier("founder_override_action")`.
 */
export function founderOverrideRecorded(
  column: SQL | typeof decisionsInboxItems.founderOverrideAction = decisionsInboxItems.founderOverrideAction,
): SQL {
  const notStamped = MACHINE_RESOLUTION_STAMP_PREFIXES.map((p) => sql`NOT starts_with(${column}, ${p})`);
  return sql`(${column} IS NOT NULL AND ${column} <> '' AND ${sql.join(notStamped, sql` AND `)})`;
}
