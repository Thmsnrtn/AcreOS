/**
 * A borrower's card payment whose dispute the lender lost. Stripe has taken
 * the money back, and nothing leaves the book until the lender says so.
 *
 * Pure and browser-safe. The row that takes it off is a card refund row whose
 * refund id is the dispute's (`refundReversalTransactionId`), so a payment's
 * lost dispute can be booked once.
 */
export const DISPUTE_LOST_REASON = "dispute_lost";

type DisputedPayment = { status: string; transactionId?: string | null; disputeId?: string | null; disputeStatus?: string | null };

export function disputeWasLost(payment: DisputedPayment): boolean {
  return payment.status === "completed" && !!payment.transactionId && !!payment.disputeId && payment.disputeStatus === "lost";
}

/** Is the row that takes this payment's lost dispute off the book among these? */
export function lostDisputeIsBooked(payment: DisputedPayment, ledger: ReadonlyArray<Pick<DisputedPayment, "transactionId">>): boolean {
  return ledger.some((row) => row.transactionId?.startsWith(`${payment.transactionId}::`) && row.transactionId.endsWith(`::${payment.disputeId}`));
}
