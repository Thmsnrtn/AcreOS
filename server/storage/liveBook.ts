/**
 * A property or deal the customer has not deleted.
 *
 * Properties and deals are soft-deleted by STATUS: `deleteProperty`,
 * `bulkDeleteProperties` and `bulkDeleteDeals` set `status = 'deleted'` and
 * nothing else. Both tables also carry a `deleted_at` column, but nothing in
 * the server writes either one, so `deleted_at IS NULL` is true of every row,
 * deleted or not. These predicates are the property and deal lists' own
 * rules (`propertyRepo.getProperties`, `dealRepo.getDeals`), and every read
 * that means "the customer's live book" uses them.
 *
 * tests/unit/propertiesAndDealsAreDeletedByStatus.test.ts fails on any server
 * read that filters either table on `deleted_at`, and on any writer of it.
 */
import { ne, notInArray, sql, type SQL } from "drizzle-orm";
import { deals, properties } from "@shared/schema";
import { ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";

/** A live property: the property list's rule. */
export const liveProperty = (): SQL => ne(properties.status, "deleted");

/** A live deal: the deal list's rule. */
export const liveDeal = (): SQL => notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]);

// A quoted identifier, never sql.raw: the lowercase check keeps the quoted
// `"c"` the same name as the unquoted alias `c` the surrounding SQL declares.
function sqlAlias(alias: string): SQL {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new Error(`liveBook: not a SQL alias: ${alias}`);
  return sql`${sql.identifier(alias)}`;
}

/** `liveProperty()` for raw SQL, against the `properties` row aliased `alias`. */
export function livePropertyAs(alias: string): SQL {
  return sql`${sqlAlias(alias)}.status <> 'deleted'`;
}

/** `liveDeal()` for raw SQL, against the `deals` row aliased `alias`. */
export function liveDealAs(alias: string): SQL {
  return sql`${sqlAlias(alias)}.status NOT IN (${sql.join(
    ADMINISTRATIVE_DEAL_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )})`;
}
