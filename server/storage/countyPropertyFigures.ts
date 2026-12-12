/**
 * An org's tracked properties in one county, counted over the WHOLE book
 * (DEFECT-0171).
 *
 * The `marketAnalysis` agent skill filtered storage.getProperties() — the
 * capped list, NEWEST first — to the county, then counted and averaged it. On
 * a book past the cap, the oldest properties never reached the count or the
 * average it handed the model as "internal data".
 *
 * Same population as the capped getter (the org's properties not marked
 * deleted) and the same county match the skill applied: the state compared
 * upper-cased, the county lower-cased. The average is over the properties that
 * carry a market value; with none it is null, never 0.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { properties } from "@shared/schema";

export interface CountyPropertyFigures {
  /** Properties the org tracks in this county. */
  propertyCount: number;
  /** Mean market value of those that carry one, or null when none does. */
  avgMarketValue: number | null;
}

export async function countyPropertyFigures(orgId: number, state: string, county: string): Promise<CountyPropertyFigures> {
  const [row] = await db
    .select({
      propertyCount: count(),
      avgMarketValue: sql<string | null>`avg(${properties.marketValue})`,
    })
    .from(properties)
    .where(
      and(
        eq(properties.organizationId, orgId),
        sql`${properties.status} != 'deleted'`,
        sql`upper(${properties.state}) = ${state.toUpperCase()}`,
        sql`lower(${properties.county}) = ${county.toLowerCase()}`,
      ),
    );
  const avg = row?.avgMarketValue == null ? null : Number(row.avgMarketValue);
  return {
    propertyCount: Number(row?.propertyCount ?? 0),
    avgMarketValue: avg != null && Number.isFinite(avg) ? avg : null,
  };
}
