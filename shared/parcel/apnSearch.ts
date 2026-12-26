/**
 * Matching a parcel number however it was typed.
 *
 * Counties print APNs with dashes, dots or spaces ("123-45-678"); lists store
 * them with or without. Both sides are compared as letters and digits only, the
 * alphabet parcelRef's candidate lookups use. A search finds rows to look at; it
 * never decides that two parcels are the same one (parcelKey does).
 */
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { apnQueryVariants } from "./parcelRef";

/**
 * The letters and digits of a query that looks like an APN, upper-cased, or
 * null when it does not (a name, a street, an email). Every word must carry a
 * digit and the whole at least three, so "123 Main St" and "Lot 4" are not APNs.
 * The result holds no LIKE wildcard.
 */
export function apnSearchKey(query: string): string | null {
  const q = query.trim().replace(/^(?:apn\b|parcel\b)?\s*[:#]?\s*/i, "");
  if (!/^[a-z0-9 ./_-]+$/i.test(q)) return null;
  if (!q.split(/\s+/).every((word) => /\d/.test(word))) return null;
  const [key = ""] = apnQueryVariants(q); // the bare form comes first
  return key.length >= 4 && key.replace(/\D/g, "").length >= 3 ? key : null;
}

/** A stored APN reduced the same way. */
export const apnKeySql = (column: SQLWrapper): SQL => sql`upper(regexp_replace(${column}, '[^a-zA-Z0-9]', '', 'g'))`;

/** The stored APN is, or starts with, this key. */
export const apnMatches = (column: SQLWrapper, key: string): SQL => sql`${apnKeySql(column)} LIKE ${`${key}%`}`;
