/**
 * Settlement & Documents Rail — money-moment document generation.
 *
 * The document ENGINE was never the gap (server/services/documents.ts, the
 * contract chain, the assignment PDF all exist); the gap was the specific
 * documents the money moments need (sweep (c) §9, component 1). This module
 * is where those documents live, one generator per RAIL_DOCUMENT_KINDS
 * entry, each a pure function of a model the caller assembled from the
 * record of truth:
 *
 *   payoff_letter — rendered from a RECORDED `note_payoff_quotes` row and
 *                   nothing else, so the letter can never disagree with the
 *                   quote the borrower was given (the same discipline as
 *                   routes-borrower.ts's quote PDF — the letter is the
 *                   formal, deliverable artifact built on that row).
 *   lien_release  — the satisfaction / release that frees the title when a
 *                   note pays off, generated from the note + collateral
 *                   record; its recording life is tracked by the rail's
 *                   recording-status component, not by this generator.
 *   tax_redemption_notice — the Tax vertical's statutory redemption notice
 *                   (P3-2 transplant): rendered ONLY from recorded facts —
 *                   the certificate row, the deadline ON RECORD with what
 *                   it rests on, a determinable redemption amount with its
 *                   basis, and the county procedure's recorded notice
 *                   requirements quoted with their source. The fail-closed
 *                   gate that decides whether those facts suffice lives in
 *                   shared/tax/notice.ts; this generator never sees a
 *                   certificate the gate refused.
 *
 * Every generator returns BOTH the letter HTML (the mail lanes print HTML —
 * the house lane renders, counts and charges for exactly that HTML) and a
 * PDF (the download artifact). Both render the same model, so their figures
 * cannot diverge. Nothing here sends, charges, or writes a row.
 */

import { jsPDF } from "jspdf";
import type { NotePayoffQuote } from "@shared/schema";
import { RAIL_DOCUMENT_KINDS, RAIL_DOCUMENT_LABELS, type RailDocumentKind } from "@shared/settlement-rail";
import { DISCLAIMER_DOCUMENT_TEMPLATE } from "../legalDisclaimers";

export interface RailDocumentArtifact {
  kind: RailDocumentKind;
  filename: string;
  /** The letter HTML the physical-mail lanes print. */
  html: string;
  /** The download artifact. */
  pdf: Buffer;
}

const dollars = (cents: number): string =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const escapeHtml = (t: string): string =>
  t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function pdfFromLines(title: string, lines: string[]): Buffer {
  const doc = new jsPDF();
  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.text(title, 20, 20);
  doc.setFontSize(11);
  doc.setFont("helvetica", "normal");
  let y = 34;
  for (const line of lines) {
    const wrapped = doc.splitTextToSize(line, 170) as string[];
    for (const w of wrapped) {
      if (y > 280) {
        doc.addPage();
        y = 20;
      }
      doc.text(w, 20, y);
      y += 6;
    }
    y += 2;
  }
  return Buffer.from(doc.output("arraybuffer"));
}

/** Which kinds the rail can generate — the registry the routes resolve against. */
const RAIL_DOCUMENT_GENERATORS: Readonly<Record<RailDocumentKind, { label: string; recordable: boolean }>> = {
  payoff_letter: { label: RAIL_DOCUMENT_LABELS.payoff_letter, recordable: false },
  lien_release: { label: RAIL_DOCUMENT_LABELS.lien_release, recordable: true },
  tax_redemption_notice: { label: RAIL_DOCUMENT_LABELS.tax_redemption_notice, recordable: false },
};

// The registry must cover the shared vocabulary exactly: a kind added to
// shared/settlement-rail.ts without a generator fails at module load, not
// on a user's money moment. (The unit suite pins the same equality.)
for (const kind of RAIL_DOCUMENT_KINDS) {
  if (!RAIL_DOCUMENT_GENERATORS[kind]) {
    throw new Error(`settlement rail: no generator registered for document kind "${kind}"`);
  }
}

// ── Payoff letter (sweep item N-1) ───────────────────────────────────────────

export interface PayoffLetterModel {
  /** The recorded quote — the ONLY source of figures on the letter. */
  quote: NotePayoffQuote;
  /** The lender/servicer name on the letterhead and signature block. */
  lenderName: string;
  /** Addressee. Falls back to the quote's recorded payer name. */
  borrowerName: string | null;
  /** Collateral address line, when the note's property is known. */
  propertyAddress: string | null;
  /** The lender's calendar day, `YYYY-MM-DD`: the date the letter carries. */
  letterDate: string;
  /** Where payoff funds go, as the lender instructs — never RangeMeridian. */
  paymentInstructions: string | null;
}

export function buildPayoffLetter(model: PayoffLetterModel): RailDocumentArtifact {
  const q = model.quote;
  const letterDate = model.letterDate;
  const borrower = model.borrowerName ?? q.payerName ?? "Borrower";
  const unappliedCreditRow: Array<[string, string]> =
    q.unappliedCreditCents > 0 ? [["Unapplied credit", `-${dollars(q.unappliedCreditCents)}`]] : [];
  const breakdown: Array<[string, string]> = [
    ["Remaining principal", dollars(q.principalBalanceCents)],
    [
      `Accrued interest (${q.daysAccrued} days from ${q.accrualStartDate}, ${q.dayCountConvention})`,
      dollars(q.accruedInterestCents),
    ],
    ...unappliedCreditRow,
    ["Late fees owed", dollars(q.lateFeesOutstandingCents)],
    ["Payoff fee", dollars(q.payoffFeeCents)],
  ];
  const lines = [
    `${model.lenderName}`,
    ``,
    `${letterDate}`,
    ``,
    `${borrower}`,
    ...(model.propertyAddress ? [`Property: ${model.propertyAddress}`] : []),
    `Note reference: ${q.noteNumber ?? q.noteRef}`,
    `Quote reference: ${q.id}`,
    ``,
    `Dear ${borrower},`,
    ``,
    `This letter states the amount required to pay your note in full on ${q.payoffDate}. ` +
      `The total below is good through ${q.goodThroughDate}. Interest accrues at ${dollars(q.perDiemInterestCents)} ` +
      `per day after that date; contact us for an updated quote if you will pay later.`,
    ``,
    ...breakdown.map(([k, v]) => `${k}:  ${v}`),
    ``,
    `Total payoff amount:  ${dollars(q.totalPayoffCents)}`,
    ``,
    model.paymentInstructions
      ? `Payment instructions: ${model.paymentInstructions}`
      : `Payment instructions: please contact your lender for wire transfer or payment instructions. ` +
        `Funds are payable to your lender directly — RangeMeridian does not receive or hold payoff funds.`,
    ``,
    `When the payoff is received, the lien securing this note will be released of record.`,
    ``,
    `Sincerely,`,
    `${model.lenderName}`,
  ];
  const rowsHtml = breakdown.map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td style="text-align:right">${v}</td></tr>`).join("");
  const html =
    `<div style="font-family: Georgia, serif; max-width: 640px; margin: 0 auto; line-height: 1.5;">` +
    `<h2>${escapeHtml(model.lenderName)}</h2>` +
    `<p>${letterDate}</p>` +
    `<p>${escapeHtml(borrower)}<br>` +
    (model.propertyAddress ? `Property: ${escapeHtml(model.propertyAddress)}<br>` : "") +
    `Note reference: ${escapeHtml(q.noteNumber ?? q.noteRef)}<br>Quote reference: ${escapeHtml(q.id)}</p>` +
    `<p>Dear ${escapeHtml(borrower)},</p>` +
    `<p>This letter states the amount required to pay your note in full on ${q.payoffDate}. ` +
    `The total below is good through ${q.goodThroughDate}. Interest accrues at ${dollars(q.perDiemInterestCents)} ` +
    `per day after that date; contact us for an updated quote if you will pay later.</p>` +
    `<table style="width:100%; border-collapse: collapse;">${rowsHtml}` +
    `<tr><td><strong>Total payoff amount</strong></td><td style="text-align:right"><strong>${dollars(q.totalPayoffCents)}</strong></td></tr></table>` +
    (model.paymentInstructions
      ? `<p>Payment instructions: ${escapeHtml(model.paymentInstructions)}</p>`
      : `<p>Payment instructions: please contact your lender for wire transfer or payment instructions. ` +
        `Funds are payable to your lender directly — RangeMeridian does not receive or hold payoff funds.</p>`) +
    `<p>When the payoff is received, the lien securing this note will be released of record.</p>` +
    `<p>Sincerely,<br>${escapeHtml(model.lenderName)}</p></div>`;
  return {
    kind: "payoff_letter",
    filename: `payoff-letter-${q.noteRef}-${q.id}.pdf`,
    html,
    pdf: pdfFromLines("Payoff Letter", lines),
  };
}

// ── Lien release / satisfaction (sweep item N-2) ─────────────────────────────

export interface LienReleaseModel {
  /** The mortgagee/beneficiary releasing the lien (the lender of record). */
  lenderName: string;
  /** The mortgagor/grantor whose lien is released. */
  borrowerName: string;
  propertyAddress: string | null;
  legalDescription: string | null;
  county: string | null;
  state: string | null;
  /** The instrument number of the mortgage / deed of trust being released, when it was recorded. */
  originalInstrumentNumber: string | null;
  /** The date that instrument was recorded (ISO date), when known. */
  originalRecordingDate: string | null;
  /** The note's own date (ISO date), when known. */
  noteDate: string | null;
  /** The date the note was satisfied in full (ISO date). */
  payoffDate: string;
  /** The lender's calendar day, `YYYY-MM-DD`: the date the release carries. */
  releaseDate: string;
}

export function buildLienRelease(model: LienReleaseModel): RailDocumentArtifact {
  const releaseDate = model.releaseDate;
  const where = [model.county ? `${model.county} County` : null, model.state].filter(Boolean).join(", ");
  const lines = [
    `SATISFACTION OF MORTGAGE / RELEASE OF LIEN`,
    ``,
    `Prepared by and return to: ${model.lenderName}`,
    `Date: ${releaseDate}`,
    ``,
    `The undersigned, ${model.lenderName}, certifies that the mortgage / deed of trust ` +
      `executed by ${model.borrowerName}` +
      (model.noteDate ? `, dated ${model.noteDate}` : ``) +
      (model.originalRecordingDate ? `, recorded ${model.originalRecordingDate}` : ``) +
      (model.originalInstrumentNumber ? ` as Instrument No. ${model.originalInstrumentNumber}` : ``) +
      (where ? ` in the records of ${where}` : ``) +
      `, securing a note that has been SATISFIED IN FULL (payoff received ${model.payoffDate}), ` +
      `is hereby RELEASED, and the Clerk / Recorder is directed to discharge it of record.`,
    ``,
    ...(model.propertyAddress ? [`Property: ${model.propertyAddress}`] : []),
    ...(model.legalDescription ? [`Legal description: ${model.legalDescription}`] : []),
    ``,
    `___________________________________`,
    `${model.lenderName}`,
    `Date: ${releaseDate}`,
    ``,
    `State of ______________  County of ______________`,
    `Subscribed and sworn before me on ____________ by ______________________________.`,
    `Notary Public: ______________________________  My commission expires: ____________`,
    ``,
    // A recordable instrument RangeMeridian drafts from the lender's record carries
    // the same standing document legend as the deed and note generators.
    DISCLAIMER_DOCUMENT_TEMPLATE,
  ];
  const html =
    `<div style="font-family: Georgia, serif; max-width: 640px; margin: 0 auto; line-height: 1.5;">` +
    `<h3>SATISFACTION OF MORTGAGE / RELEASE OF LIEN</h3>` +
    lines.slice(2).map((l) => (l === "" ? `<br>` : `<p>${escapeHtml(l)}</p>`)).join("") +
    `</div>`;
  return {
    kind: "lien_release",
    filename: `lien-release-${releaseDate}.pdf`,
    html,
    pdf: pdfFromLines("Satisfaction of Mortgage / Release of Lien", lines),
  };
}

// ── Tax redemption notice (P3-2 transplant, T-P1) ────────────────────────────

export interface TaxRedemptionNoticeModel {
  /** The certificate holder sending the notice (the org of record). */
  holderName: string;
  /** The owner of record the notice is addressed to. */
  ownerName: string;
  county: string;
  state: string;
  /** Assessor's parcel number of the property under the certificate. */
  apn: string;
  /** The county's certificate reference, when recorded. */
  certificateNumber: string | null;
  saleDate: string;
  /** What the holder paid at the sale, as recorded on the certificate. */
  purchaseAmountCents: number;
  /** The redemption deadline ON RECORD — never computed inside the letter. */
  redemptionDeadline: string;
  /** In words: what the deadline rests on (rule citation / county record). */
  deadlineBasis: string;
  /** The redemption amount the gate determined, with what it rests on. */
  amountCents: number;
  amountBasisText: string;
  /** The county procedure's recorded notice requirements, quoted verbatim. */
  noticeRequirements: string;
  /** The citation those requirements rest on (statute section / county document). */
  noticeRequirementsSource: string;
  noticeRequirementsAsOf: string;
  /** The holder's calendar day, `YYYY-MM-DD`: the date the notice carries. */
  noticeDate: string;
}

export function buildTaxRedemptionNotice(model: TaxRedemptionNoticeModel): RailDocumentArtifact {
  const noticeDate = model.noticeDate;
  const where = `${model.county} County, ${model.state}`;
  const lines = [
    `NOTICE OF REDEMPTION — TAX CERTIFICATE`,
    ``,
    `${model.holderName}`,
    ``,
    `${noticeDate}`,
    ``,
    `${model.ownerName}`,
    `Property: APN ${model.apn} (${where})`,
    ...(model.certificateNumber ? [`Certificate: ${model.certificateNumber}`] : []),
    `Tax sale date: ${model.saleDate}`,
    ``,
    `Dear ${model.ownerName},`,
    ``,
    `The undersigned holds the tax certificate identified above, purchased at the tax sale on ${model.saleDate} ` +
      `for ${dollars(model.purchaseAmountCents)}. Unless the certificate is redeemed, the holder may pursue the ` +
      `foreclosure / deed remedies the law provides for the property identified by APN ${model.apn} in ${where}.`,
    ``,
    `To redeem, pay ${dollars(model.amountCents)} to the ${model.county} County tax office on or before ${model.redemptionDeadline}. ` +
      `Redemption payments are made to the county — the holder does not receive redemption funds directly, and RangeMeridian, ` +
      `the software used to prepare and send this notice, never receives or holds them.`,
    ``,
    `Redemption deadline: ${model.redemptionDeadline} — ${model.deadlineBasis}.`,
    `Redemption amount: ${dollars(model.amountCents)} — ${model.amountBasisText}. ` +
      `Interest and amounts the county adds may change the total; confirm the exact amount with the county before paying.`,
    ``,
    `Notice requirements recorded for ${where} (source: ${model.noticeRequirementsSource}, as of ${model.noticeRequirementsAsOf}):`,
    model.noticeRequirements,
    ``,
    `If you believe this notice was sent in error, contact the holder and the ${model.county} County tax office.`,
    ``,
    `Sincerely,`,
    `${model.holderName}`,
  ];
  const html =
    `<div style="font-family: Georgia, serif; max-width: 640px; margin: 0 auto; line-height: 1.5;">` +
    `<h3>NOTICE OF REDEMPTION — TAX CERTIFICATE</h3>` +
    `<p>${escapeHtml(model.holderName)}</p>` +
    `<p>${noticeDate}</p>` +
    `<p>${escapeHtml(model.ownerName)}<br>Property: APN ${escapeHtml(model.apn)} (${escapeHtml(where)})<br>` +
    (model.certificateNumber ? `Certificate: ${escapeHtml(model.certificateNumber)}<br>` : "") +
    `Tax sale date: ${model.saleDate}</p>` +
    `<p>Dear ${escapeHtml(model.ownerName)},</p>` +
    `<p>The undersigned holds the tax certificate identified above, purchased at the tax sale on ${model.saleDate} ` +
    `for ${dollars(model.purchaseAmountCents)}. Unless the certificate is redeemed, the holder may pursue the ` +
    `foreclosure / deed remedies the law provides for the property identified by APN ${escapeHtml(model.apn)} in ${escapeHtml(where)}.</p>` +
    `<p>To redeem, pay <strong>${dollars(model.amountCents)}</strong> to the ${escapeHtml(model.county)} County tax office on or before <strong>${model.redemptionDeadline}</strong>. ` +
    `Redemption payments are made to the county — the holder does not receive redemption funds directly, and RangeMeridian, ` +
    `the software used to prepare and send this notice, never receives or holds them.</p>` +
    `<p>Redemption deadline: ${model.redemptionDeadline} — ${escapeHtml(model.deadlineBasis)}.<br>` +
    `Redemption amount: ${dollars(model.amountCents)} — ${escapeHtml(model.amountBasisText)}. ` +
    `Interest and amounts the county adds may change the total; confirm the exact amount with the county before paying.</p>` +
    `<p>Notice requirements recorded for ${escapeHtml(where)} (source: ${escapeHtml(model.noticeRequirementsSource)}, as of ${model.noticeRequirementsAsOf}):</p>` +
    `<blockquote>${escapeHtml(model.noticeRequirements)}</blockquote>` +
    `<p>If you believe this notice was sent in error, contact the holder and the ${escapeHtml(model.county)} County tax office.</p>` +
    `<p>Sincerely,<br>${escapeHtml(model.holderName)}</p></div>`;
  return {
    kind: "tax_redemption_notice",
    filename: `tax-redemption-notice-${model.apn}-${noticeDate}.pdf`,
    html,
    pdf: pdfFromLines("Notice of Redemption — Tax Certificate", lines),
  };
}
