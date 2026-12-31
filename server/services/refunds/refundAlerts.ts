/**
 * system_alerts writers for the refund pipeline. Every queued request gets the
 * same notification the old pending path wrote (type "refund_request"), with
 * its brake code in the metadata. No screen lists these alerts and they carry
 * no link, so their words name the page the founder decides on.
 */
import { storage } from "../../storage";
import { logger } from "../../utils/logger";
import type { RefundBrakeCode } from "./guaranteeEligibility";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Where the founder decides a request: the section of founder-decisions.tsx by that name. */
export const ON_DECISIONS = "under \"Refund requests\" on the Decisions page";

/** What to do with a request the executor will not send, also when the founder approves it. */
export const settleByHand = (chargeId: string | null, requestId: number): string =>
  `Approving it cannot send this. If money is still owed, refund it on charge ${chargeId ?? "(not recorded)"} in Stripe, then close request #${requestId} ${ON_DECISIONS}.`;

/** The "a request is waiting for the founder" notification. Never throws. */
export async function raiseRefundQueueAlert(args: {
  organizationId: number;
  organizationName: string;
  requestId: number;
  amountCents: number;
  brake: RefundBrakeCode | null;
  reason: string | null;
  note?: string;
  severity?: "warning" | "critical";
  /** A refund we owe without being asked (see correctionKind.ts). */
  unasked?: boolean;
}): Promise<void> {
  try {
    await storage.createSystemAlert({
      type: "refund_request",
      severity: args.severity ?? "warning",
      title: `${args.unasked ? "Refund owed" : "Refund request"}: ${dollars(args.amountCents)}`,
      message: `Org "${args.organizationName}" ${args.unasked ? "is owed a refund it did not ask for" : "requested a refund"}. Reason: ${args.reason ?? "(none given)"}${args.note ? `\n${args.note}` : ""}`,
      organizationId: args.organizationId,
      relatedEntityType: "refund_request",
      relatedEntityId: args.requestId,
      metadata: { brake: args.brake },
      status: "new",
    });
  } catch (err) {
    logger.error(`[Refund] could not write the queue alert for refund request #${args.requestId}`, err instanceof Error ? err : undefined);
  }
}

/** A founder-facing alert about a refund pipeline event that is not a queue entry. */
export async function raiseRefundPipelineAlert(args: {
  type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  organizationId?: number | null;
  requestId?: number | null;
}): Promise<void> {
  try {
    await storage.createSystemAlert({
      type: args.type,
      severity: args.severity,
      title: args.title,
      message: args.message,
      organizationId: args.organizationId ?? undefined,
      relatedEntityType: args.requestId ? "refund_request" : undefined,
      relatedEntityId: args.requestId ?? undefined,
      status: "new",
    });
  } catch (err) {
    logger.error(`[Refund] could not write the "${args.type}" alert`, err instanceof Error ? err : undefined);
  }
}
