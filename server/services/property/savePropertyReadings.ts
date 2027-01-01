/**
 * The one place a lookup run is written onto a property.
 *
 * It locks the row and checks the pin first: a run takes seconds, and a pin
 * moved in that time makes its readings about somewhere else. A failed write is
 * the caller's to report. It used to be logged and answered as a success.
 */

import { and, eq } from "drizzle-orm";
import { properties } from "@shared/schema";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import type { EnrichmentResult } from "../propertyEnrichment";
import { anySourceAnswered } from "./earlierReadings";

/** False when the property is gone or its pin is no longer where the run looked. */
export async function savePropertyReadings(
  organizationId: number,
  propertyId: number,
  run: EnrichmentResult,
  withEarlier: (saved: unknown) => EnrichmentResult,
): Promise<boolean> {
  const mine = and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId));
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ latitude: properties.latitude, longitude: properties.longitude, saved: properties.enrichmentData })
      .from(properties).where(mine).for("update");
    if (!row || Number(row.latitude) !== run.latitude || Number(row.longitude) !== run.longitude) return false;
    const onFile = withEarlier(row.saved);
    // Nobody answered: what is on file stays as it was, so the next look isn't put off a month.
    if (!anySourceAnswered(run)) return true;
    const now = clock.now();
    await tx.update(properties)
      .set({ enrichmentData: { ...onFile, lastEnrichedAt: now.toISOString() }, enrichmentStatus: "complete", enrichedAt: now })
      .where(mine);
    return true;
  });
}
