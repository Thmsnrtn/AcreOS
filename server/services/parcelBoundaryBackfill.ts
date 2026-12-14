/**
 * Bulk parcel lookup for an org's properties that have no boundary yet
 * (`POST /api/properties/fetch-all-parcels`).
 *
 * The selection reads the whole property book (DEFECT-0171,
 * `server/storage/parcelBackfillReads.ts`). One request still attempts at
 * most LIST_READ_CAP properties, the same bound the capped list imposed, and
 * the answer says how many still need a location after it, so "all properties
 * already have parcel boundaries" is said only when it is true of the book.
 *
 * The lookup is injected so the selection and the answer can be proved on a
 * real database without calling a parcel provider; the route passes
 * `lookupParcelByAPN`, whose Regrid key comes from `resolveRegridKey` in
 * `parcel.ts`: the org's own BYOK key when it has one, otherwise the
 * platform key (that fallback predates this file and is unchanged by it).
 */
import { storage } from "../storage";
import { LIST_READ_CAP } from "../storage/listCap";
import { propertiesMissingBoundary } from "../storage/parcelBackfillReads";
import { logger } from "../utils/logger";
import type { lookupParcelByAPN } from "./parcel";

type ParcelLookup = typeof lookupParcelByAPN;

export interface ParcelBackfillResult {
  message: string;
  updated: number;
  failed: number;
  /** Properties that still need a location and were not attempted in this run. */
  remaining: number;
  results: Array<{ propertyId: number; apn: string; success: boolean; source?: string; error?: string }>;
}

export async function backfillParcelBoundaries(
  orgId: number,
  lookup: ParcelLookup,
): Promise<ParcelBackfillResult> {
  const { rows, total } = await propertiesMissingBoundary(orgId, LIST_READ_CAP);

  if (total === 0) {
    return { message: "All properties already have parcel boundaries", updated: 0, failed: 0, remaining: 0, results: [] };
  }

  logger.info(`[BulkParcel] Fetching parcels for ${rows.length} of ${total} properties`);

  const results: ParcelBackfillResult["results"] = [];
  for (const property of rows) {
    const apn = property.apn!;
    try {
      const path = `/us/${property.state!.toLowerCase()}/${property.county!.toLowerCase().replace(/\s+/g, "-")}`;
      const result = await lookup(apn, path, orgId);
      if (result.found && result.parcel) {
        await storage.updateProperty(property.id, {
          parcelBoundary: result.parcel.boundary,
          parcelCentroid: result.parcel.centroid,
          parcelData: result.parcel.data,
          latitude: String(result.parcel.centroid.lat),
          longitude: String(result.parcel.centroid.lng),
        }, orgId);
        results.push({ propertyId: property.id, apn, success: true, source: result.source });
        logger.info(`[BulkParcel] Found parcel for ${apn} from ${result.source}`);
      } else {
        results.push({ propertyId: property.id, apn, success: false, error: result.error || "not found" });
      }
    } catch (err) {
      results.push({ propertyId: property.id, apn, success: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const updated = results.filter((r) => r.success).length;
  const failed = results.length - updated;
  const remaining = total - rows.length;
  const message =
    `Updated ${updated} properties with parcel data` +
    (failed > 0 ? `, ${failed} failed` : "") +
    (remaining > 0 ? `. ${remaining} more still need a location; run it again to continue` : "");
  return { message, updated, failed, remaining, results };
}
