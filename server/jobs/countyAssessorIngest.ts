/**
 * County market intelligence — the nightly county feed (job name
 * `county_assessor_ingest`, kept so its job-health history carries over).
 *
 * WHAT IT PRODUCES
 * ----------------
 * One `county_markets` row per county an organization actually works, with
 * these meanings (the deal machine and the county-opportunity report read
 * them; keep them stable):
 *
 *   median_price_per_acre  MEDIAN $/acre of arm's-length land sales recorded
 *                          in the last 12 months. NULL unless at least
 *                          MIN_SALES_FOR_PRICE such sales were observed.
 *   recent_sales_count     arm's-length sales observed in the last 12 months.
 *                          NULL when the source holds no sales for the county.
 *   sales_last_90_days     the same count over the last 90 days (velocity).
 *   price_change_percent   change of the 12-month median vs the prior 12
 *                          months' median. NULL unless BOTH windows reach
 *                          MIN_SALES_FOR_PRICE.
 *   sample_size            arm's-length sales the median was taken over.
 *   stats_status           "measured" | "insufficient_data" | "no_source".
 *   stats_source           where the sales came from (see SALE SOURCES).
 *   avg_days_on_market,
 *   investor_demand_score  never written: nothing measures them yet.
 *
 * Counts come from the most recent recorded sale per parcel, so they are a
 * lower bound on true volume.
 *
 * WHAT IT REFUSES TO DO
 * ---------------------
 * - Estimate. A county without enough recorded sales gets NULLs and
 *   stats_status "insufficient_data" — never a price from a table of medians.
 *   (This file used to price land from a hardcoded per-county
 *   `medianSalePrice / avgAcreage` when no comps came back.)
 * - Choose counties from a hardcoded list. The counties are the ones
 *   organizations work: their target counties, properties, leads and
 *   imported tax-sale lists. Only the (state, county) pair leaves the
 *   organization; no org data is written to the shared table.
 * - Scrape. Tax-delinquent records come only from an organization's own
 *   imported lists (server/services/taxSaleCsvImport.ts); a scraped tax-lien
 *   data plane is a separate founder-gated bet
 *   (docs/company/founder-decisions-2026-07-28.md §14).
 * - Spend AcreOS's money unbidden. The one paid lane (ATTOM on AcreOS's key)
 *   runs only if the licence register lets its figures be stored for every
 *   organization (today it does not) AND the founder has set a monthly
 *   platform data budget (server/services/providers/platformDataBudget.ts,
 *   default 0 = off). Each lookup reserves its price first.
 *
 * SALE SOURCES
 * ------------
 * "owned_public_record": sales on the KEPT copy of a county's parcels
 * (parcel_snapshots, source owned_pipeline, organization_id NULL). Only
 * sources whose licence lets us keep a copy reach that store
 * (server/services/landData/ownedParcelStore.ts), so the derived statistics
 * may be stored and shown to every organization.
 *
 * "attom_licensed": ATTOM recorded land sales via the provider registry, for a
 * county the free source could not measure — only through the vendor lane
 * above.
 *
 * SCHEDULE: daily at/after 23:00 UTC, through the shared job runtime
 * (startCountyMarketIntelJob in server/jobs/countyCoverageJobs.ts): one
 * lock, per-county failure isolation, a job_health_logs row per run.
 */

import { db } from "../db";
import { backgroundJobs, countyMarkets } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { mayCacheAndRedistribute } from "../services/providers/data-licenses";
import { attomProvider, type CountyLandSale } from "../services/providers/attom-provider";
import { providerRegistry } from "../services/providers/provider-registry";
import { reservePlatformDataSpend, releasePlatformDataSpend } from "../services/providers/platformDataBudget";

const COUNTY_MARKET_JOB_NAME = "county_assessor_ingest";
/** Fewest arm's-length sales a median may be taken over. */
const MIN_SALES_FOR_PRICE = 5;
/** Most counties refreshed per nightly run (most-targeted, stalest first). */
const MAX_COUNTIES_PER_RUN = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Statistics (pure)
// ---------------------------------------------------------------------------

export interface CountySale {
  saleDate: Date;
  salePrice: number;
  acreage: number;
}

/**
 * W3.2 comps discipline: recorded transfers include non-market conveyances —
 * $1/$10 family deeds, quitclaims, estate transfers. A nominal total price or
 * an absurd price per acre is the classic signature; such a row is not a
 * sale for market purposes.
 */
function isNominalTransfer(s: { salePrice: number; acreage: number }): boolean {
  const ppa = s.acreage > 0 ? s.salePrice / s.acreage : 0;
  return s.salePrice < 1000 || ppa < 50;
}

export type CountyStatsStatus = "measured" | "insufficient_data" | "no_source";

export interface CountyMarketStats {
  status: CountyStatsStatus;
  medianPricePerAcre: number | null;
  recentSalesCount: number | null;
  salesLast90Days: number | null;
  priceChangePercent: number | null;
  sampleSize: number;
  nominalTransfersExcluded: number;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function computeCountyMarketStats(sales: CountySale[], now: Date): CountyMarketStats {
  const valid = sales.filter(
    (s) => s.saleDate instanceof Date && !Number.isNaN(s.saleDate.getTime()) && s.saleDate <= now && s.salePrice > 0 && s.acreage > 0,
  );
  if (valid.length === 0) {
    return {
      status: "no_source",
      medianPricePerAcre: null,
      recentSalesCount: null,
      salesLast90Days: null,
      priceChangePercent: null,
      sampleSize: 0,
      nominalTransfersExcluded: 0,
    };
  }
  const armsLength = valid.filter((s) => !isNominalTransfer(s));
  const t = now.getTime();
  const last12 = armsLength.filter((s) => t - s.saleDate.getTime() <= 365 * DAY_MS);
  const prior12 = armsLength.filter((s) => {
    const age = t - s.saleDate.getTime();
    return age > 365 * DAY_MS && age <= 730 * DAY_MS;
  });
  const last90 = armsLength.filter((s) => t - s.saleDate.getTime() <= 90 * DAY_MS);
  const ppa = (xs: CountySale[]) => xs.map((s) => s.salePrice / s.acreage);

  const medianNow = last12.length >= MIN_SALES_FOR_PRICE ? median(ppa(last12)) : null;
  const medianPrior = prior12.length >= MIN_SALES_FOR_PRICE ? median(ppa(prior12)) : null;
  const priceChangePercent =
    medianNow !== null && medianPrior !== null && medianPrior > 0 ? ((medianNow - medianPrior) / medianPrior) * 100 : null;

  return {
    status: medianNow !== null ? "measured" : "insufficient_data",
    medianPricePerAcre: medianNow,
    recentSalesCount: last12.length,
    salesLast90Days: last90.length,
    priceChangePercent,
    sampleSize: medianNow !== null ? last12.length : 0,
    nominalTransfersExcluded: valid.length - armsLength.length,
  };
}

// ---------------------------------------------------------------------------
// County selection — what organizations actually work
// ---------------------------------------------------------------------------

export interface TargetCounty {
  state: string;
  county: string;
  /** Distinct organizations working this county. */
  orgCount: number;
}

/** "brewster county" / "BREWSTER" → "Brewster"; null for an unusable name. */
function normalizeCountyKey(county: string | null | undefined): string | null {
  const c = String(county ?? "")
    .trim()
    .replace(/\s+(county|parish|borough)$/i, "")
    .replace(/\s+/g, " ");
  if (!c || c.length > 64) return null;
  return c
    .toLowerCase()
    .split(" ")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function normalizeStateKey(state: string | null | undefined): string | null {
  const s = String(state ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : null;
}

/**
 * Merge (state, county, orgId) observations from several sources into a
 * de-duplicated, ranked county list: most organizations first, then the
 * county whose stats are stalest (never-measured first).
 */
export function rankTargetCounties(
  rows: Array<{ state: string | null; county: string | null; orgId: number | null }>,
  lastUpdated: Map<string, Date | null>,
  limit: number = MAX_COUNTIES_PER_RUN,
): TargetCounty[] {
  const byKey = new Map<string, { state: string; county: string; orgs: Set<number> }>();
  for (const r of rows) {
    const state = normalizeStateKey(r.state);
    const county = normalizeCountyKey(r.county);
    if (!state || !county || r.orgId == null) continue;
    const key = `${state}|${county}`;
    const e = byKey.get(key) ?? { state, county, orgs: new Set<number>() };
    e.orgs.add(r.orgId);
    byKey.set(key, e);
  }
  // Never-measured sorts first (0), then oldest update.
  const ts = (k: string) => lastUpdated.get(k)?.getTime() ?? 0;
  return Array.from(byKey.entries())
    .sort(([ka, a], [kb, b]) => b.orgs.size - a.orgs.size || ts(ka) - ts(kb) || ka.localeCompare(kb))
    .slice(0, limit)
    .map(([, e]) => ({ state: e.state, county: e.county, orgCount: e.orgs.size }));
}

async function rowsOf<T>(q: Promise<unknown>): Promise<T[]> {
  const r = (await q) as { rows?: T[] };
  return r.rows ?? [];
}

/** Every (state, county, org) an organization has put on record. */
export async function selectTargetCounties(limit: number = MAX_COUNTIES_PER_RUN): Promise<TargetCounty[]> {
  type Row = { state: string | null; county: string | null; org_id: number | null };
  const rows = await rowsOf<Row>(
    db.execute(sql`
      SELECT DISTINCT state, name AS county, organization_id AS org_id
        FROM target_counties WHERE status NOT IN ('paused', 'exhausted')
      UNION
      SELECT DISTINCT state, county, organization_id FROM properties
      UNION
      SELECT DISTINCT state, county, organization_id FROM tax_sale_listings WHERE organization_id IS NOT NULL
      UNION
      SELECT DISTINCT state, county, organization_id FROM leads WHERE state IS NOT NULL AND county IS NOT NULL AND deleted_at IS NULL
    `),
  );
  const updated = await db
    .select({ state: countyMarkets.state, county: countyMarkets.county, lastUpdated: countyMarkets.lastUpdated })
    .from(countyMarkets);
  const lastUpdated = new Map<string, Date | null>();
  for (const u of updated) lastUpdated.set(`${u.state}|${u.county}`, u.lastUpdated ?? null);
  return rankTargetCounties(
    rows.map((r) => ({ state: r.state, county: r.county, orgId: r.org_id })),
    lastUpdated,
    limit,
  );
}

// ---------------------------------------------------------------------------
// Sale source — the kept, licensed public-record parcels
// ---------------------------------------------------------------------------

const OWNED_PUBLIC_RECORD_SOURCE = "owned_public_record";

/** Recorded sales in the last 24 months on a county's kept parcels. */
async function loadOwnedPublicRecordSales(state: string, county: string, now: Date): Promise<CountySale[]> {
  const since = new Date(now.getTime() - 730 * DAY_MS);
  type Row = { last_sale_date: Date | string; last_sale_price: string; acres: string };
  const rows = await rowsOf<Row>(
    db.execute(sql`
      SELECT last_sale_date, last_sale_price, acres
        FROM parcel_snapshots
       WHERE organization_id IS NULL
         AND source = 'owned_pipeline'
         AND state = ${state}
         AND lower(county) = ${county.toLowerCase()}
         AND last_sale_date >= ${since}
         AND last_sale_price IS NOT NULL
         AND acres IS NOT NULL
    `),
  );
  return rows.map((r) => ({
    saleDate: new Date(r.last_sale_date),
    salePrice: Number(r.last_sale_price),
    acreage: Number(r.acres),
  }));
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

async function writeCountyMarketStats(
  state: string,
  county: string,
  stats: CountyMarketStats,
  source: string,
  now: Date,
): Promise<void> {
  const fields = {
    medianPricePerAcre: stats.medianPricePerAcre === null ? null : stats.medianPricePerAcre.toFixed(2),
    recentSalesCount: stats.recentSalesCount,
    salesLast90Days: stats.salesLast90Days,
    priceChangePercent: stats.priceChangePercent === null ? null : stats.priceChangePercent.toFixed(2),
    sampleSize: stats.sampleSize,
    statsStatus: stats.status,
    statsSource: stats.status === "no_source" ? null : source,
    lastUpdated: now,
  };
  await db
    .insert(countyMarkets)
    .values({
      state,
      county,
      ...fields,
      // Never written: nothing measures them. A value here would be read
      // back by routes-epic-services.ts and countyOpportunityScore as a
      // measured market fact ("90 average days on market"), which is how
      // the old `avgDaysOnMarket: 90` placeholder became data.
      avgDaysOnMarket: null,
      investorDemandScore: null,
    })
    .onConflictDoUpdate({
      target: [countyMarkets.state, countyMarkets.county],
      // Clear them on update too: a row written before this job was honest
      // could still carry an old placeholder, and it must not survive a run.
      set: { ...fields, avgDaysOnMarket: null, investorDemandScore: null },
    });
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Vendor lane — AcreOS-funded, closed unless licence AND budget allow
// ---------------------------------------------------------------------------

/** The register name ATTOM results carry (data-licenses.ts). */
const ATTOM_SOURCE = "ATTOM Data";
const ATTOM_STATS_SOURCE = "attom_licensed";

export type VendorLaneState = { open: true } | { open: false; reason: "licence" | "not_configured" };

/**
 * Whether the vendor lane may run at all tonight. Two conditions, both
 * required, checked once per run and before any spend:
 *   - LICENCE: county_markets is shown to every organization, so a vendor's
 *     figures may be stored there only if the licence register lets AcreOS
 *     store and re-serve them. ATTOM ships redistributable "no" until a
 *     signed contract upgrades the register — so today this lane is closed.
 *   - A platform ATTOM key exists.
 * The BUDGET is checked per lookup (reservePlatformDataSpend).
 */
async function vendorLaneState(): Promise<VendorLaneState> {
  if (!mayCacheAndRedistribute(ATTOM_SOURCE)) return { open: false, reason: "licence" };
  if (!(await attomProvider.isConfigured().catch(() => false))) return { open: false, reason: "not_configured" };
  return { open: true };
}

export type VendorSalesResult = { sales: CountySale[] } | { refused: "budget_off" | "budget_exhausted" };

/**
 * One county's recorded land sales from ATTOM, on AcreOS's key, through the
 * provider registry (circuit breaker, licence-aware cache, telemetry). The
 * list price is reserved from the founder's platform data budget first; no
 * reservation, no call.
 */
async function loadAttomSalesPlatformFunded(state: string, county: string): Promise<VendorSalesResult> {
  const cents = attomProvider.costPerLookupCents("comps");
  const reservation = await reservePlatformDataSpend(cents, `county_market:${state}:${county}`);
  if (!reservation.ok) return { refused: reservation.reason };
  let billed = false;
  try {
    const result = await providerRegistry.lookup(
      "comps",
      { type: "county", state, county, acreageMin: 0.1, acreageMax: 10_000, monthsBack: 24 },
      "pro",
      cents,
      undefined,
      { allowProviders: ["attom"] },
    );
    billed = !!result && !result.cached && result.costCents > 0;
    const rows = Array.isArray(result?.data) ? (result!.data as CountyLandSale[]) : [];
    return {
      sales: rows.map((r) => ({ saleDate: new Date(r.saleDate), salePrice: r.salePrice, acreage: r.acreage })),
    };
  } finally {
    if (!billed) await releasePlatformDataSpend(reservation);
  }
}

export interface CountyMarketIntelDeps {
  selectCounties: (limit: number) => Promise<TargetCounty[]>;
  loadSales: (state: string, county: string, now: Date) => Promise<CountySale[]>;
  writeStats: (state: string, county: string, stats: CountyMarketStats, source: string, now: Date) => Promise<void>;
  vendorLane: () => Promise<VendorLaneState>;
  loadVendorSales: (state: string, county: string) => Promise<VendorSalesResult>;
  now: () => Date;
}

const defaultDeps: CountyMarketIntelDeps = {
  selectCounties: selectTargetCounties,
  loadSales: loadOwnedPublicRecordSales,
  writeStats: writeCountyMarketStats,
  vendorLane: vendorLaneState,
  loadVendorSales: loadAttomSalesPlatformFunded,
  now: () => clock.now(),
};

export interface CountyMarketIntelSummary {
  countiesSelected: number;
  measured: number;
  insufficientData: number;
  noSource: number;
  failed: number;
  failures: Array<{ state: string; county: string; error: string }>;
  /** "open", or why the AcreOS-funded vendor lane did not run. */
  vendorLane: "open" | "licence" | "not_configured" | "budget_off" | "budget_exhausted";
  vendorLookups: number;
}

/**
 * One nightly pass. A county that throws is recorded and skipped; the rest
 * still run. If every selected county fails the run itself fails, so the
 * job-health log shows a failure rather than a green run that did nothing.
 *
 * Free licensed sales first; the vendor lane only for a county the free lane
 * could not measure, and only while it is open. A budget refusal closes it
 * for the rest of the run.
 */
export async function runCountyMarketIntel(overrides: Partial<CountyMarketIntelDeps> = {}): Promise<CountyMarketIntelSummary> {
  const deps = { ...defaultDeps, ...overrides };
  const now = deps.now();
  const counties = await deps.selectCounties(MAX_COUNTIES_PER_RUN);
  const lane = counties.length > 0 ? await deps.vendorLane() : ({ open: false, reason: "not_configured" } as const);
  const summary: CountyMarketIntelSummary = {
    countiesSelected: counties.length,
    measured: 0,
    insufficientData: 0,
    noSource: 0,
    failed: 0,
    failures: [],
    vendorLane: lane.open ? "open" : lane.reason,
    vendorLookups: 0,
  };
  for (const c of counties) {
    try {
      const sales = await deps.loadSales(c.state, c.county, now);
      let stats = computeCountyMarketStats(sales, now);
      let source = OWNED_PUBLIC_RECORD_SOURCE;
      if (stats.status !== "measured" && summary.vendorLane === "open") {
        const v = await deps.loadVendorSales(c.state, c.county);
        if ("refused" in v) {
          summary.vendorLane = v.refused;
        } else {
          summary.vendorLookups++;
          const vendorStats = computeCountyMarketStats(v.sales, now);
          if (vendorStats.status !== "no_source") {
            stats = vendorStats;
            source = ATTOM_STATS_SOURCE;
          }
        }
      }
      await deps.writeStats(c.state, c.county, stats, source, now);
      if (stats.status === "measured") summary.measured++;
      else if (stats.status === "insufficient_data") summary.insufficientData++;
      else summary.noSource++;
    } catch (err) {
      summary.failed++;
      const error = err instanceof Error ? err.message : String(err);
      if (summary.failures.length < 20) summary.failures.push({ state: c.state, county: c.county, error: error.slice(0, 200) });
      logger.warn("[CountyMarketIntel] county failed", { metadata: { state: c.state, county: c.county, error } });
    }
  }
  if (counties.length > 0 && summary.failed === counties.length) {
    throw new Error(`county market intel: all ${counties.length} counties failed (first: ${summary.failures[0]?.error})`);
  }
  return summary;
}

/** The scheduled entry point: one run, its summary kept in background_jobs. */
export async function processCountyMarketIntelJob(): Promise<CountyMarketIntelSummary> {
  const startedAt = clock.now();
  const [jobRow] = await db
    .insert(backgroundJobs)
    .values({ type: COUNTY_MARKET_JOB_NAME, status: "running", scheduledFor: startedAt, payload: {} })
    .returning({ id: backgroundJobs.id });
  try {
    const summary = await runCountyMarketIntel();
    const result = { ...summary, durationMs: clock.nowMs() - startedAt.getTime() };
    logger.info("[CountyMarketIntel] run complete", { metadata: { detail: JSON.stringify(result) } });
    if (jobRow) {
      await db.update(backgroundJobs).set({ status: "completed", completedAt: clock.now(), result }).where(eq(backgroundJobs.id, jobRow.id));
    }
    return summary;
  } catch (err) {
    if (jobRow) {
      await db
        .update(backgroundJobs)
        .set({ status: "failed", completedAt: clock.now(), error: err instanceof Error ? err.message : String(err) })
        .where(eq(backgroundJobs.id, jobRow.id));
    }
    throw err;
  }
}
