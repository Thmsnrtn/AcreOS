/**
 * The credits-settlement hook of a processed guarantee refund (design §3.4).
 *
 * S2 IMPLEMENTATION — MOVES NO MONEY. §5A promises that an unused
 * purchased-credit balance is refundable as part of the guarantee request. The
 * claim-machinery settlement (advisory lock + purchase_refund claim row +
 * atomic clawback, oldest purchase first) is its own slice (S3). Until it
 * lands, the design's pre-decided fallback applies: the org's remaining
 * credit position goes to the founder queue as a visible one-tap item — never
 * silent, never automatic on an unverified model.
 *
 * The apply_refund hand's own $50 ceiling is untouched; nothing here calls it.
 *
 * The included monthly AI allowance is metered usage, not a balance (design
 * §2a) — this hook never reads or writes it.
 */
import { storage } from "../../storage";
import { logger } from "../../utils/logger";
import { raiseRefundPipelineAlert } from "./refundAlerts";
import { CREDIT_PRICE_CENTS } from "@shared/billing/credit-packs";

export interface CreditsSettlementContext {
  organizationId: number;
  organizationName: string;
  refundRequestId: number;
}

// The balance is a count of CREDITS (1.5¢ each at the pack price), not cents.
// Risk-money audit M14 (#1099): the founder item printed it as dollars, so a
// $10 pack (666 credits) read as "$6.66".
export type CreditsSettlementOutcome =
  | { state: "none"; balanceCredits: 0 }
  | { state: "queued_for_founder"; balanceCredits: number }
  | { state: "check_failed"; balanceCredits: null };

export type CreditsSettlementHook = (ctx: CreditsSettlementContext) => Promise<CreditsSettlementOutcome>;

/** Never throws: the subscription refund has already gone out. */
export const queueCreditsSettlementForFounder: CreditsSettlementHook = async (ctx) => {
  try {
    const org = await storage.getOrganization(ctx.organizationId);
    const balanceCredits = Math.max(0, Math.round(Number(org?.creditBalance ?? 0)));
    if (!Number.isFinite(balanceCredits) || balanceCredits <= 0) return { state: "none", balanceCredits: 0 };
    const credits = `${balanceCredits.toLocaleString("en-US")} credit${balanceCredits === 1 ? "" : "s"}`;
    // An upper bound, not the refund: only purchased, unspent credits are
    // refundable, and granted credits cost the customer nothing.
    const atPackPrice = `$${((balanceCredits * CREDIT_PRICE_CENTS) / 100).toFixed(2)}`;
    await raiseRefundPipelineAlert({
      type: "refund_credits_settlement",
      severity: "warning",
      title: `Credits to settle: ${credits} (refund request #${ctx.refundRequestId})`,
      message:
        `Org "${ctx.organizationName}" had a guarantee refund processed and still holds ${credits} ` +
        `(${atPackPrice} at the ${CREDIT_PRICE_CENTS}¢ pack price if every one was bought; granted credits were not). ` +
        `§5A makes unused PURCHASED credits refundable with the guarantee; spent credits are not. ` +
        `The balance is one fungible number, so which part is purchased-and-unused is a founder call — ` +
        `settle it by hand (nothing was refunded or clawed back automatically).`,
      organizationId: ctx.organizationId,
      requestId: ctx.refundRequestId,
    });
    return { state: "queued_for_founder", balanceCredits };
  } catch (err) {
    logger.error(`[Refund] credits position for refund request #${ctx.refundRequestId} could not be read — founder must check the org's credit balance`, err instanceof Error ? err : undefined);
    return { state: "check_failed", balanceCredits: null };
  }
};
