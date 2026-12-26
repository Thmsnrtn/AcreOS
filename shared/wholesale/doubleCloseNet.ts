/**
 * What a double-close leaves the wholesaler, from the figures on the record.
 *
 * A funder fee that was never recorded is UNKNOWN, not $0: the spread is then
 * reported as a figure "before funder fee" and the net itself stays null. A
 * recorded 0 means there was no funder, and the net is the whole spread.
 * `recordWholesaleOutcome` (disposition.ts) refuses to book a double-close on
 * the same missing fee.
 */
export interface DoubleCloseFigures {
  aSidePurchasePriceCents: number;
  bcSidePurchasePriceCents: number | null;
  transactionalFunderFeeCents: number | null;
}

export function doubleCloseNet(d: DoubleCloseFigures): {
  /** B-C price less A-B price; null while the B-C price is unknown. */
  netBeforeFunderFeeCents: number | null;
  /** The net after the funder's fee; null while either figure is unknown. */
  netToWholesalerCents: number | null;
} {
  if (d.bcSidePurchasePriceCents === null) return { netBeforeFunderFeeCents: null, netToWholesalerCents: null };
  const spread = d.bcSidePurchasePriceCents - d.aSidePurchasePriceCents;
  return {
    netBeforeFunderFeeCents: spread,
    netToWholesalerCents: d.transactionalFunderFeeCents === null ? null : spread - d.transactionalFunderFeeCents,
  };
}
