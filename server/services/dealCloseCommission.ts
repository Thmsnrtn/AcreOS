import { logger } from "../utils/logger";

/** The parts of a deal the commission is worked out from. */
interface ClosedDeal {
  id: number;
  status?: string | null;
  assignedTo?: number | null;
  dealBook?: string | null;
  acceptedAmount?: unknown;
}

/**
 * AI-DEF-1 — the ONE deal-close commission seam, shared by every close path.
 *
 * It lived in routes-deals.ts and served the three single-deal closes (PUT,
 * PATCH /stage, POST /advance-stage), so a deal closed from the list, by Pax,
 * by a workflow or by the title company credited nobody. It now runs in the
 * deal repository, where every close is written: `updateDeal` and
 * `bulkUpdateDeals` (2026-12-28).
 *
 * Every gate of the original PUT seam is preserved:
 *   - only on a genuine transition INTO "closed" (previous status not
 *     already "closed") — together with recordDealCommission's
 *     replace-any-existing-record-for-the-deal behaviour, a deal can never
 *     be double-recorded even if two close paths fire;
 *   - the deal has an assigned agent (`assignedTo != null`);
 *   - the deal is not the agent's own book (`dealBook !== "own_investment"`
 *     — an own-book close is the agent's own P&L, never a brokerage
 *     commission; NULL book = client, what a deal always was);
 *   - the org has EXPLICITLY saved a commission tier config
 *     (`hasCommissionConfig`) — with no config we skip silently, because
 *     recording against a default would fabricate a commission the
 *     operator never set up;
 *   - a positive, finite accepted amount to price off.
 *
 * Never throws: a commission failure must NEVER fail a close that already
 * happened. The records are one stored list per org, so a caller closing
 * several deals awaits each in turn.
 */
export async function recordCommissionOnClose(
  organizationId: number,
  previousStatus: string | null | undefined,
  deal: ClosedDeal | null | undefined,
): Promise<void> {
  if (!deal) return;
  if (deal.status !== "closed" || previousStatus === "closed") return;
  if (deal.assignedTo == null) return;
  // STAGE 1 (migration 0226) — client vs own book: see above.
  if (deal.dealBook === "own_investment") return;
  const saleAmount = deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : 0;
  if (!Number.isFinite(saleAmount) || saleAmount <= 0) return;
  try {
    const { hasCommissionConfig, recordDealCommission } = await import("./commissionService");
    if (!(await hasCommissionConfig(organizationId))) return; // no config → skip, never fabricate
    await recordDealCommission(organizationId, deal.assignedTo, deal.id, Math.round(saleAmount * 100));
  } catch (err) {
    logger.warn("[deal-close] commission auto-record failed", {
      dealId: deal.id,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * A bulk close that was undone is not a sale: take back the commission it
 * recorded. One that has had a payment stays, so no payment is forgotten.
 */
export async function withdrawCommissionOnUndo(organizationId: number, dealId: number): Promise<void> {
  try {
    const { removeUnpaidCommissionForDeal } = await import("./commissionService");
    await removeUnpaidCommissionForDeal(organizationId, dealId);
  } catch (err) {
    logger.warn("[deal-close] commission was not withdrawn after an undo", {
      dealId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
