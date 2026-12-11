/**
 * GET /api/today/first-value — has this org made its first certificate,
 * lease, underwritten deal? Server: server/services/growth/firstValue.ts.
 * Client: client/src/components/today/FirstValueCta.tsx.
 */
export interface FirstValueStatus {
  /** null: the caller's role cannot use the redemption clock, so it is not offered. */
  hasCertificate: boolean | null;
  hasLease: boolean;
  hasUnderwrittenDeal: boolean;
}
