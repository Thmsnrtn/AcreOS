/**
 * Correcting what was typed on a tax certificate. Pure: the words the server's
 * refusals, the correction form and the position record share, and when a
 * notice already made still carries the old figures.
 */
import type { LedgerEvent } from "./ledger";

export const CORRECTED_FIELD_LABELS = {
  purchaseAmountCents: "Amount paid",
  saleDate: "Sale date",
  county: "County",
  apn: "Parcel number",
  bidDownRateBps: "Rate",
  certificateNumber: "Certificate number",
  saleType: "Type",
  redemptionDeadline: "Redemption deadline",
  status: "Status",
} as const;
export type CorrectedField = keyof typeof CORRECTED_FIELD_LABELS;

export interface CertificateChange {
  field: CorrectedField;
  from: string | number | null;
  to: string | number | null;
}

/** One saved correction, as the history keeps it. */
export interface CertificateCorrection {
  /** ISO timestamp of the record, on the same clock as the notices'. */
  at: string;
  /** The holder's own day it was made, `YYYY-MM-DD`. */
  on: string;
  changes: CertificateChange[];
}

/** What a correction did, for the screen that made it. */
export interface CorrectionResult {
  changes: CertificateChange[];
  deadline: {
    /** `recomputed`: RangeMeridian worked it out again. `kept`: the sale date changed and the entered deadline did not. */
    outcome: "recomputed" | "entered" | "kept" | "unchanged";
    date: string;
  };
  /** Notices on record that state something this correction changed. */
  noticesWithOldFacts: { count: number; lastSentOn: string | null };
  /** The property this certificate was moved to or linked to keeps its own price and date. */
  propertyKeepsOwnFigures: boolean;
  quietTitleCaseUpdated: boolean;
}

/** What a redemption notice says about the certificate. The sale type and the status are not on it. */
const ON_A_NOTICE: readonly CorrectedField[] = ["purchaseAmountCents", "saleDate", "county", "apn", "bidDownRateBps", "certificateNumber", "redemptionDeadline"];

const changesANotice = (changes: CertificateChange[]): boolean => changes.some((c) => ON_A_NOTICE.includes(c.field));

/**
 * The first correction made after a notice that changed something the notice
 * says, or null when the notice still agrees with the record. A notice typed in
 * later than the correction but sent before it counts too.
 */
export function correctedAfterNotice(notice: Pick<LedgerEvent, "eventDate" | "recordedAt">, corrections: CertificateCorrection[]): CertificateCorrection | null {
  return corrections.find((c) => changesANotice(c.changes) && (notice.recordedAt < c.at || notice.eventDate < c.on)) ?? null;
}
