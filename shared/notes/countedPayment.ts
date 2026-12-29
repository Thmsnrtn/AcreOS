/**
 * Which rows of `payments` are money the lender has.
 *
 * Pure and browser-safe. ONE rule, read by every screen, report and email that
 * adds the table up. In SQL it is `countedPayment()`
 * (server/storage/countedPayments.ts); the readers are listed in
 * tests/unit/paymentReadersCountOneWay.test.ts.
 *
 * `completed` alone is not the rule. When a bank payment is returned, the
 * payment itself becomes `failed` and a negative row marked `completed` is
 * written beside it. A report that reads `completed` rows drops the payment
 * and keeps the negative row, so the same money is taken off twice. The other
 * two ways money goes back need nothing extra: a card refund leaves its payment
 * `completed`, so the two rows net, and a payment taken back by hand marks both
 * rows `reversed`.
 */
import { isExtraPrincipalPayment } from "./handRecordedPayment";

/** `payment_method` of the negative row a returned bank payment leaves. */
export const ACH_RETURN_METHOD = "ach_return";

export interface CountablePayment {
  status: string;
  paymentMethod: string | null;
}

export function paymentCounts(payment: CountablePayment): boolean {
  return payment.status === "completed" && payment.paymentMethod !== ACH_RETURN_METHOD;
}

/**
 * Money received toward an installment. Extra principal pays none of one, and
 * a refund row is not a payment that arrived.
 */
export function isInstallmentReceived(
  payment: CountablePayment & { amount: string; transactionId?: string | null },
): boolean {
  return paymentCounts(payment) && Number(payment.amount) > 0 && !isExtraPrincipalPayment(payment.transactionId);
}
