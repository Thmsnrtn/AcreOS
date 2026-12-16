/**
 * How a county GIS layer's raw attributes are read as parcel facts.
 *
 * County schemas vary widely (`ACRES`, `SALE_DATE`, `TAX_STATUS`, …). This is
 * the one place their names are read. Explicit per-endpoint `fieldMappings`
 * win; the common assessor names below are the fallback. A field the layer
 * does not expose stays undefined, never defaulted.
 *
 * It has two callers:
 *   - services/parcel.ts (`arcgisFeatureToParcel`) reads a county feature into
 *     a ParcelLookupResult, using its endpoint's fieldMappings;
 *   - services/leadScoring.ts reads the attributes inside the broker's
 *     county_gis envelope, which carries no fieldMappings, so only the
 *     fallback names apply there.
 *
 * Moved verbatim out of parcel.ts (2026-12-16) so the lead score can read
 * the same names without importing the parcel lookup.
 */

/**
 * Defensive ArcGIS attribute pick: first non-empty value among candidate
 * field names (county schemas vary wildly). Case-insensitive on key.
 */
export function pickAttr(attrs: Record<string, unknown>, candidates: string[]): unknown {
  const lowerMap = new Map<string, unknown>();
  for (const key of Object.keys(attrs)) lowerMap.set(key.toLowerCase(), attrs[key]);
  for (const cand of candidates) {
    const v = lowerMap.get(cand.toLowerCase());
    if (v !== null && v !== undefined && v !== "") return v;
  }
  return undefined;
}

/** The facts a county layer may expose, as read (not yet coerced). */
export interface CountyAttributeFacts {
  acres?: number;
  assessedValue?: number | string;
  marketValue?: number | string;
  taxStatus?: string;
  lastSalePrice?: number | string;
  /** ISO string, datelike string, or ArcGIS epoch-ms number. */
  lastSaleDate?: string | number;
}

/**
 * Widened county-GIS facts (Tier 2A): assessed/market value, tax status, and
 * sale history when the layer exposes them. Explicit fieldMappings win;
 * common assessor field names are the fallback. Absent fields stay undefined —
 * never defaulted.
 */
export function gisWidenedFacts(
  attrs: Record<string, unknown>,
  mappings: Record<string, string>,
): Omit<CountyAttributeFacts, "acres"> {
  const assessed = mappings.assessedValue
    ? attrs[mappings.assessedValue]
    : pickAttr(attrs, ["ASSESSED_VALUE", "ASSESSEDVALUE", "ASSDVALUE", "ASSD_TOTAL", "TOTASSDVAL", "TOTAL_ASSESSED", "TOTALVAL", "ASMT_TOTAL"]);
  const market = mappings.marketValue
    ? attrs[mappings.marketValue]
    : pickAttr(attrs, ["MARKET_VALUE", "MARKETVALUE", "MKTVAL", "FULL_CASH_VALUE", "FULLCASHVALUE", "TOTAL_MARKET"]);
  const taxStatus = mappings.taxStatus
    ? attrs[mappings.taxStatus]
    : pickAttr(attrs, ["TAX_STATUS", "TAXSTATUS", "DELINQUENT", "TAX_DELINQUENT"]);
  const salePrice = mappings.lastSalePrice
    ? attrs[mappings.lastSalePrice]
    : pickAttr(attrs, ["SALE_PRICE", "SALEPRICE", "SALEAMT", "LAST_SALE_PRICE", "LASTSALEPRICE"]);
  const saleDate = mappings.lastSaleDate
    ? attrs[mappings.lastSaleDate]
    : pickAttr(attrs, ["SALE_DATE", "SALEDATE", "SALEDT", "LAST_SALE_DATE", "LASTSALEDATE", "DEED_DATE", "DEEDDATE", "TRANSFER_DATE"]);

  return {
    assessedValue: assessed as number | string | undefined,
    marketValue: market as number | string | undefined,
    taxStatus: taxStatus === undefined ? undefined : String(taxStatus),
    lastSalePrice: salePrice as number | string | undefined,
    // Raw value preserved — ArcGIS commonly returns epoch-ms numbers, and
    // coerceSaleDate (observation-log) handles both shapes downstream.
    lastSaleDate: saleDate as string | number | undefined,
  };
}

/**
 * Every fact a county layer's attributes give: size plus the widened facts.
 * `acres` reads the mapped field, else `ACRES` exactly, as parcel lookups
 * always have.
 */
export function countyAttributeFacts(
  attrs: Record<string, unknown>,
  mappings: Record<string, string> = {},
): CountyAttributeFacts {
  return {
    acres: attrs[mappings.acres || "ACRES"] as number | undefined,
    ...gisWidenedFacts(attrs, mappings),
  };
}
