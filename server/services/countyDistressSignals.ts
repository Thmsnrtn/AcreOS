/**
 * County distress signals for ONE organization — what its own tax-sale lists
 * say about a county.
 *
 * SOURCE: `tax_sale_listings` rows the organization put on record (the CSV lot
 * lists it imported through server/services/taxSaleCsvImport.ts, or entered by
 * hand). Nothing is scraped: a scraped tax-lien data plane is a separate
 * founder-gated bet (docs/company/founder-decisions-2026-07-28.md §14). No
 * licensed county open-data source of delinquency is registered today, so this
 * is the only source, and `sources` says so on every answer.
 *
 * These are ORG data and never leave the org: every query carries the
 * organization id, and nothing here is written to a shared table.
 *
 * MEANINGS (the deal machine reads these; keep them stable):
 *   parcelsListed          listings on record for the county (one per row)
 *   multiYearDelinquent    listings stating two or more delinquent tax years
 *   amountOwedStated       listings whose list states an amount owed
 *   totalOwedCents         sum over THOSE listings only; null when none stated
 *   medianOwedCents        median over those listings; null when none stated
 *   upcomingSales90d       listings whose stated sale date is today..+90 days
 *   nextSaleDate           the earliest sale date INSIDE that 90-day window
 *                          (YYYY-MM-DD), else null
 * A count is 0 when the org has listed nothing; an amount is null when no
 * list stated one — never a 0 standing in for "not stated".
 */
import { and, eq, isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { db } from "../db";
import { leads, taxSaleListings } from "@shared/schema";
import { taxDelinquentPipeline } from "./taxDelinquentPipeline";

export interface CountyDistressSignals {
  state: string;
  county: string;
  sources: Array<"org_tax_sale_lists">;
  parcelsListed: number;
  multiYearDelinquent: number;
  amountOwedStated: number;
  totalOwedCents: number | null;
  medianOwedCents: number | null;
  upcomingSales90d: number;
  nextSaleDate: string | null;
}

const DAY_MS = 86_400_000;

/**
 * "Brewster County" / "brewster" → "brewster". Linear: the county comes from
 * the request, so no backtracking regex runs on it.
 */
function countyMatchKey(county: string): string {
  const t = county.trim().toLowerCase();
  return t.endsWith(" county") ? t.slice(0, -" county".length).trimEnd() : t;
}

/** A stored county that is this county, whatever its case, padding or " County" suffix. */
export function isCounty(column: AnyColumn, county: string): SQL {
  return sql`lower(regexp_replace(btrim(${column}), '\\s+county$', '', 'i')) = ${countyMatchKey(county)}`;
}

/**
 * How many of the leads on this org's tax-delinquent list are in the county:
 * the list the county page links to, so its tile and that page count the same
 * leads (tagged by an import, not deleted, in the state the list reads).
 */
export async function countDelinquentLeadsInCounty(organizationId: number, state: string, county: string): Promise<number> {
  const { leads: listed } = await taxDelinquentPipeline.listDelinquentLeads({
    organizationId,
    stateCode: state,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const key = countyMatchKey(county);
  const named = listed.filter((l) => countyMatchKey(l.county) === key).length;
  // A list row with no county may still have one in the lead's own column.
  const unnamed = listed.filter((l) => !l.county.trim()).map((l) => l.id);
  if (unnamed.length === 0) return named;
  const stored = sql<number>`count(*)::int`;
  const [row] = await db
    .select({ stored })
    .from(leads)
    .where(and(
      eq(leads.organizationId, organizationId),
      isNull(leads.deletedAt),
      sql`${leads.id} = ANY(${sql.param(unnamed)}::int[])`,
      isCounty(leads.county, county),
    ));
  return named + Number(row?.stored ?? 0);
}

export async function getCountyDistressSignals(
  organizationId: number,
  state: string,
  county: string,
  now: Date,
): Promise<CountyDistressSignals> {
  const today = now.toISOString().slice(0, 10);
  const in90 = new Date(now.getTime() + 90 * DAY_MS).toISOString().slice(0, 10);
  const owedCents = sql`round(${taxSaleListings.totalTaxOwed} * 100)`;
  const [row] = await db
    .select({
      parcelsListed: sql<number>`count(*)::int`,
      multiYearDelinquent: sql<number>`count(*) FILTER (WHERE coalesce(cardinality(${taxSaleListings.taxYearsDelinquent}), 0) >= 2)::int`,
      amountOwedStated: sql<number>`count(${taxSaleListings.totalTaxOwed})::int`,
      totalOwedCents: sql<string | null>`sum(${owedCents})`,
      medianOwedCents: sql<string | null>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ${owedCents})`,
      upcomingSales90d: sql<number>`count(*) FILTER (WHERE ${taxSaleListings.saleDate} BETWEEN ${today}::date AND ${in90}::date)::int`,
      nextSaleDate: sql<string | null>`min(${taxSaleListings.saleDate}) FILTER (WHERE ${taxSaleListings.saleDate} BETWEEN ${today}::date AND ${in90}::date)`,
    })
    .from(taxSaleListings)
    .where(
      and(
        eq(taxSaleListings.organizationId, organizationId),
        sql`upper(${taxSaleListings.state}) = ${state.toUpperCase()}`,
        isCounty(taxSaleListings.county, county),
      ),
    );
  const num = (v: unknown): number | null => (v === null || v === undefined ? null : Math.round(Number(v)));
  const next = row?.nextSaleDate ?? null;
  return {
    state: state.toUpperCase(),
    county,
    sources: ["org_tax_sale_lists"],
    parcelsListed: row?.parcelsListed ?? 0,
    multiYearDelinquent: row?.multiYearDelinquent ?? 0,
    amountOwedStated: row?.amountOwedStated ?? 0,
    totalOwedCents: num(row?.totalOwedCents),
    medianOwedCents: num(row?.medianOwedCents),
    upcomingSales90d: row?.upcomingSales90d ?? 0,
    nextSaleDate: next === null ? null : typeof next === "string" ? next.slice(0, 10) : new Date(next as unknown as Date).toISOString().slice(0, 10),
  };
}
