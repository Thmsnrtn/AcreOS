/**
 * Quiet-title "Open case" certificate picker — the pure parts.
 *
 * The dialog used to ask for a certificate UUID. It now lists the org's own
 * certificates (GET /api/tax-certificates, org-scoped on the server). The POST
 * contract is unchanged: still `{ certificateId, deedRecordationDate, … }`, and
 * the server still enforces its own gate. `certificateEligibility` mirrors that
 * gate (server/routes-quiet-title.ts — no case on a redeemed/cancelled
 * certificate, none while it is still redeemable) so the picker can say WHY a
 * certificate cannot be chosen yet instead of letting the server refuse it.
 */

export interface PickerCertificate {
  id: string;
  state: string;
  county: string;
  apn: string;
  certificateNumber: string | null;
  status: string;
  redemptionDeadline: string;
}

/** "FL · Marion · 12-34-567 · Cert 0001" — state · county · APN · certificate number. */
export function certificateOptionLabel(c: PickerCertificate): string {
  const parts = [c.state, c.county, c.apn];
  if (c.certificateNumber && c.certificateNumber.trim()) parts.push(`Cert ${c.certificateNumber.trim()}`);
  return parts.join(" · ");
}

export type CertificateEligibility =
  | { eligible: true }
  | { eligible: false; reason: string };

export function certificateEligibility(c: PickerCertificate, todayIso: string): CertificateEligibility {
  if (c.status === "redeemed" || c.status === "cancelled") {
    return { eligible: false, reason: `This certificate is ${c.status}; there is no deed to quiet title on.` };
  }
  const deadline = String(c.redemptionDeadline).slice(0, 10);
  if (deadline >= todayIso) {
    return { eligible: false, reason: `Still redeemable until ${deadline}` };
  }
  return { eligible: true };
}

/** The statuses worth listing: everything that is not already redeemed or cancelled. */
export const PICKER_CERTIFICATE_STATUSES = ["active", "expired_to_deed", "deed_obtained"] as const;
