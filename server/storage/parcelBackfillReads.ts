/**
 * The properties a bulk parcel lookup still has to locate, over the WHOLE
 * property book (DEFECT-0171).
 *
 * `POST /api/properties/fetch-all-parcels` loaded getProperties(), the
 * 5000-row capped list, NEWEST first, and filtered it for rows with no parcel
 * boundary. Past 5000 properties the oldest were never seen, so their
 * boundaries were never fetched, and when every fresh row already had one the
 * route answered "All properties already have parcel boundaries" while older
 * ones did not.
 *
 * The selection is now one org-scoped query with the capped list's own row
 * predicate (not soft-deleted) plus the route's own filter (no boundary yet;
 * an APN, a state and a county to look it up by). The three are NOT NULL
 * columns, so the JS truthiness test only ever excluded the empty string,
 * and that is what the query excludes. It returns at most `limit` rows, newest first as
 * before, and the count of every row that qualifies, so a caller can say how
 * many are left rather than claiming there are none.
 *
 * A run is bounded (founder ruling 2026-12-17B item 6: at most 25 records and
 * about 20 seconds per click), so a pass over a large book takes several
 * clicks. Each click continues after the last property the previous one
 * finished, rather than starting from the top again: otherwise 25 parcels no
 * provider can find would be retried on every click and nothing older would
 * ever be reached.
 */
import { and, desc, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { properties, type Property } from "@shared/schema";

function missingBoundary(orgId: number): SQL {
  return and(
    eq(properties.organizationId, orgId),
    ne(properties.status, "deleted"),
    isNull(properties.parcelBoundary),
    ne(properties.apn, ""),
    ne(properties.state, ""),
    ne(properties.county, ""),
  ) as SQL;
}

/**
 * Rows strictly AFTER the property `afterId` in the selection's own order
 * (createdAt desc, id desc), compared as a row value against that property's
 * stored values, so timestamp precision cannot skip or repeat a row. The
 * cursor property is looked up inside the same org; a cursor from another org,
 * or one that no longer exists, matches nothing.
 */
function afterCursor(orgId: number, afterId: number): SQL {
  return sql`(${properties.createdAt}, ${properties.id}) < (
    select c.created_at, c.id from properties c
    where c.id = ${afterId} and c.organization_id = ${orgId}
  )`;
}

/**
 * `afterId` continues a pass that an earlier, bounded run stopped part-way
 * through. `rows` and `remainingInPass` are read from that point on; `total`
 * is always the whole book, so "nothing left to locate" is judged on the book
 * and never on the tail of a pass.
 */
export async function propertiesMissingBoundary(
  orgId: number,
  limit: number,
  afterId: number | null = null,
): Promise<{ rows: Property[]; total: number; remainingInPass: number }> {
  const where = missingBoundary(orgId);
  const passWhere = afterId == null ? where : (and(where, afterCursor(orgId, afterId)) as SQL);
  const rows = await db
    .select()
    .from(properties)
    .where(passWhere)
    .orderBy(desc(properties.createdAt), desc(properties.id))
    .limit(limit);
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(properties)
    .where(where);
  const [{ m }] =
    afterId == null
      ? [{ m: n }]
      : await db.select({ m: sql<number>`count(*)::int` }).from(properties).where(passWhere);
  return { rows, total: Number(n), remainingInPass: Number(m) };
}
