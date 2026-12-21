// ============================================================================
// server/services/owedRefundRetry.ts
// ----------------------------------------------------------------------------
// A credit refund the customer is owed is retried until it is written.
//
// `refundPoolDebit` tries a refund twice and, if both fail, raises it through
// the alert spine (source REFUND_FAILED_SOURCE). That leaves a durable
// domain-audit finding carrying the refund's identity — and nothing else.
// Nobody re-ran it, and the daily stale sweep ages an `open` finding that has
// not been seen for seven days to `stale`, which drops it out of every
// "needs attention" view. A refund lost to a transient database error could
// therefore leave the customer charged and, a week later, be forgotten.
//
// This pass reads every owed-refund finding that is not resolved and re-runs
// the refund with the SAME keys. A refund is idempotent (its own refundKey,
// on-conflict-do-nothing, capped by an advisory-locked sum of earlier parts),
// so a re-run writes it at most once:
//   - "refunded"          → the money is back; the finding is resolved.
//   - "failed"            → refundPoolDebit re-raised it, which re-opens the
//                           finding and bumps last_seen_at, so the stale sweep
//                           never ages out money that is still owed.
//   - "nothing_to_refund" → the ledger says nothing more is owed (the original
//                           debit is already covered, or it no longer exists).
//                           That is not ours to decide alone: the finding is
//                           acknowledged, which keeps it in the founder's
//                           active list and out of the stale sweep.
// A finding whose metadata cannot be read as a refund is counted and left
// exactly as it is; guessing an amount or an org is never acceptable.
//
// Runs inside the daily domain-audit job, BEFORE the stale sweep.
// ============================================================================

import { and, asc, eq, inArray } from "drizzle-orm";

import { db } from "../db";
import { domainAuditFindings } from "@shared/schema";
import { logger } from "../utils/logger";
import { REFUND_FAILED_SOURCE, refundPoolDebit } from "./creditPool";
import { acknowledgeFinding, resolveFinding } from "./audit/domainAudit";

/** Every status in which the refund may still be owed. */
const OWED_STATUSES = ["open", "acknowledged", "stale"];

/** Upper bound per run, so one bad day cannot turn the daily job into a flood. */
const MAX_PER_RUN = 200;

export interface OwedRefundRetryResult {
  examined: number;
  refunded: number;
  nothingOwed: number;
  stillFailing: number;
  unreadable: number;
}

interface OwedRefund {
  organizationId: number;
  originalEventId: string;
  refundKey: string;
  amountCents: number;
  reason: string;
}

/** The refund a finding's metadata describes, or null when it is not one. */
function readOwedRefund(metadata: unknown): OwedRefund | null {
  if (!metadata || typeof metadata !== "object") return null;
  const m = metadata as Record<string, unknown>;
  const { organizationId, originalEventId, refundKey, amountCents, reason } = m;
  if (typeof organizationId !== "number" || !Number.isInteger(organizationId) || organizationId <= 0) return null;
  if (typeof originalEventId !== "string" || originalEventId.length === 0) return null;
  if (typeof refundKey !== "string" || refundKey.length === 0) return null;
  if (typeof amountCents !== "number" || !Number.isFinite(amountCents) || amountCents <= 0) return null;
  return {
    organizationId,
    originalEventId,
    refundKey,
    amountCents,
    reason: typeof reason === "string" && reason.length > 0 ? reason : "owed refund retried",
  };
}

export async function retryOwedRefunds(): Promise<OwedRefundRetryResult> {
  const result: OwedRefundRetryResult = {
    examined: 0,
    refunded: 0,
    nothingOwed: 0,
    stillFailing: 0,
    unreadable: 0,
  };

  const owed = await db
    .select({
      id: domainAuditFindings.id,
      status: domainAuditFindings.status,
      metadata: domainAuditFindings.metadata,
    })
    .from(domainAuditFindings)
    .where(
      and(
        eq(domainAuditFindings.detector, REFUND_FAILED_SOURCE),
        inArray(domainAuditFindings.status, OWED_STATUSES),
      ),
    )
    .orderBy(asc(domainAuditFindings.firstSeenAt))
    .limit(MAX_PER_RUN);

  for (const finding of owed) {
    result.examined += 1;
    const refund = readOwedRefund(finding.metadata);
    if (!refund) {
      result.unreadable += 1;
      logger.warn("[owed-refund] finding does not describe a refund; left as it is", {
        metadata: { findingId: finding.id },
      });
      continue;
    }

    // refundPoolDebit never throws: it returns an outcome, and on "failed" it
    // has already re-raised the finding.
    const outcome = await refundPoolDebit(refund);
    if (outcome === "refunded") {
      await resolveFinding(finding.id);
      result.refunded += 1;
    } else if (outcome === "nothing_to_refund") {
      if (finding.status !== "acknowledged") await acknowledgeFinding(finding.id);
      result.nothingOwed += 1;
      logger.warn("[owed-refund] ledger shows nothing more owed; left for a person to confirm", {
        metadata: { findingId: finding.id, organizationId: refund.organizationId, refundKey: refund.refundKey },
      });
    } else {
      result.stillFailing += 1;
    }
  }

  if (result.examined > 0) {
    logger.info("[owed-refund] retry pass complete", { metadata: { ...result } });
  }
  return result;
}
