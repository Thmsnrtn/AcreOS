/**
 * Bulk parcel lookup for an org's properties that have no boundary yet
 * (`POST /api/properties/fetch-all-parcels`).
 *
 * The selection reads the whole property book (DEFECT-0171,
 * `server/storage/parcelBackfillReads.ts`), and the answer says how many still
 * need a location after this run, so "all properties already have parcel
 * boundaries" is said only when it is true of the book.
 *
 * ONE CLICK IS TIME-BOXED (founder ruling 2026-12-17B item 6). A click looks
 * up at most PARCEL_FETCH_MAX_PER_CLICK properties and stops starting new
 * lookups after PARCEL_FETCH_TIME_BOX_MS. Before this, one click attempted up
 * to 5,000 provider lookups in sequence. The browser gives up on any request
 * after 30 seconds, so a large book always ended in a timeout toast that said
 * "your existing property records are unchanged", while the server went on
 * writing boundaries behind it. Now the answer arrives inside the box, says
 * exactly what this click changed, and says how many are left.
 *
 * A lookup still running when the box closes is not waited for: its property
 * is reported as not reached in this click, nothing is written for it, and the
 * next click tries it again. That lookup has still been made, so if it was a
 * paid one it was still spent.
 *
 * Successive clicks continue a pass through the book (`afterId`, the last
 * property a click finished) rather than restarting from the top, so parcels
 * no provider can find do not soak up every click. When a pass reaches the end
 * of the book, the next click starts a new pass from the top.
 *
 * The lookup is injected so the selection and the answer can be proved on a
 * real database without calling a parcel provider; the route passes
 * `lookupParcelByAPN`, whose Regrid key comes from `resolveRegridKey` in
 * `parcel.ts`: the org's own BYOK key when it has one, otherwise the
 * platform key (that fallback predates this file and is unchanged by it).
 */
import { storage } from "../storage";
import { propertiesMissingBoundary } from "../storage/parcelBackfillReads";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { plainRefusal } from "@shared/refusal/plainRefusal";
import type { lookupParcelByAPN } from "./parcel";

type ParcelLookup = typeof lookupParcelByAPN;


/** Hard ceiling on properties looked up by one click. */
export const PARCEL_FETCH_MAX_PER_CLICK = 25;
/** No new lookup starts, and none is waited for, after this long. */
export const PARCEL_FETCH_TIME_BOX_MS = 20_000;

export interface ParcelBackfillResult {
  message: string;
  updated: number;
  failed: number;
  /** Properties that still need a location and were not reached in this click. */
  remaining: number;
  /** True when the click stopped because its time box closed. */
  timedOut: boolean;
  /**
   * The last property this click finished, to pass back as `afterId` so the
   * next click continues the pass. Null when the pass reached the end of the
   * book: the next click starts again from the top.
   */
  continueAfterId: number | null;
  results: Array<{ propertyId: number; apn: string; success: boolean; source?: string; error?: string }>;
}

export interface ParcelBackfillOptions {
  afterId?: number | null;
  maxRecords?: number;
  timeBoxMs?: number;
}

const TIMED_OUT = Symbol("timed-out");

function withinBox<T>(work: Promise<T>, msLeft: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const box = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), msLeft);
  });
  return Promise.race([work, box]).finally(() => clearTimeout(timer));
}

export async function backfillParcelBoundaries(
  orgId: number,
  lookup: ParcelLookup,
  options: ParcelBackfillOptions = {},
): Promise<ParcelBackfillResult> {
  const maxRecords = Math.min(options.maxRecords ?? PARCEL_FETCH_MAX_PER_CLICK, PARCEL_FETCH_MAX_PER_CLICK);
  const timeBoxMs = Math.min(options.timeBoxMs ?? PARCEL_FETCH_TIME_BOX_MS, PARCEL_FETCH_TIME_BOX_MS);
  const deadline = clock.nowMs() + timeBoxMs;

  let passAfter = options.afterId ?? null;
  let sel = await propertiesMissingBoundary(orgId, maxRecords, passAfter);
  if (sel.total === 0) {
    return {
      message: "All properties already have parcel boundaries",
      updated: 0,
      failed: 0,
      remaining: 0,
      timedOut: false,
      continueAfterId: null,
      results: [],
    };
  }
  // The pass this cursor belonged to has nothing after it: start a new pass.
  if (sel.rows.length === 0 && passAfter != null) {
    passAfter = null;
    sel = await propertiesMissingBoundary(orgId, maxRecords, null);
  }
  const { rows, remainingInPass } = sel;

  logger.info(`[BulkParcel] Fetching parcels for up to ${rows.length} of ${remainingInPass} in this pass (${sel.total} in the book)`);

  const results: ParcelBackfillResult["results"] = [];
  let timedOut = false;
  let lastFinishedId: number | null = null;
  for (const property of rows) {
    const apn = property.apn!;
    const path = `/us/${property.state!.toLowerCase()}/${property.county!.toLowerCase().replace(/\s+/g, "-")}`;
    // Never START a lookup once the box has closed: it could be a paid one.
    const msLeft = deadline - clock.nowMs();
    if (msLeft <= 0) {
      timedOut = true;
      break;
    }
    let outcome: Awaited<ReturnType<ParcelLookup>> | typeof TIMED_OUT;
    try {
      outcome = await withinBox(lookup(apn, path, orgId), msLeft);
    } catch (err) {
      // The raw failure goes to the log; the answer says it in words.
      logger.warn(`[BulkParcel] Lookup failed for property ${property.id}`, { error: err instanceof Error ? err.message : String(err) });
      results.push({ propertyId: property.id, apn, success: false, error: plainRefusal({
        what: "The parcel lookup for this property failed",
        why: "The parcel provider did not give a usable answer",
        unlock: "Run the parcel fetch again to retry it; if it keeps failing, check the property's parcel number, state and county",
      }) });
      lastFinishedId = property.id;
      continue;
    }
    if (outcome === TIMED_OUT) {
      timedOut = true;
      break;
    }
    try {
      if (outcome.found && outcome.parcel) {
        await storage.updateProperty(property.id, {
          parcelBoundary: outcome.parcel.boundary,
          parcelCentroid: outcome.parcel.centroid,
          parcelData: outcome.parcel.data,
          latitude: String(outcome.parcel.centroid.lat),
          longitude: String(outcome.parcel.centroid.lng),
        }, orgId);
        results.push({ propertyId: property.id, apn, success: true, source: outcome.source });
        logger.info(`[BulkParcel] Found parcel for ${apn} from ${outcome.source}`);
      } else {
        if (outcome.error) logger.info(`[BulkParcel] No parcel for property ${property.id}`, { reason: outcome.error });
        results.push({ propertyId: property.id, apn, success: false, error: plainRefusal({
          what: "No parcel was found for this property",
          why: "No parcel provider matched its parcel number in that county",
          unlock: "Check the parcel number, state and county on the property, then run the parcel fetch again",
        }) });
      }
    } catch (err) {
      logger.warn(`[BulkParcel] Saving the parcel failed for property ${property.id}`, { error: err instanceof Error ? err.message : String(err) });
      results.push({ propertyId: property.id, apn, success: false, error: plainRefusal({
        what: "A parcel was found for this property but could not be saved",
        why: "Writing the boundary to the property failed",
        unlock: "Run the parcel fetch again to retry it",
      }) });
    }
    lastFinishedId = property.id;
  }

  const updated = results.filter((r) => r.success).length;
  const failed = results.length - updated;
  const remaining = remainingInPass - results.length;
  const continueAfterId = remaining > 0 ? lastFinishedId ?? passAfter : null;
  const message =
    `Updated ${updated} ${updated === 1 ? "property" : "properties"} with parcel data` +
    (failed > 0 ? `, ${failed} not found or failed` : "") +
    (timedOut ? `. Stopped at the ${Math.round(timeBoxMs / 1000)}-second limit for one run` : "") +
    (remaining > 0 ? `. ${remaining} more still need a location; run it again to continue` : "");
  return { message, updated, failed, remaining, timedOut, continueAfterId, results };
}
