/**
 * Pillar E / E5 — Lifecycle events firehose helpers.
 *
 *   recordLifecycleEvent(input)
 *     Single canonical writer. Fire-and-forget: never throws (writes go
 *     to a logger.warn on failure). Since K8-1a it dual-writes every
 *     event onto the canonical event mesh (see buildLifecycleMeshPayload)
 *     while the firehose table remains the read surface for one release.
 *
 *   getOrgJourney(orgId)
 *     Pull every lifecycle event for an org in chronological order. Used
 *     by /api/founder/lifecycle/journey and future cohort tooling.
 *
 * Convention: eventType is a dotted path so prefix-grouping works
 *   ("trial.*", "onboarding.*", "engagement.*"). Stages are coarse;
 *   eventTypes are fine.
 */

import { db } from "../db";
import {
  lifecycleEvents,
  type InsertLifecycleEvent,
  type LifecycleStage,
} from "@shared/schema";
import { eq } from "drizzle-orm";
import crypto from "crypto";
import { logger } from "../utils/logger";
import { eventMeshService } from "./eventMeshV12";

export interface LifecycleEventInput {
  organizationId?: number | null;
  userId?: string | null;
  eventType: string;
  stage?: LifecycleStage;
  metadata?: Record<string, unknown>;
  sourceTable?: string;
  sourceId?: string;
}

/**
 * K8-1a — the mesh channel lifecycle events dual-write onto. The event
 * mesh is the canonical event store (Q8-V5 slice K8-1); the firehose
 * table keeps being written for one release while readers still read it.
 */
export const LIFECYCLE_MESH_CHANNEL = "lifecycle:events";

/**
 * The mesh payload for a lifecycle event: the firehose row's content,
 * field for field, plus the parity keys. `broadcast: false` is the
 * Option C suppression flag — the ws-bridge skips both of its live
 * broadcasts for such events, preserving exactly the silence these
 * events have today (they are analytics, not live UI signals).
 * `correlationId` is stamped on BOTH stores (here at payload top level;
 * in the firehose row's metadata) so a pair can be matched 1:1.
 */
export function buildLifecycleMeshPayload(
  input: LifecycleEventInput,
  correlationId: string,
): Record<string, unknown> {
  return {
    broadcast: false,
    correlationId,
    eventType: input.eventType,
    stage: input.stage ?? null,
    userId: input.userId ?? null,
    metadata: input.metadata ?? {},
    sourceTable: input.sourceTable ?? null,
    sourceId: input.sourceId ?? null,
  };
}

export async function recordLifecycleEvent(input: LifecycleEventInput): Promise<void> {
  const correlationId = crypto.randomUUID();
  try {
    const row: InsertLifecycleEvent = {
      organizationId: input.organizationId ?? null,
      userId: input.userId ?? null,
      eventType: input.eventType,
      stage: input.stage ?? null,
      metadata: { ...(input.metadata ?? {}), correlationId },
      sourceTable: input.sourceTable ?? null,
      sourceId: input.sourceId ?? null,
    };
    await db.insert(lifecycleEvents).values(row);
  } catch (err) {
    // Lifecycle writes are best-effort; never block the calling path.
    logger.warn("[lifecycle-events] write failed", {
      source: "lifecycle-events",
      metadata: {
        eventType: input.eventType,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }

  // K8-1a dual-write: the same event onto the canonical mesh, with the
  // native orgId and the broadcast-suppression flag. Independent of the
  // firehose write above — each store is best-effort on its own, and a
  // failure here never blocks the calling path either.
  try {
    await eventMeshService.publish(
      LIFECYCLE_MESH_CHANNEL,
      input.eventType,
      buildLifecycleMeshPayload(input, correlationId),
      {
        publisher: "lifecycle-events",
        priority: 5,
        orgId: input.organizationId ?? undefined,
      },
    );
  } catch (err) {
    logger.warn("[lifecycle-events] mesh dual-write failed", {
      source: "lifecycle-events",
      metadata: {
        eventType: input.eventType,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

export async function getOrgJourney(orgId: number, limit = 200) {
  return db
    .select()
    .from(lifecycleEvents)
    .where(eq(lifecycleEvents.organizationId, orgId))
    .orderBy(lifecycleEvents.occurredAt)
    .limit(limit);
}

// countByStageWindow, dailyCount deleted 2026-08-29 — zero callers, adversarially verified (rule-1 register close-out).
