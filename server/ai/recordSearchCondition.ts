import { or, sql, type SQL } from "drizzle-orm";

/**
 * The support agent's `search` lookup WHERE: any whitelisted column contains
 * the term. Each column is a quoted IDENTIFIER and the term a bound PARAMETER;
 * the column names used to be spliced in with sql.raw. Pinned with hostile
 * values by tests/unit/sqlRawSitesBindHostileValues.test.ts.
 */
export function recordSearchCondition(fields: readonly string[], searchTerm: string): SQL {
  const searchPattern = `%${searchTerm}%`;
  return or(...fields.map((f) => sql`COALESCE(${sql.identifier(f)}::text, '') ILIKE ${searchPattern}`))!;
}
