/**
 * What a certificate's redemption amount is TODAY — the one computation every
 * reader shares: the redemption-clock list and detail, the payoff calculator,
 * the position record, the redemption notice, and Pax's certificate reads.
 *
 * Only an ACTIVE certificate earns interest and can be past its deadline. Once
 * it is redeemed, deeded or cancelled there is nothing left to accrue or to be
 * late for, so there is no running amount and no day count, with the reason.
 * Until 2026-12-21 each reader computed to today whatever the status, so a
 * certificate paid off in June still "earned" interest in December.
 */
import type { TaxCertificate } from "@shared/schema";
import { computeRedemptionAmount, type RedemptionAmountResult } from "../redemptionClock";

export type CertificateFacts = Pick<
  TaxCertificate,
  "state" | "saleDate" | "purchaseAmountCents" | "bidDownRateBps" | "ownerOccupiedAtSale" | "redemptionDeadline" | "status" | "redeemedAt"
>;

/** The encoded-rule amount for a date the certificate was still active on. */
function runningAmount(cert: CertificateFacts, asOfDate: string): RedemptionAmountResult {
  return computeRedemptionAmount({
    state: cert.state,
    saleDate: cert.saleDate,
    asOfDate,
    purchaseAmountCents: cert.purchaseAmountCents,
    bidDownRateBps: cert.bidDownRateBps ?? undefined,
    ownerOccupied: cert.ownerOccupiedAtSale ?? undefined,
  });
}

function whyNothingAccrues(cert: CertificateFacts): string {
  switch (cert.status) {
    case "redeemed":
      return `the owner redeemed this certificate${cert.redeemedAt ? ` on ${cert.redeemedAt}` : ""}, so it no longer earns interest`;
    case "cancelled":
      return "this certificate was cancelled, so it no longer earns interest";
    default:
      return "redemption is over for this certificate, so it no longer earns interest";
  }
}

export function certificateRedemptionAmount(cert: CertificateFacts, today: string): RedemptionAmountResult {
  if (cert.status === "active") return runningAmount(cert, today);
  return {
    ...runningAmount(cert, cert.redeemedAt ?? today),
    interestCents: null,
    totalRedemptionCents: null,
    appliedRateBps: null,
    modelUsed: "not_active",
    refusalReason: whyNothingAccrues(cert),
    preliminary: false,
  };
}

/**
 * The payoff calculator. A date the owner had not yet redeemed on still has an
 * amount (what the county's payoff is checked against); any later date does not.
 */
export function redemptionAmountAsOf(cert: CertificateFacts, asOf: string): RedemptionAmountResult {
  const stillRunning = cert.status === "redeemed" && cert.redeemedAt !== null && asOf <= cert.redeemedAt;
  return stillRunning ? runningAmount(cert, asOf) : certificateRedemptionAmount(cert, asOf);
}

/** The fields the certificate list and Pax decorate each certificate with. */
export function certificateStanding(cert: CertificateFacts, today: string) {
  const amt = certificateRedemptionAmount(cert, today);
  return {
    currentRedemptionAmountCents: amt.totalRedemptionCents,
    currentInterestCents: amt.interestCents,
    appliedRateBps: amt.appliedRateBps,
    modelUsed: amt.modelUsed,
    amountRefusalReason: amt.refusalReason,
    preliminary: amt.preliminary,
    // Null, never a negative count, once the certificate is not active: it is not overdue.
    daysRemaining: cert.status === "active" ? Math.ceil((Date.parse(cert.redemptionDeadline) - Date.parse(today)) / 86_400_000) : null,
  };
}
