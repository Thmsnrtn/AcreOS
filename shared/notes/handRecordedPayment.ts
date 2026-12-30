/**
 * A payment the lender typed in on a note they carry (`payments`, not a card or
 * bank payment a processor made), and the row that takes one back.
 *
 * Pure and browser-safe. `payments` has no column for how a row was entered or
 * which row it reverses, so both travel in the unique `transaction_id`, as the
 * card-refund and ACH-return links already do. The key the client sends has no
 * colon in it, so the forms below cannot be confused:
 *
 *   op:<org>:<key>                    an installment or payoff
 *   op:<org>:extra-principal:<key>    extra principal
 *   <either of those>:reversed        the row that takes it back
 *
 * A payment has one reversal id, so it can be taken back once.
 */
const HAND_RECORDED = /^op:\d+:(extra-principal:)?[A-Za-z0-9_-]+$/;
const REVERSED_SUFFIX = ":reversed";

/** SQL LIKE pattern for the extra-principal form above. */
export const EXTRA_PRINCIPAL_LIKE = "op:%:extra-principal:%";

/**
 * The status of a taken-back payment AND of the row that takes it back. Every
 * report that adds up received money reads `completed` rows, so neither side is
 * counted; one that reads every status adds the two to zero.
 */
export const REVERSED_PAYMENT_STATUS = "reversed";

export const HAND_REVERSAL_REASONS = ["bounced", "entered_by_mistake"] as const;
export type HandReversalReason = (typeof HAND_REVERSAL_REASONS)[number];
export const HAND_REVERSAL_LABELS: Record<HandReversalReason, string> = {
  bounced: "Bounced",
  entered_by_mistake: "Entered by mistake",
};

export function handPaymentTransactionId(organizationId: number, key: string, extraPrincipal: boolean): string {
  return `op:${organizationId}:${extraPrincipal ? "extra-principal:" : ""}${key}`;
}

/** Entered by hand, and not itself a reversal. */
export function isHandRecordedPayment(transactionId: string | null | undefined): boolean {
  return HAND_RECORDED.test(transactionId ?? "");
}

export function isExtraPrincipalPayment(transactionId: string | null | undefined): boolean {
  return /^op:\d+:extra-principal:/.test(transactionId ?? "");
}

export function handReversalTransactionId(originalTransactionId: string): string {
  return `${originalTransactionId}${REVERSED_SUFFIX}`;
}
