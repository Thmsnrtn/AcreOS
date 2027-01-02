/**
 * The certificate ledger — V-Tax-1 T3b. Records a subsequent tax paid, a
 * redemption notice the operator sent (outside AcreOS), or the foreclosure-
 * filing deadline as tax_events (append-only, org-private), and builds the
 * ledger view from them. Notices sent in-product through the Settlement &
 * Documents Rail (T-P1) are recorded by the rail service itself, from the
 * provider's receipt, as the same event type with `sentViaRail` detail.
 * The projection is pure, in shared/tax/ledger.ts.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { taxCertificates, taxEvents, type TaxRuleCited } from "@shared/schema";
import { certificateLedger, correctsEntryId, type CertificateLedger } from "@shared/tax/ledger";
import { certificateRedemptionAmount } from "./certificateStanding";
import { orgTodayIso } from "../../utils/orgToday";

async function loadCertificate(organizationId: number, certificateId: string) {
  const { db } = await import("../../db");
  const [row] = await db
    .select()
    .from(taxCertificates)
    .where(and(eq(taxCertificates.id, certificateId), eq(taxCertificates.organizationId, organizationId)))
    .limit(1);
  return row ?? null;
}

export type LedgerEntry =
  | { kind: "subsequent_tax_paid"; paidOn: string; amountCents: number; taxYear: string | null; source: string }
  | { kind: "redemption_notice_recorded"; sentOn: string; method: string; note: string | null; source: string }
  | { kind: "foreclosure_filing_deadline"; date: string; source: string };

/** Record one ledger entry. Returns false when the certificate is not this organization's. */
export async function recordLedgerEntry(organizationId: number, certificateId: string, entry: LedgerEntry, recordedBy: string): Promise<boolean> {
  const cert = await loadCertificate(organizationId, certificateId);
  if (!cert) return false;
  const ruleCited: TaxRuleCited = { kind: "county_record", source: entry.source };
  const { db } = await import("../../db");
  await db.insert(taxEvents).values({
    organizationId,
    certificateId,
    eventType: entry.kind,
    eventDate: entry.kind === "subsequent_tax_paid" ? entry.paidOn : entry.kind === "redemption_notice_recorded" ? entry.sentOn : entry.date,
    ruleCited,
    detail:
      entry.kind === "subsequent_tax_paid"
        ? { amountCents: entry.amountCents, taxYear: entry.taxYear }
        : entry.kind === "redemption_notice_recorded"
          ? { method: entry.method, note: entry.note, sentByOperator: true }
          : {},
    recordedBy,
  });
  return true;
}

/**
 * Take a later-tax payment that was recorded by mistake off the total, with a
 * correcting entry linked to it: the same type, tax year and date, the amount
 * negative, and why. tax_events is append-only, so the payment itself stays,
 * and a total over any period nets to what was really paid.
 *
 * Once per payment: the certificate row is locked first, so two presses at the
 * same moment cannot both find it uncorrected. A correcting entry is not a
 * payment and cannot itself be corrected; record the right payment instead.
 */
export async function correctSubsequentTax(
  organizationId: number,
  certificateId: string,
  entryId: string,
  reason: string,
  recordedBy: string,
): Promise<"corrected" | "not_found" | "already_corrected"> {
  const { db } = await import("../../db");
  return db.transaction(async (tx) => {
    const [cert] = await tx
      .select({ id: taxCertificates.id })
      .from(taxCertificates)
      .where(and(eq(taxCertificates.id, certificateId), eq(taxCertificates.organizationId, organizationId)))
      .for("update");
    if (!cert) return "not_found";
    const laterTaxHere = and(eq(taxEvents.certificateId, certificateId), eq(taxEvents.eventType, "subsequent_tax_paid"));
    const [payment] = await tx.select().from(taxEvents).where(and(eq(taxEvents.organizationId, organizationId), laterTaxHere, eq(taxEvents.id, entryId))).limit(1);
    if (!payment || correctsEntryId(payment.detail) !== null) return "not_found";
    const [existing] = await tx
      .select({ id: taxEvents.id })
      .from(taxEvents)
      .where(and(eq(taxEvents.organizationId, organizationId), laterTaxHere, sql`${taxEvents.detail}->>'correctsEntryId' = ${entryId}`))
      .limit(1);
    if (existing) return "already_corrected";
    await tx.insert(taxEvents).values({
      organizationId,
      certificateId,
      eventType: "subsequent_tax_paid",
      eventDate: payment.eventDate,
      ruleCited: { kind: "county_record", source: reason },
      detail: { amountCents: -Number(payment.detail.amountCents ?? 0), taxYear: payment.detail.taxYear ?? null, correctsEntryId: entryId },
      recordedBy,
    });
    return "corrected";
  });
}

export async function buildCertificateLedger(organizationId: number, certificateId: string, deadlineBasis: string): Promise<CertificateLedger | null> {
  const cert = await loadCertificate(organizationId, certificateId);
  if (!cert) return null;
  const { db } = await import("../../db");
  const events = await db
    .select()
    .from(taxEvents)
    .where(and(eq(taxEvents.organizationId, organizationId), eq(taxEvents.certificateId, certificateId)))
    .orderBy(asc(taxEvents.recordedAt));
  const today = await orgTodayIso(organizationId);
  const amount = certificateRedemptionAmount(cert, today);
  const { certificateCorrections } = await import("./correctCertificate");
  const { countyBidStanding } = await import("./taxProcedures");
  const standing = await countyBidStanding(organizationId, cert.state, cert.county, today);
  const rule = standing.current?.fields.subsequentTaxRules;
  return certificateLedger({
    purchaseAmountCents: cert.purchaseAmountCents,
    bidDownRateBps: cert.bidDownRateBps ?? null,
    redemptionDeadline: cert.redemptionDeadline as unknown as string,
    deadlineBasis,
    interest: { interestCents: amount.interestCents, asOfDate: amount.asOfDate, refusalReason: amount.refusalReason, preliminary: amount.preliminary },
    subsequentTaxRule: rule && standing.current ? { value: rule.value, source: rule.source, asOf: rule.asOf, version: standing.current.version } : null,
    corrections: await certificateCorrections(organizationId, certificateId),
    events: events.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      eventDate: e.eventDate as unknown as string,
      ruleCited: e.ruleCited as LedgerRule,
      detail: e.detail,
      recordedBy: e.recordedBy,
      recordedAt: e.recordedAt.toISOString(),
    })),
  });
}

type LedgerRule = { kind: string; source?: string; [k: string]: unknown };
