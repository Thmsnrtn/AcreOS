/**
 * Refunds nobody asked for: money Stripe took that the customer did not owe
 * (founder decision 2026-12-30). They are rows of `refund_requests` like the
 * guarantee's, so the claim, the Stripe key, the uncertain and stuck handling
 * and the founder's queue are the same. The fact that a row is one is stored
 * in `eligibility.correction`.
 *
 * They are not guarantee refunds: they do not use up the customer's guarantee,
 * and they do not end the plan the customer has.
 */
import { sql, type SQL } from "drizzle-orm";
import { refundRequests } from "@shared/schema";

export type CorrectionKind = "plan_overlap" | "charged_after_refund";

export interface Correction {
  kind: CorrectionKind;
  /** The subscription whose charge is given back. */
  subscriptionId: string;
  invoiceId: string;
  /** Already refunded on the charge when the amount was worked out. More at execution means someone else refunded it since. */
  refundedBeforeCents: number;
}

export function correctionOf(row: { eligibility?: unknown }): Correction | null {
  const c = (row.eligibility as { correction?: Correction } | null | undefined)?.correction;
  return c && typeof c === "object" ? c : null;
}

/** For a query about guarantee refunds: leaves the corrections out. */
export const isGuaranteeRefund = (): SQL => sql`(${refundRequests.eligibility} -> 'correction') is null`;

/** What the customer reads, on the request and in the email. */
export const CORRECTION_REASON: Record<CorrectionKind, string> = {
  plan_overlap: "You had two RangeMeridian plans running at the same time. We kept the newer one, ended the older one, and refunded the time they overlapped.",
  charged_after_refund: "Your plan had already ended and been refunded, but your card was charged again. We refunded that charge.",
};
