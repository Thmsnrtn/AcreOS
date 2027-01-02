/**
 * The certificate / deed ledger for one position — V-Tax-1 T3b. Pure.
 *
 * Lien amount, rate, redemption deadline, subsequent taxes paid, interest
 * accrual, redemption notices and the foreclosure-filing deadline, each with
 * what it rests on.
 *
 *   - Subsequent taxes the operator paid are recorded facts (amount, year,
 *     date, receipt). Whether they are reimbursed on redemption, and with what
 *     interest, is the county procedure's subsequent-tax rule: shown with its
 *     source, never added into the redemption amount by RangeMeridian.
 *   - A payment recorded by mistake is taken off by a CORRECTING entry linked
 *     to it (`detail.correctsEntryId`, the same amount negative). Both stay on
 *     the record; the payment shows as corrected and the total nets it out.
 *   - Interest accrues only where RangeMeridian has an encoded rule for the state,
 *     and covers the certificate amount only; otherwise it is "not computed",
 *     with why.
 *   - A redemption notice is one of two records, told apart on the entry:
 *     a notice the OPERATOR sent outside RangeMeridian and recorded after the fact
 *     (`sentByOperator`), or a notice drafted and sent IN-PRODUCT through
 *     the Settlement & Documents Rail (P3-2 / T-P1), recorded from the mail
 *     provider's receipt (`sentViaRail`, with the provider's id).
 *   - A certificate typed wrongly can be corrected (shared/tax/correction.ts).
 *     Each correction is listed with what it changed, and a notice made before
 *     one keeps what it said and is marked as stating the old figures.
 *   - The foreclosure-filing deadline is stated with its source (the county
 *     procedure or the county's record). There is no national default: with
 *     none stated, it says so.
 */

import { correctedAfterNotice, type CertificateCorrection } from "./correction";

export interface LedgerEvent {
  /** The entry's own id, when it comes from the database: what a correction links to. */
  id?: string;
  eventType: "redemption_expiry" | "quiet_title_filed" | "subsequent_tax_paid" | "redemption_notice_recorded" | "foreclosure_filing_deadline";
  eventDate: string;
  ruleCited: { kind: string; source?: string; [k: string]: unknown };
  detail: Record<string, unknown>;
  recordedBy: string;
  recordedAt: string;
}

export interface LedgerInput {
  purchaseAmountCents: number;
  bidDownRateBps: number | null;
  redemptionDeadline: string;
  deadlineBasis: string;
  interest: { interestCents: number | null; asOfDate: string; refusalReason: string | null; preliminary: boolean };
  /** The county procedure's subsequent-tax rule, if one is recorded. */
  subsequentTaxRule: { value: string; source: string; asOf: string; version: number } | null;
  events: LedgerEvent[];
  /** Corrections to what was typed, oldest first. */
  corrections?: CertificateCorrection[];
}

const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sourceOf = (e: LedgerEvent) => (typeof e.ruleCited.source === "string" ? e.ruleCited.source : "source not recorded");

/** The entry this one corrects, or null when it is not a correcting entry. */
export function correctsEntryId(detail: Record<string, unknown>): string | null {
  return typeof detail.correctsEntryId === "string" ? detail.correctsEntryId : null;
}

/** Later taxes paid, corrections netted out. The one total: the position record, the property's costs and the notice all read it. */
export function subsequentTaxTotalCents(events: Array<{ eventType: string; detail: Record<string, unknown> }>): number {
  return events.filter((e) => e.eventType === "subsequent_tax_paid").reduce((s, e) => s + Number(e.detail.amountCents ?? 0), 0);
}

export interface CertificateLedger {
  lienAmount: { amountCents: number; basis: string };
  rate: { text: string };
  redemptionDeadline: { date: string; basis: string };
  subsequentTaxes: {
    /** Each payment as it was recorded. One with `corrected` was taken off again and is not in the total. */
    payments: Array<{ id?: string; paidOn: string; taxYear: string | null; amountCents: number; source: string; corrected?: { on: string; reason: string } }>;
    totalCents: number;
    reimbursement: { status: "stated"; text: string } | { status: "not_stated"; why: string };
  };
  interest: { status: "computed"; text: string; cents: number } | { status: "not_computed"; why: string };
  notices: Array<{ sentOn: string; method: string; note: string | null; source: string; viaRail: boolean; providerId: string | null; simulated: boolean | null; /** The day the certificate was corrected after this notice: it states the old figures. */ correctedSince?: string }>;
  /** Corrections to what was typed on the certificate, oldest first. */
  corrections?: CertificateCorrection[];
  foreclosureFilingDeadline: { status: "stated"; date: string; basis: string } | { status: "not_stated"; why: string };
}

export function certificateLedger(i: LedgerInput): CertificateLedger {
  const taxEntries = i.events.filter((e) => e.eventType === "subsequent_tax_paid");
  const correctionOf = new Map(taxEntries.flatMap((e) => { const id = correctsEntryId(e.detail); return id ? [[id, e] as const] : []; }));
  const payments = taxEntries
    .filter((e) => correctsEntryId(e.detail) === null)
    .map((e) => {
      const correction = e.id ? correctionOf.get(e.id) : undefined;
      return {
        ...(e.id ? { id: e.id } : {}),
        paidOn: e.eventDate,
        taxYear: typeof e.detail.taxYear === "string" ? e.detail.taxYear : null,
        amountCents: Number(e.detail.amountCents ?? 0),
        source: sourceOf(e),
        ...(correction ? { corrected: { on: correction.recordedAt.slice(0, 10), reason: sourceOf(correction) } } : {}),
      };
    })
    .sort((a, b) => a.paidOn.localeCompare(b.paidOn));
  const corrections = i.corrections ?? [];
  const notices = i.events
    .filter((e) => e.eventType === "redemption_notice_recorded")
    .map((e) => {
      const viaRail = e.detail.sentViaRail === true;
      const providerId = typeof e.detail.providerId === "string" ? e.detail.providerId : null;
      // T-DEF-4: carry the rail's simulation marker. Three-way, never a boolean:
      // true = test mode / sim_ id (NOT mailed); false = a real send or the operator's own word
      // about a send outside RangeMeridian; null = a rail row that carries no marker either way.
      const simulated: boolean | null = !viaRail ? false : e.detail.testMode === true || (providerId?.startsWith("sim_") ?? false) ? true : e.detail.testMode === false ? false : null;
      const since = correctedAfterNotice(e, corrections);
      return {
        sentOn: e.eventDate,
        method: String(e.detail.method ?? "not stated"),
        note: typeof e.detail.note === "string" ? e.detail.note : null,
        source: sourceOf(e),
        viaRail,
        providerId,
        simulated,
        ...(since ? { correctedSince: since.on } : {}),
      };
    })
    .sort((a, b) => a.sentOn.localeCompare(b.sentOn));
  // The latest registration wins, as for every tax calendar event.
  const foreclosure = i.events.filter((e) => e.eventType === "foreclosure_filing_deadline").sort((a, b) => a.recordedAt.localeCompare(b.recordedAt)).at(-1);

  return {
    lienAmount: { amountCents: i.purchaseAmountCents, basis: "what you paid at the sale, as recorded on the certificate" },
    rate: {
      text: i.bidDownRateBps != null
        ? `${(i.bidDownRateBps / 100).toFixed(2)}% — the rate you won at, per year`
        : "no won rate on record; the county procedure card states the return model",
    },
    redemptionDeadline: { date: i.redemptionDeadline, basis: i.deadlineBasis },
    subsequentTaxes: {
      payments,
      totalCents: subsequentTaxTotalCents(taxEntries),
      reimbursement: i.subsequentTaxRule
        ? { status: "stated", text: `${i.subsequentTaxRule.value} — county procedure v${i.subsequentTaxRule.version}, ${i.subsequentTaxRule.source}, as of ${i.subsequentTaxRule.asOf}` }
        : { status: "not_stated", why: "the county procedure does not state its subsequent-tax rule, so RangeMeridian says nothing about whether these are reimbursed" },
    },
    interest:
      i.interest.interestCents == null
        ? { status: "not_computed", why: i.interest.refusalReason ?? "no rule is encoded for this state" }
        : {
            status: "computed",
            cents: i.interest.interestCents,
            text: `${usd(i.interest.interestCents)} accrued on the certificate amount as of ${i.interest.asOfDate}${i.interest.preliminary ? " — preliminary; verify with the county" : ""}. Subsequent taxes are not included.`,
          },
    notices,
    ...(corrections.length > 0 ? { corrections } : {}),
    foreclosureFilingDeadline: foreclosure
      ? { status: "stated", date: foreclosure.eventDate, basis: sourceOf(foreclosure) }
      : { status: "not_stated", why: "no foreclosure-filing deadline is on record — enter it from the county procedure or the county's records, with its source" },
  };
}
