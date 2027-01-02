/**
 * Land Credit Score Recalculation Job
 *
 * Scores again, once a month, every property that has a score, so a score
 * follows the soil, flood, zoning and price on the property's record. A
 * property nobody has scored is left alone.
 *
 * Runs daily under the scheduler's job lock (landCreditScoreRecalcJob.ts).
 */

import { Job } from "bullmq";
import { db } from "../db";
import {
  properties,
  landCreditScores,
  backgroundJobs,
} from "@shared/schema";
import { and, desc, eq, ne } from "drizzle-orm";
import { subDays } from "date-fns";
import { landCredit, lcsCreditScale } from "../services/landCredit";
import { liveProperty } from "../storage/liveBook";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";


const STALE_DAYS = 30;           // Recalculate scores older than this
const SCORE_DROP_ALERT_THRESHOLD = 10; // Alert when score drops by this many points

interface StaleScore {
  propertyId: number;
  organizationId: number;
  /** On the 300–850 scale. */
  priorScore: number;
}

/** Each live, unsold property whose latest score is over a month old. */
async function findStaleProperties(): Promise<StaleScore[]> {
  const cutoff = subDays(clock.now(), STALE_DAYS);
  const latest = await unscopedForPlatformOps("monthly re-scoring covers every account's properties")
    .selectDistinctOn([landCreditScores.propertyId], {
      propertyId: landCreditScores.propertyId,
      organizationId: properties.organizationId,
      overallScore: landCreditScores.overallScore,
      createdAt: landCreditScores.createdAt,
    })
    .from(landCreditScores)
    .innerJoin(properties, eq(properties.id, landCreditScores.propertyId))
    .where(and(liveProperty(), ne(properties.status, "sold")))
    .orderBy(landCreditScores.propertyId, desc(landCreditScores.createdAt), desc(landCreditScores.id));
  return latest
    .filter((row) => !row.createdAt || row.createdAt < cutoff)
    .map((row) => ({ propertyId: row.propertyId, organizationId: row.organizationId, priorScore: lcsCreditScale(row.overallScore) }));
}

/** Score one property again. `calculateCreditScore` saves the new score itself. */
async function recalculateProperty({ propertyId, organizationId, priorScore }: StaleScore): Promise<{ dropped: boolean }> {
  const { overall } = await landCredit.calculateCreditScore(String(organizationId), String(propertyId));
  const dropped = priorScore - overall > SCORE_DROP_ALERT_THRESHOLD;
  if (dropped) {
    logger.warn(`[LandCreditRecalc] Property ${propertyId} score dropped ${priorScore - overall} points (${priorScore} → ${overall})`);
  }
  return { dropped };
}

// ---------------------------------------------------------------------------
// Main job processor
// ---------------------------------------------------------------------------

async function processLandCreditRecalcJob(job: Job): Promise<void> {
  const startedAt = clock.now();

  const jobRecord = await db
    .insert(backgroundJobs)
    .values({
      type: "land_credit_score_recalculation",
      status: "running",
      scheduledFor: startedAt,
      payload: { bullmqJobId: job.id },
    })
    .returning({ id: backgroundJobs.id });

  const bgJobId = jobRecord[0]?.id;

  let totalChecked = 0;
  let totalRecalculated = 0;
  let totalDropped = 0;
  let totalFailed = 0;

  try {
    const staleItems = await findStaleProperties();
    logger.info(`[LandCreditRecalc] ${staleItems.length} properties with stale scores`);

    for (const item of staleItems) {
      try {
        const result = await recalculateProperty(item);
        totalChecked++;
        totalRecalculated++;
        if (result.dropped) totalDropped++;
      } catch (err: any) {
        totalFailed++;
        logger.error(`[LandCreditRecalc] Property ${item.propertyId} failed`, err);
      }
    }

    const finishedAt = clock.now();
    if (bgJobId) {
      await db
        .update(backgroundJobs)
        .set({
          status: "completed",
          completedAt: finishedAt,
          result: { totalChecked, totalRecalculated, totalDropped, totalFailed },
        })
        .where(eq(backgroundJobs.id, bgJobId));
    }

    logger.info(`[LandCreditRecalc] Done. Checked: ${totalChecked}, Recalculated: ${totalRecalculated}, Dropped >10pts: ${totalDropped}, Failed: ${totalFailed}`);
  } catch (err: any) {
    logger.error("[LandCreditRecalc] Fatal error", err);
    if (bgJobId) {
      await db
        .update(backgroundJobs)
        .set({ status: "failed", completedAt: clock.now(), error: err.message })
        .where(eq(backgroundJobs.id, bgJobId));
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------




/**
 * Worker-substrate entrypoint (no BullMQ / Redis required).
 *
 * The Postgres-job-lock scheduler in server/jobs/runScheduledJobs.ts calls
 * this directly under withJobLock. processLandCreditRecalcJob only reads
 * job.id for the backgroundJobs audit row, so we synthesize a stable id.
 */
export async function runLandCreditScoreRecalculation(): Promise<void> {
  await processLandCreditRecalcJob({ id: `scheduler-${clock.nowMs()}` } as Job);
}
