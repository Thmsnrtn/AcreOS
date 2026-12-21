/**
 * The counties an organization holds: one rule for every surface that lists
 * them ("Your counties" on the Map door, the monthly market report).
 *
 * - Live inventory only. A deleted parcel is not inventory (the properties
 *   list's own rule: status != 'deleted'), so its county is not "yours".
 * - One county however its name was typed. "Travis", "TRAVIS" and " travis "
 *   are one county, and a state typed "tx " is TX. Grouped by the trimmed,
 *   case-folded name; the name shown is the spelling most of the parcels use.
 * - Blank names are not a county.
 * - Most-held first; ties alphabetical.
 *
 * Each surface used to run its own grouping by the raw `(state, county)`, so a
 * county typed three ways was three entries, each ranked by a third of its
 * parcels, and a county held only by deleted parcels was still listed.
 */
import { and, asc, count, desc, eq, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { properties } from "@shared/schema";

export interface InventoryCounty {
  /** Upper-cased, trimmed. */
  state: string;
  /** The spelling most of the org's parcels in this county use, trimmed. */
  county: string;
  /** Live parcels the org holds in it. */
  parcels: number;
}

export async function orgInventoryCounties(organizationId: number): Promise<InventoryCounty[]> {
  const stateKey = sql<string>`upper(trim(${properties.state}))`;
  const countyKey = sql<string>`lower(trim(${properties.county}))`;
  const rows = await db
    .select({
      state: stateKey,
      county: sql<string>`mode() within group (order by trim(${properties.county}))`,
      parcels: count(),
    })
    .from(properties)
    .where(
      and(
        eq(properties.organizationId, organizationId),
        ne(properties.status, "deleted"),
        sql`trim(${properties.state}) <> ''`,
        sql`trim(${properties.county}) <> ''`,
      ),
    )
    .groupBy(stateKey, countyKey)
    .orderBy(desc(count()), asc(stateKey), asc(countyKey));
  return rows.map((r) => ({ state: String(r.state), county: String(r.county), parcels: Number(r.parcels) }));
}
