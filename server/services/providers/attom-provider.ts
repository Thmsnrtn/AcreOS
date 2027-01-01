/**
 * ATTOM Data Provider — ATTOM Data API for property details, valuations, comps.
 * Base: https://api.gateway.attomdata.com, auth via apikey header.
 * Tier: pro. Cost: 5–20 cents.
 */
import { logger } from "../../utils/logger";
import { db } from "../../db";
import { sql } from "drizzle-orm";
import type {
  DataCategory,
  DataProvider,
  LookupInput,
  LookupResult,
  ProviderHealthStatus,
  ProviderLookupContext,
} from "./types";
import crypto from "crypto";
import { clock } from "../../utils/clock";
import { NoRecordError, NotAvailableError } from "./lookupMiss";
import { postureAllowsRedistribution } from "./data-licenses";

const ATTOM_BASE = "https://api.gateway.attomdata.com";

const CATEGORY_COSTS: Partial<Record<DataCategory, number>> = {
  property_details: 5,
  valuation: 10,
  comps: 20,
  owner_info: 8,
  structure: 5,
};

const SUPPORTED_CATEGORIES: DataCategory[] = [
  "property_details",
  "valuation",
  "comps",
  "owner_info",
  "structure",
];

function getApiKey(): string | null {
  return process.env.ATTOM_API_KEY ?? null;
}

function makeCacheKey(category: DataCategory, input: LookupInput): string {
  const hash = crypto.createHash("sha256");
  hash.update(`attom:${category}:${JSON.stringify(input)}`);
  return hash.digest("hex");
}

async function getCached(cacheKey: string): Promise<unknown | null> {
  try {
    const rows = await db.execute(
      sql`SELECT response_data FROM provider_cache
          WHERE cache_key = ${cacheKey}
          AND expires_at > NOW()
          LIMIT 1`
    );
    if (rows.rows && rows.rows.length > 0) {
      return (rows.rows[0] as any).response_data;
    }
  } catch {
    // Cache miss — proceed with API call
  }
  return null;
}

async function setCache(
  cacheKey: string,
  provider: string,
  category: DataCategory,
  data: unknown,
  costCents: number,
  ttlDays: number = 30
): Promise<void> {
  try {
    await db.execute(
      sql`INSERT INTO provider_cache (provider, category, cache_key, response_data, cost_cents, expires_at)
          VALUES (${provider}, ${category}, ${cacheKey}, ${JSON.stringify(data)}::jsonb, ${costCents},
                  NOW() + ${`${ttlDays} days`}::interval)
          ON CONFLICT (cache_key) DO UPDATE SET
            response_data = EXCLUDED.response_data,
            cost_cents = EXCLUDED.cost_cents,
            expires_at = EXCLUDED.expires_at`
    );
  } catch (error) {
    logger.warn("Failed to cache provider response", {
      source: "AttomProvider",
      metadata: { error: error instanceof Error ? error.message : String(error) },
    });
  }
}

async function attomFetch(path: string, apiKey: string): Promise<unknown> {
  const url = `${ATTOM_BASE}${path}`;
  const response = await fetch(url, {
    headers: { apikey: apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    // ATTOM can say "nothing found" as an error reply carrying this word.
    const body = await response.text().catch(() => "");
    if (body.includes("SuccessWithoutResult")) throw new NoRecordError("ATTOM has no record for this search");
    throw new Error(`ATTOM API error: ${response.status} ${response.statusText}`);
  }

  return response.json();
}

/** One recorded land sale, normalized from ATTOM's sales-history payload. */
export interface CountyLandSale {
  apn: string;
  saleDate: string;
  salePrice: number;
  acreage: number;
  pricePerAcre: number;
  zoning?: string;
  address: string;
}

/**
 * Normalize ATTOM's county sales-history payload: lot size (sq ft) to acres,
 * kept inside the requested acreage band, zero-price or zero-acre rows dropped.
 * Pure; the county comps lookup and its tests share it.
 */
/** The fields of an ATTOM sales-history row this parser reads. */
interface AttomSaleRow {
  identifier?: { apn?: string };
  lot?: { lotsize2?: string | number; zoningtype?: string };
  sale?: { amount?: { saleamt?: string | number; salerecdate?: string } };
  address?: { line1?: string; locality?: string; countrySubd?: string };
}

function parseAttomCountyLandSales(data: unknown, acreageMin: number, acreageMax: number): CountyLandSale[] {
  const rows = (data as { property?: AttomSaleRow[] } | null)?.property ?? [];
  const out: CountyLandSale[] = [];
  for (const p of rows) {
    const acres = parseFloat(String(p?.lot?.lotsize2 ?? "0")) / 43560;
    const price = parseFloat(String(p?.sale?.amount?.saleamt ?? "0"));
    if (!(acres > 0) || !(price > 0) || acres < acreageMin || acres > acreageMax) continue;
    out.push({
      apn: p?.identifier?.apn || "",
      saleDate: p?.sale?.amount?.salerecdate || "",
      salePrice: price,
      acreage: acres,
      pricePerAcre: price / acres,
      zoning: p?.lot?.zoningtype || undefined,
      address: [p?.address?.line1, p?.address?.locality, p?.address?.countrySubd].filter(Boolean).join(", "),
    });
  }
  return out;
}

function countySalesPath(input: Extract<LookupInput, { type: "county" }>, now: Date): string {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCMonth(cutoff.getUTCMonth() - input.monthsBack);
  const q = new URLSearchParams({
    countyname: input.county,
    state: input.state,
    proptype: "LAND",
    minsaleamt: "500",
    maxsaleamt: "5000000",
    minsaledate: cutoff.toISOString().split("T")[0],
    pagesize: "100",
  });
  return `/propertyapi/v1.0.0/saleshistory/detail?${q.toString()}`;
}

function buildAddressParam(input: LookupInput): string {
  if (input.type === "address") {
    return `address1=${encodeURIComponent(input.street)}&address2=${encodeURIComponent(`${input.city}, ${input.state} ${input.zip}`)}`;
  }
  return "";
}

function buildGeoParam(input: LookupInput): string {
  if (input.type === "coordinates") {
    return `latitude=${input.latitude}&longitude=${input.longitude}`;
  }
  return "";
}

export const attomProvider: DataProvider = {
  name: "attom",
  displayName: "ATTOM Data",
  categories: SUPPORTED_CATEGORIES,
  supportedInputTypes: ["coordinates", "address", "county"],
  tierRequired: "pro",
  // Proprietary feed — contract governs. Live-passthrough only by default
  // (Beatrice item 7); upgrade redistributable + set a cache TTL ≤ contract
  // max only after a signed contract populates the register.
  license: "proprietary",
  attributionText: "Property data: ATTOM Data",
  redistributable: "no",
  minMonthlyCommitCents: 0,

  costPerLookupCents(category: DataCategory): number {
    return CATEGORY_COSTS[category] ?? 10;
  },

  async isConfigured(_organizationId?: number): Promise<boolean> {
    return getApiKey() !== null;
  },

  async lookup(category: DataCategory, input: LookupInput, ctx?: ProviderLookupContext): Promise<LookupResult> {
    const start = clock.nowMs();
    // R1d BYO-data-keys: prefer the customer's own ATTOM key when connected.
    const apiKey = ctx?.apiKeyOverride ?? getApiKey();

    if (!apiKey) {
      throw new NotAvailableError("ATTOM API key not configured");
    }

    if (input.type === "county") {
      // County land sales: comps only. Live passthrough unless the licence
      // register permits caching (ATTOM ships redistributable="no").
      if (category !== "comps") throw new Error(`ATTOM county input supports comps only, not ${category}`);
      const raw = await attomFetch(countySalesPath(input, clock.now()), apiKey);
      return {
        provider: "attom",
        category,
        confidence: 80,
        costCents: this.costPerLookupCents(category),
        fetchedAt: clock.now(),
        cached: false,
        latencyMs: clock.nowMs() - start,
        data: parseAttomCountyLandSales(raw, input.acreageMin, input.acreageMax),
        source: "ATTOM Data",
        sourceAsOf: null,
        classification: "authoritative",
      };
    }
    if (input.type !== "coordinates" && input.type !== "address") {
      throw new Error(`ATTOM does not support input type: ${input.type}`);
    }

    // Check cache first — only if the contract permits cache-and-reserve.
    // ATTOM ships redistributable="no" by default (Beatrice item 7), so this
    // legacy provider-internal cache stays disabled until a signed contract
    // upgrades the register and sets a TTL ≤ contract max.
    const mayCache = postureAllowsRedistribution(this.redistributable);
    const cacheKey = makeCacheKey(category, input);
    if (mayCache) {
      const cached = await getCached(cacheKey);
      if (cached) {
        return {
          provider: "attom",
          category,
          confidence: 90,
          costCents: 0, // Cached = no cost
          fetchedAt: clock.now(),
          cached: true,
          latencyMs: clock.nowMs() - start,
          data: cached,
          source: "ATTOM Data",
          sourceAsOf: null,
          classification: "authoritative",
        };
      }
    }

    const locationParam =
      input.type === "address" ? buildAddressParam(input) : buildGeoParam(input);

    let data: unknown;
    let confidence = 85;
    const costCents = this.costPerLookupCents(category);

    switch (category) {
      case "property_details": {
        data = await attomFetch(
          `/propertyapi/v1.0.0/property/detail?${locationParam}`,
          apiKey
        );
        confidence = 90;
        break;
      }

      case "valuation": {
        data = await attomFetch(
          `/propertyapi/v1.0.0/attomavm/detail?${locationParam}`,
          apiKey
        );
        confidence = 85;
        break;
      }

      case "comps": {
        if (input.type === "coordinates") {
          data = await attomFetch(
            `/propertyapi/v1.0.0/sale/comparables?${locationParam}&radius=5&propertytype=SFR`,
            apiKey
          );
        } else {
          data = await attomFetch(
            `/propertyapi/v1.0.0/sale/comparables?${locationParam}`,
            apiKey
          );
        }
        confidence = 80;
        break;
      }

      case "owner_info": {
        data = await attomFetch(
          `/propertyapi/v1.0.0/property/detail?${locationParam}`,
          apiKey
        );
        // Extract owner-relevant fields
        const prop = (data as any)?.property?.[0];
        data = {
          owner: prop?.assessment?.owner1?.last,
          ownerFull: `${prop?.assessment?.owner1?.first ?? ""} ${prop?.assessment?.owner1?.last ?? ""}`.trim(),
          mailingAddress: prop?.address?.oneLine,
        };
        confidence = 85;
        break;
      }

      case "structure": {
        const raw = await attomFetch(
          `/propertyapi/v1.0.0/property/detail?${locationParam}`,
          apiKey
        );
        const prop = (raw as any)?.property?.[0]?.building;
        data = {
          bedrooms: prop?.rooms?.beds,
          bathrooms: prop?.rooms?.bathsFull,
          sqft: prop?.size?.livingSize,
          yearBuilt: prop?.summary?.yearBuilt,
          stories: prop?.summary?.levels,
          structureType: prop?.summary?.propType,
        };
        confidence = 90;
        break;
      }

      default:
        throw new Error(`ATTOM does not support category: ${category}`);
    }

    // Cache the result — only if the contract permits redistribution.
    if (mayCache) {
      await setCache(cacheKey, "attom", category, data, costCents);
    }

    return {
      provider: "attom",
      category,
      confidence,
      costCents,
      fetchedAt: clock.now(),
      cached: false,
      latencyMs: clock.nowMs() - start,
      data,
      source: "ATTOM Data",
      sourceAsOf: null,
      // AVM valuation is a model estimate; the rest are property-of-record facts.
      classification: category === "valuation" ? "estimate" : "authoritative",
    };
  },

  async healthCheck(): Promise<ProviderHealthStatus> {
    const start = clock.nowMs();
    const apiKey = getApiKey();

    if (!apiKey) {
      return {
        healthy: false,
        latencyMs: 0,
        message: "No API key configured",
        checkedAt: clock.now(),
      };
    }

    try {
      // Lightweight call to verify credentials
      const response = await fetch(
        `${ATTOM_BASE}/propertyapi/v1.0.0/property/detail?address1=123+Main+St&address2=San+Francisco,+CA+94105`,
        {
          headers: { apikey: apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(5000),
        }
      );
      return {
        healthy: response.status !== 401 && response.status !== 403,
        latencyMs: clock.nowMs() - start,
        message: `ATTOM API responded with status ${response.status}`,
        checkedAt: clock.now(),
      };
    } catch (error) {
      return {
        healthy: false,
        latencyMs: clock.nowMs() - start,
        message: error instanceof Error ? error.message : "Health check failed",
        checkedAt: clock.now(),
      };
    }
  },
};
