/** This month's rent on the customer's own leases, in the account's own month. */
export interface RentSnapshot {
  activeLeases: number;
  /** Leases on sample properties, left out of every figure here. */
  sampleLeases: number;
  /** Received this month, less anything voided or sent back. */
  collectedCents: number;
  /** Charged for this month. */
  billedCents: number;
  /** Still owed on charges past their due date, from any month. */
  lateCents: number;
  lateLeases: number;
}
