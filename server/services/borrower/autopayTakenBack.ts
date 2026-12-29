/**
 * An autopay debit the bank took back, or the lender refunded, after it had
 * cleared.
 *
 * Stripe reports both on the lender's account by PaymentIntent. The card
 * handlers find their payment through its Checkout session; a debit has none,
 * so both events used to be read as "not a borrower payment" and dropped: the
 * book went on showing money the lender no longer had, and a borrower who had
 * told the bank the debits were not authorized went on being debited.
 *
 * A bank return is final. The payment comes out of the book by the rule that
 * was already written for it (`applyReturn`). A card chargeback is different:
 * it is answered, and what a lost one does to the book stays the lender's call.
 */
import { liveAchAutopayDeps, applyReturn, type AchAutopayDeps } from "../achAutopay";
import { classifyAchReturn, returnRevokesAuthorization, type AchReturnCode } from "../actumProcessing";

/**
 * Stripe names why the bank took the money in the dispute's reason. The first
 * three are the bank's own; every other one is the account holder contesting
 * the debit, which ends the authorization.
 */
const DISPUTE_REASON_TO_R_CODE = new Map([
  ["insufficient_funds", "R01"],
  ["incorrect_account_details", "R03"],
  ["bank_cannot_process", "R16"],
]);

const returnCodeFor = (reason: string | null): AchReturnCode => classifyAchReturn(DISPUTE_REASON_TO_R_CODE.get(reason ?? "") ?? "R10");

export interface AutopayDebitDisputed {
  paymentIntentId: string;
  connectedAccountId: string;
  reason: string | null;
  status: string | null;
  at: Date;
}

export interface DisputedDebit {
  organizationId: number;
  noteId: number;
  /** Null when the money was taken back before the payment was ever posted. */
  paymentId: number | null;
  /** The bank has the money back and the book says so. */
  takenBack: boolean;
}

/** Null when the PaymentIntent is not an autopay debit. */
export async function autopayDebitDisputed(
  input: AutopayDebitDisputed,
  deps: AchAutopayDeps = liveAchAutopayDeps(),
): Promise<DisputedDebit | null> {
  const attempt = await deps.store.findAttemptByPaymentIntent(input.paymentIntentId, input.connectedAccountId);
  if (!attempt) return null;
  const found = { organizationId: attempt.organizationId, noteId: attempt.noteId, paymentId: attempt.paymentId };
  if (attempt.status === "returned") return { ...found, takenBack: true };

  const code = returnCodeFor(input.reason);
  if (input.status === "lost") {
    await applyReturn(deps, attempt, code, input.at, input.paymentIntentId);
    return { ...found, takenBack: true };
  }
  // Not decided yet, but the borrower has said the debits are not authorized.
  if (returnRevokesAuthorization(code)) {
    await deps.store.setMandateStatus(attempt.mandateId, "revoked", "The account holder told their bank this debit was not authorized.", input.at);
    await deps.store.setAutopayEnabled(attempt.noteId, attempt.organizationId, false);
  }
  if (!attempt.paymentId) throw notPostedYet(input.paymentIntentId);
  return { ...found, takenBack: false };
}

/** The payment row behind a refunded autopay debit; null when it is not one. */
export async function autopayPaymentBehind(
  paymentIntentId: string,
  connectedAccountId: string,
  deps: Pick<AchAutopayDeps, "store"> = liveAchAutopayDeps(),
): Promise<{ paymentId: number; organizationId: number } | null> {
  const attempt = await deps.store.findAttemptByPaymentIntent(paymentIntentId, connectedAccountId);
  if (!attempt) return null;
  if (!attempt.paymentId) throw notPostedYet(paymentIntentId);
  return { paymentId: attempt.paymentId, organizationId: attempt.organizationId };
}

/** The hourly run posts a cleared debit. Failing the event makes Stripe send it again, by when it has. */
const notPostedYet = (paymentIntentId: string) =>
  new Error(`Autopay debit ${paymentIntentId} has cleared at the bank but is not on the ledger yet; the event is refused so it is sent again`);
