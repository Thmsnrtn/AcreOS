/**
 * The lead-score calibration Pax reads into its system prompt (RW-P2 M-1,
 * 2026-12-21).
 *
 * `outcomeAnalyzer.runScoringCalibration` stores one row per org in
 * `agent_memory` under `agentType = "pax"`, `key = LEAD_SCORE_CALIBRATION_KEY`:
 * the score buckets with their actual and expected conversion rates.
 *
 * The chat used to find it by reading the org's newest THREE `agent_memory`
 * rows, of any agent and any type, and taking the first one typed
 * `calibration`. Two things pushed the calibration out of that window:
 *   - the response-quality scorer inserts a row after every Pax answer that
 *     scores >= 9 or < 7, so three such answers since the nightly run were
 *     enough;
 *   - `price_accuracy_by_county` is also typed `calibration` but has no
 *     `buckets`, and the nightly jobs run concurrently, so when it was written
 *     last it won the `find` and the block came back empty.
 * Pax then answered without the calibration it had learned.
 *
 * The row is now read by its key, so nothing else written to the table can
 * displace it.
 */
import { and, desc, eq } from "drizzle-orm";
import { agentMemory } from "@shared/schema";
import { db } from "../../db";
import { logger } from "../../utils/logger";

/** The `agent_memory.key` the scoring calibration is stored under. Writer and reader share it. */
export const LEAD_SCORE_CALIBRATION_KEY = "lead_score_calibration";

/** Buckets with fewer closed outcomes than this are left out: too few to calibrate on. */
const MIN_BUCKET_SAMPLE = 5;

interface CalibrationBucket {
  range?: unknown;
  actualRate?: unknown;
  expectedRate?: unknown;
  sampleSize?: unknown;
}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/**
 * The calibration block for the org's Pax system prompt, or "" when the org
 * has no calibration with enough data behind it. Never throws: a chat turn is
 * never failed over a missing calibration.
 */
export async function loadLeadScoreCalibrationContext(orgId: number): Promise<string> {
  try {
    const [row] = await db
      .select({ value: agentMemory.value })
      .from(agentMemory)
      .where(
        and(
          eq(agentMemory.organizationId, orgId),
          eq(agentMemory.agentType, "pax"),
          eq(agentMemory.key, LEAD_SCORE_CALIBRATION_KEY),
        ),
      )
      .orderBy(desc(agentMemory.createdAt))
      .limit(1);
    const buckets = (row?.value as { buckets?: unknown } | undefined)?.buckets;
    if (!Array.isArray(buckets)) return "";

    const lines = (buckets as CalibrationBucket[])
      .filter(
        (b) =>
          typeof b.range === "string" &&
          finite(b.actualRate) &&
          finite(b.expectedRate) &&
          finite(b.sampleSize) &&
          b.sampleSize >= MIN_BUCKET_SAMPLE,
      )
      .map(
        (b) =>
          `Score ${b.range}: actual conversion rate ${((b.actualRate as number) * 100).toFixed(1)}% ` +
          `(expected ${((b.expectedRate as number) * 100).toFixed(1)}%, n=${b.sampleSize})`,
      );
    if (lines.length === 0) return "";
    return `\n\n--- LEAD SCORE CALIBRATION (from closed deals) ---\n${lines.join("\n")}\nUse this to calibrate which leads to prioritize.\n--- END CALIBRATION ---`;
  } catch (err) {
    logger.warn("[paxCalibration] calibration read failed; answering without it", {
      metadata: { orgId, error: err instanceof Error ? err.message : String(err) },
    });
    return "";
  }
}
