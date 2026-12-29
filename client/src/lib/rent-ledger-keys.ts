/**
 * Every read a rent ledger write can change: balances, the fee proposals
 * (org-wide and per charge), rent due, and the lease ledgers. Keys match by
 * first element, so "/api/leases" also refreshes every
 * ["/api/leases", id, "ledger"]. Each mutation invalidates these inline
 * (`acreos/use-mutation-must-invalidate`).
 */
export const RENT_LEDGER_KEYS = [
  "/api/rent/aging",
  "/api/rent/late-fee-proposals",
  "/api/rent-charges",
  "/api/rent-charges/scheduled-preview",
  "/api/leases",
] as const;
