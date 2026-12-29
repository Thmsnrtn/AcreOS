/**
 * Form 1098 (Mortgage Interest Statement) Batch Generator.
 *
 * RangeMeridian orgs are note SERVICERS/holders: they RECEIVE mortgage interest
 * from borrowers. A person engaged in a trade or business who receives
 * $600 or more of mortgage interest from an individual on a mortgage
 * secured by real property must file Form 1098 with the IRS and furnish a
 * statement to the borrower. This module is the server-side counterpart to
 * `form1099Batch.ts` (which handles interest RangeMeridian orgs *pay* out).
 *
 * What this produces
 * ──────────────────
 *   • One PDF per qualifying mortgage — Form 1098 box layout
 *   • One Form 1096 transmittal-summary PDF for the batch
 *   • One IRS Pub 1220 FIRE text file (Type of Return "3")
 *   • A structured refusal list for every mortgage that could NOT be
 *     reported truthfully, each with a machine code and a stated reason
 *
 * Scaffolding reuse (NOT duplication)
 * ───────────────────────────────────
 * The fixed-width e-file layer is `irsFireFormat.ts` — the same module the
 * 1099-INT batch uses. Form 1098 support there (`buildFire1098File`,
 * `buildB1098Record`) was verified field-by-field against IRS Publication
 * 1220 (Rev. 5-2026); see that file's header. Payer/lender identity
 * resolution reuses `TaxIdentityError` + the encrypted-TIN envelope helpers
 * already used by the 1099 path.
 *
 * ── THE CENTRAL RULE OF THIS FILE ──────────────────────────────────────
 * A WRONG TAX FORM IS WORSE THAN A MISSING ONE.
 *
 * Every figure on every form produced here is DERIVED from posted ledger
 * entries or from a stored, operator-entered fact. Nothing is estimated,
 * annualized, extrapolated, or defaulted to a "plausible" value. When an
 * input required by the form is absent or cannot be derived, the form is
 * REFUSED and the reason is recorded. Refusals are a first-class output of
 * this module, not an error path.
 *
 * TIN handling: TINs are decrypted only in memory, only to place them on
 * the form/e-file record. A TIN is NEVER logged and NEVER placed in an
 * error, refusal reason, or exception message — refusals identify a
 * mortgage by note reference only.
 *
 * Idempotency: this generator is a pure derivation over the ledger. It
 * accumulates nothing and writes no counters, so regenerating a batch for
 * the same tax year yields byte-identical figures and cannot double-count.
 * Each mortgage is keyed once by (source, noteRef); a note can appear in
 * the batch at most once even if the ledger is scanned repeatedly.
 */

import { db, type PrimaryDb } from "../db";
import { notes, organizations, payments, properties, leads } from "@shared/schema";
import { acquiredNotes, notePayments } from "@shared/schema/notes-vertical";
import { and, eq, inArray } from "drizzle-orm";
import { jsPDF } from "jspdf";
import {
  buildFire1098File,
  validateFireFile,
  nameControlFor,
  type Payee1098Record,
  type TransmitterRecord,
  type IssuerRecord,
  type FireFileResult,
} from "./irsFireFormat";
import { TaxIdentityError, type PayerOrRecipientAddress } from "./bookkeeping";
// The PRODUCER of the ACH-return reversal id, imported rather than restated —
// see the reversal-link block below for why a second copy of that format here
// would be a drift hazard rather than a convenience.
import { reversalTransactionId as achReturnTransactionId } from "./achAutopay";
import {
  decryptTin,
  isPlaceholderTin,
  resolveOrgTaxIdentity,
  usableOrgTcc,
} from "./orgTaxIdentity";
import { maskTaxId } from "@shared/taxIdentity";
import { monthlyInterestCents } from "@shared/notes/installmentDue";
import { principalAndInterestCents } from "@shared/notes/paymentEscrow";
import { schedulesBeforeModification } from "./notes/acquiredNoteHistory";
import { clock } from "../utils/clock";
import { onSampleParcel, realNote, samplePropertyIds } from "./onboarding/sampleFilters";
import { logger } from "../utils/logger";

// ─── Constants ────────────────────────────────────────────────────────────

/**
 * Form 1098 filing threshold: "$600 or more of mortgage interest" received
 * from an individual (Instructions for Form 1098, Who Must File).
 */
export const FORM_1098_THRESHOLD_CENTS = 60_000;

/** TINs we must never emit — same placeholder set the 1099 path rejects. */

// ─── The reversal link (append-only ledgers) ──────────────────────────────
//
// Money that came back out — a card refund, an ACH return — is recorded by
// APPENDING a negative row to the same ledger. The original row is never
// deleted and its amounts are never edited: the payment genuinely happened,
// and the reversing pair IS the audit trail.
//
// The `payments` table carries no "reverses this row" column, so the link
// travels inside the UNIQUE `transaction_id`, and there are TWO conventions
// because there are two writers:
//
//   card refund : "<original processor id>::refund::<stripe refund id>"
//                 — WRITTEN BY webhookHandlers.processBorrowerPaymentRefund,
//                   which imports `refundReversalTransactionId` below. One
//                   definition, so this writer cannot drift from this reader.
//   ACH return  : "<original payment intent>:return"
//                 — WRITTEN BY achAutopay.ts, which owns that format in its
//                   own `reversalTransactionId()`. This module does NOT
//                   restate the literal ":return": it derives the suffix by
//                   asking the producer what it emits for an empty id. A
//                   hand-copied literal here is exactly the drift the card
//                   half avoids by sharing a function — rename the ACH suffix
//                   and this parser follows it instead of silently going blind
//                   and reporting returned interest as received.
//
// Whether a reversal is a REFUND (the borrower's money was handed back; the
// interest was received and later reimbursed) or a NONPAYMENT (the money never
// cleared, so it was never received at all) changes which IRS box it lands in,
// which is why the two are distinguished rather than lumped as "negative".

/**
 * Separator for a card-refund reversal's transaction id. Module-private: the
 * shared thing is the ENCODER (`refundReversalTransactionId`) and the DECODER
 * (`parseReversalTransactionId`), never the raw punctuation — an exported
 * separator invites a caller to concatenate its own id and skip both.
 */
const REFUND_REVERSAL_SEPARATOR = "::refund::";

/**
 * Suffix achAutopay.ts stamps on an ACH-return reversal's transaction id,
 * DERIVED from that module's producer rather than declared again here.
 */
const ACH_RETURN_REVERSAL_SUFFIX = achReturnTransactionId("");

/** Deterministic (therefore idempotent) transaction id for a refund reversal. */
export function refundReversalTransactionId(
  originalTransactionId: string,
  refundId: string,
): string {
  return `${originalTransactionId}${REFUND_REVERSAL_SEPARATOR}${refundId}`;
}

export interface LedgerReversalLink {
  /** Transaction id of the row being reversed. */
  originalTransactionId: string;
  /** Refund = money handed back. Nonpayment = money never cleared. */
  kind: ReversalKind;
}

/**
 * Decode a reversal transaction id, or null when the id is an ordinary
 * payment. Recognises both conventions in the repo.
 */
export function parseReversalTransactionId(
  transactionId: string | null | undefined,
): LedgerReversalLink | null {
  if (!transactionId) return null;
  const cut = transactionId.lastIndexOf(REFUND_REVERSAL_SEPARATOR);
  if (cut > 0) {
    return { originalTransactionId: transactionId.slice(0, cut), kind: "refund" };
  }
  if (
    transactionId.length > ACH_RETURN_REVERSAL_SUFFIX.length &&
    transactionId.endsWith(ACH_RETURN_REVERSAL_SUFFIX)
  ) {
    return {
      originalTransactionId: transactionId.slice(
        0,
        transactionId.length - ACH_RETURN_REVERSAL_SUFFIX.length,
      ),
      kind: "nonpayment",
    };
  }
  return null;
}

// ─── Public shapes ────────────────────────────────────────────────────────

export type Form1098Source = "originated" | "acquired";

/**
 * How Box 2 (Outstanding Mortgage Principal) was derived. Recorded on the
 * form so an audit can reproduce the figure without re-running the batch.
 *
 * Box 2 rule (Instructions for Form 1098): "Enter the amount of outstanding
 * principal on the mortgage as of January 1, of the current year. If you
 * originated the mortgage in the current year, enter the mortgage principal
 * as of the date of origination. If you acquired the mortgage in the
 * current year, enter the outstanding mortgage principal as of the date of
 * acquisition."
 */
export type OutstandingPrincipalBasis =
  /** Mortgage originated during the tax year — principal at origination. */
  | "origination_during_year"
  /** Mortgage acquired during the tax year — balance at acquisition date. */
  | "acquisition_during_year"
  /** Held all year, no payment was due before Jan 1 — original principal. */
  | "no_principal_due_before_year"
  /** Held all year — current balance rolled back over posted principal. */
  | "rolled_back_from_current_balance";

export interface Form1098 {
  taxYear: number;
  source: Form1098Source;
  /** Human note reference for audit trails. Never a TIN. */
  noteRef: string;
  /** Pub 1220 Issuer's Account Number For Payee (≤ 20 chars, unique). */
  accountNumber: string;

  // ── RECIPIENT'S/LENDER'S side (the filer — the RangeMeridian org) ────────────
  lenderName: string;
  lenderAddress: PayerOrRecipientAddress;
  lenderPhone: string;
  lenderTin: string;
  lenderTinType: "EIN" | "SSN" | "ITIN";

  // ── PAYER'S/BORROWER'S side ───────────────────────────────────────────
  borrowerName: string;
  borrowerAddress: PayerOrRecipientAddress;
  borrowerTin: string;
  borrowerTinType: "SSN" | "EIN" | "ITIN";

  // ── Form boxes (IRS Form 1098) ────────────────────────────────────────
  /** Box 1 — Mortgage interest received from payer(s)/borrower(s). */
  box1MortgageInterestReceivedCents: number;
  /** Box 2 — Outstanding mortgage principal. */
  box2OutstandingMortgagePrincipalCents: number;
  /** Provenance of Box 2 — audit aid, not printed on the form. */
  box2Basis: OutstandingPrincipalBasis;
  /** Box 3 — Mortgage origination date, ISO YYYY-MM-DD. */
  box3MortgageOriginationDate: string;
  /**
   * Box 4 — Refund of overpaid interest: interest received AND reported in
   * an earlier year that was handed back during THIS one. Derived from
   * reversing ledger entries (a refunded card payment posts one), never
   * estimated. Zero means "no such reversal is on the ledger", not "unknown".
   */
  box4RefundOfOverpaidInterestCents: number;
  /**
   * Box 5 — Mortgage insurance premiums. Only reportable when
   * §163(h)(3)(E) applies. RangeMeridian does not collect MI premiums through
   * the note ledger, so this is zero.
   */
  box5MortgageInsurancePremiumCents: number;
  /**
   * Box 6 — Points paid on the purchase of a principal residence. RangeMeridian
   * records no points ledger event; zero means "none recorded".
   */
  box6PointsPaidCents: number;
  /** Box 7 — property securing the mortgage is the borrower's address. */
  box7PropertyAddressSameAsBorrower: boolean;
  /** Box 8 — address or description of the property securing the mortgage. */
  box8PropertyAddressOrDescription: string;
  /** Box 9 — only when more than one property secures the mortgage. */
  box9NumberOfMortgagedProperties: number | null;
  /** Box 10 — "Other". Free format, not reported to the IRS. */
  box10Other: string;
  /** Box 11 — acquisition date, only when acquired during the tax year. */
  box11MortgageAcquisitionDate: string | null;
}

/** Why a mortgage could not be reported truthfully. */
export type Form1098RefusalCode =
  | "BORROWER_NAME_MISSING"
  | "BORROWER_TIN_MISSING"
  | "BORROWER_TIN_PLACEHOLDER"
  | "BORROWER_ADDRESS_INCOMPLETE"
  | "MORTGAGE_ORIGINATION_DATE_MISSING"
  | "PROPERTY_SECURING_MORTGAGE_UNKNOWN"
  | "LEDGER_COVERAGE_INCOMPLETE"
  | "PRINCIPAL_DERIVATION_INCONSISTENT"
  | "REVERSAL_ORIGIN_UNRESOLVED"
  | "PRIOR_YEAR_NONPAYMENT_REVERSAL";

/**
 * A mortgage that WOULD require a 1098 but cannot be reported from the
 * data on hand. The reason is operator-facing and never contains a TIN.
 */
export interface Form1098Refusal {
  source: Form1098Source;
  noteRef: string;
  accountNumber: string;
  codes: Form1098RefusalCode[];
  /** One plain phrase per code: what is missing. */
  missing: string[];
  reason: string;
  /** Interest we did derive, if any — lets the UI rank refusals by impact. */
  derivedInterestCents: number | null;
}

/** Why a mortgage legitimately needs no 1098 (not a failure). */
export type Form1098ExclusionCode =
  | "BELOW_600_THRESHOLD"
  | "NO_INTEREST_RECEIVED"
  | "PAYER_NOT_AN_INDIVIDUAL";

export interface Form1098Exclusion {
  source: Form1098Source;
  noteRef: string;
  code: Form1098ExclusionCode;
  reason: string;
}

/**
 * One mortgage's raw inputs. Deliberately flat and DB-free so the
 * derivation below is a pure function that unit tests can drive from a
 * seeded ledger without a database.
 */
export interface Form1098Candidate {
  source: Form1098Source;
  /** `notes.id` or `acquired_notes.id`, as text: which record to open to fix it. */
  loanId?: string;
  noteRef: string;
  accountNumber: string;
  /** ISO YYYY-MM-DD, the date the MORTGAGE was originated (never acquired). */
  originationDate: string | null;
  /** ISO YYYY-MM-DD — when this org acquired the mortgage (acquired only). */
  acquisitionDate: string | null;
  /** ISO YYYY-MM-DD — first scheduled payment, when known. */
  firstScheduledPaymentDate: string | null;
  originalPrincipalCents: number;
  /** Live balance maintained by the servicing engine. */
  currentBalanceCents: number;
  borrowerName: string;
  borrowerAddress: PayerOrRecipientAddress;
  /** Ciphertext (or legacy plaintext) TIN, exactly as stored. */
  borrowerEncryptedTin: string | null;
  borrowerTinType: "SSN" | "EIN" | "ITIN" | null;
  /** Address of the property securing the mortgage, when a parcel is attached. */
  propertyAddress: PayerOrRecipientAddress | null;
  /** The linked parcel's identifiers: what Box 8 describes when it has no address. */
  propertyParcel?: { apn: string; county: string; state: string } | null;
  /**
   * ISO day this loan was entered in RangeMeridian. A loan that was here before the
   * year began has its whole year in the ledger. Absent = not known.
   */
  ledgerStartsOn?: string | null;
  /**
   * The installments the note itself counts as paid: every one due before
   * `nextDue`. Money for them that is not in the ledger was received before
   * the loan was entered here. Absent = not known.
   */
  installments?: {
    firstDue: string | null;
    dueDay: number;
    nextDue: string | null;
    amountCents: number;
    /** Installments due up to `through` were this much (a note modified after they were paid). */
    earlierAmounts?: Array<{ through: string; amountCents: number }>;
    interestOnly: boolean;
  } | null;
  /**
   * EVERY posted ledger entry for this mortgage, in any order — not just
   * the tax year's. Full history is required because Box 2 is derived by
   * rolling the current balance back over posted principal.
   */
  ledger: Form1098LedgerEntry[];
}

/**
 * What a negative ledger entry MEANS.
 *   • "refund"     — the borrower paid, and was later handed the money back.
 *                    The interest WAS received, then reimbursed. When the
 *                    reimbursement lands in a later year than the receipt,
 *                    the IRS wants it in Box 4, not netted out of Box 1.
 *   • "nonpayment" — the payment never cleared (ACH return, NSF). The
 *                    interest was never received at all.
 */
export type ReversalKind = "refund" | "nonpayment";

export interface Form1098ReversalRef {
  kind: ReversalKind;
  /**
   * ISO day of the payment being reversed, or null when the ledger cannot
   * say which payment this row reverses. Null is NOT "assume this year" —
   * it forces a refusal, because the box a reversal belongs in depends
   * entirely on when the original money was received.
   */
  originalDate: string | null;
}

export interface Form1098LedgerEntry {
  /** ISO YYYY-MM-DD. */
  date: string;
  principalCents: number;
  interestCents: number;
  /**
   * Set only on a reversing entry (negative amounts backing out an earlier
   * row). Absent/null on an ordinary payment.
   */
  reversal?: Form1098ReversalRef | null;
}

/** One loan's line on the lender's list: ready, missing something, or not needed. */
export interface Form1098LoanStatus {
  source: Form1098Source;
  loanId: string | null;
  noteRef: string;
  accountNumber: string;
  borrowerName: string;
  /** Last four digits only. Null when none is on file. */
  borrowerTaxIdMasked: string | null;
  status: "ready" | "missing" | "not_required";
  /** What is missing, one phrase each; empty unless status is "missing". */
  missing: string[];
  missingCodes: Form1098RefusalCode[];
  /** Why no form is needed; null unless status is "not_required". */
  notRequiredReason: string | null;
  box1Cents: number | null;
  box2Cents: number | null;
}

export interface Form1098BatchResult {
  /** Every loan considered, in a stable order. Carries no full tax id. */
  loans: Form1098LoanStatus[];
  taxYear: number;
  organizationId: number;
  formCount: number;
  totalInterestReceivedCents: number;
  forms: Form1098[];
  refusals: Form1098Refusal[];
  exclusions: Form1098Exclusion[];
  /** Base64 PDFs, one per form, aligned by accountNumber. */
  formPdfs: Array<{ accountNumber: string; noteRef: string; pdfBase64: string }>;
  transmittalPdfBase64: string;
  /** Pub 1220 FIRE text. Empty when the batch produced no forms. */
  fireFile: string;
  fireFileBytes: number;
  fireRecordCounts: { T: number; A: number; B: number; C: number; F: number };
  fireValidationErrors: string[];
  /** Why no FIRE file was built, when the organization has no TCC on file. */
  fireUnavailableReason: string | null;
}

// ─── Date helpers ─────────────────────────────────────────────────────────

/**
 * The calendar day an INSTANT fell on, in `tz` — never in the server's zone.
 *
 * Box 1 of a 1098 is the interest RECEIVED in a calendar year, and "received"
 * is a fact about the lender's local day. `payments.payment_date` is a
 * `timestamp`, so a borrower paying on 31 December at 16:00 Pacific is
 * 2025-01-01T00:00Z: `toISOString()` files that interest in the FOLLOWING tax
 * year — on a figure filed with the IRS and furnished to the borrower under
 * 26 U.S.C. §6050H. Every US zone is behind UTC, so the error is
 * one-directional: it always pushes interest forward a year, and it lands
 * precisely on the tax-motivated year-end payment.
 *
 * `tz` is the org's own `organizations.timezone` — an IANA name, the same field
 * the digest and the Pax scheduler already run on — so nothing here is invented.
 */
export function dayInZone(
  value: string | Date | null | undefined,
  tz: string,
): string | null {
  if (!value) return null;

  // AN ABSENT ZONE IS NOT UTC AND IS NOT THE SERVER'S — IT IS A BUG.
  // `Intl.DateTimeFormat` treats `timeZone: undefined` as the SYSTEM zone, which
  // is exactly the silent fallback this function exists to remove: a caller that
  // forgot the zone would get the old behaviour back and no signal. Throw, so a
  // missing zone is a loud failure at the call site instead of a quietly wrong
  // tax year. (A test calling this with one argument type-checked as an error
  // and PASSED at runtime for precisely this reason.)
  if (!tz) {
    throw new Error(
      "dayInZone requires an IANA time zone — an absent zone silently means the " +
        "server's, which is the defect this function replaces",
    );
  }

  // A bare `YYYY-MM-DD` has no time and no zone — it IS the recorded day, and
  // there is nothing here to convert. Reparsing it as an instant would be the
  // defect in miniature: `new Date("2025-12-31")` is midnight UTC, which in any
  // US zone is the 30th.
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : dayInZone(parsed, tz);
  }

  if (Number.isNaN(value.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const get = (t: string) => parts.find((part) => part.type === t)?.value;
  const y = get("year");
  const m = get("month");
  const d = get("day");
  return y && m && d ? `${y}-${m}-${d}` : null;
}

/**
 * The org's IANA zone, or UTC when the column is somehow empty.
 *
 * `organizations.timezone` carries a column default, so the fallback is a
 * belt-and-braces path rather than a routine one — but it is UTC and not a
 * guessed US zone, because inventing a lender's locale on a filed tax figure is
 * the same class of mistake as inventing a note's grace period.
 */
export async function resolveOrgTimeZone(orgId: number, tx: PrimaryDb = db): Promise<string> {
  const [row] = await tx
    .select({ timezone: organizations.timezone })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return typeof row?.timezone === "string" && row.timezone ? row.timezone : "UTC";
}

/**
 * Normalize a `date`-typed column to an ISO calendar day. ISO day strings
 * compare correctly with `<`/`>=`.
 *
 * A `date` column carries no time and no zone — it IS the recorded calendar day
 * — so the string branch has no timezone question to answer. THE DATE BRANCH
 * DOES, and this function cannot answer it: it has no zone to answer it in. It
 * used to, via `toISOString()`, and this header used to claim "no timezone drift
 * on year boundaries" — true of the string branch, false of the other one, which
 * is exactly how the claim survived being read. Instants now go through
 * `dayInZone`; the Date branch remains only for values that are zone-free by
 * construction.
 */
export function toIsoDay(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return value.toISOString().slice(0, 10);
  }
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed.slice(0, 10);
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().slice(0, 10);
}

function yearStartDay(taxYear: number): string {
  return `${taxYear}-01-01`;
}

function yearEndDay(taxYear: number): string {
  return `${taxYear}-12-31`;
}

/** Thrown when a form is asked for a year that is still running. */
/** What the lender reads when they ask for a year that is still running. */
export const taxYearNotEndedCopy = (taxYear: number): string =>
  `${taxYear} has not ended yet. A Form 1098 covers the whole year, so it can be prepared from January 1, ${taxYear + 1}.`;

export class TaxYearNotEndedError extends Error {
  constructor(readonly taxYear: number) {
    super(taxYearNotEndedCopy(taxYear));
    this.name = "TaxYearNotEndedError";
  }
}

/** A year ends when the LENDER's calendar says so (dayInZone). */
export async function assertTaxYearEnded(orgId: number, taxYear: number): Promise<void> {
  const today = dayInZone(clock.now(), await resolveOrgTimeZone(orgId));
  if (!today || today <= yearEndDay(taxYear)) throw new TaxYearNotEndedError(taxYear);
}

// ─── TIN helpers (never log, never surface) ───────────────────────────────

// decryptTin / isPlaceholderTin live in ./orgTaxIdentity — the one TIN
// authority shared with the 1099-NEC payer path.

// ─── Pure derivation ──────────────────────────────────────────────────────

interface PrincipalResolution {
  cents: number;
  basis: OutstandingPrincipalBasis;
}

/**
 * Does the ledger hold every payment received on this loan during the tax year?
 *
 * A loan imported part-way through its life arrives with the balance its
 * earlier payments left and no rows for them, so the year's interest and the
 * January 1 principal both read too low. What proves the year is whole:
 *   • the live balance plus every principal dollar recorded here is the
 *     original principal, so nothing was paid that is not recorded (an
 *     interest-only balance never moves, so there the money for its paid
 *     installments must be here too);
 *   • the loan was entered in RangeMeridian on or before January 1;
 *   • it was entered later, its payments began in an earlier year, and the
 *     ledger holds the money for every installment the note counts as paid
 *     since January 1. The same test covers a loan bought this year, from the
 *     day it was bought.
 */
function ledgerIsComplete(c: Form1098Candidate, taxYear: number): boolean {
  const start = yearStartDay(taxYear);
  const end = yearEndDay(taxYear);
  /** Money for the installments counted as paid since `since`; null when that cannot be told. */
  const holdsInstallmentsSince = (since: string | null): boolean | null => {
    const terms = c.installments;
    if (!terms || !terms.firstDue || !terms.nextDue) return null;
    const from = since ?? terms.firstDue;
    const amountOn = (due: string) => terms.earlierAmounts?.find((a) => due <= a.through)?.amountCents ?? terms.amountCents;
    const expected = installmentsBetween({ ...terms, since: from }).reduce((sum, due) => sum + amountOn(due), 0);
    const received = c.ledger
      .filter((e) => !e.reversal && e.date >= from)
      .reduce((sum, e) => sum + e.principalCents + e.interestCents, 0);
    return received >= expected;
  };

  if (c.acquisitionDate && c.acquisitionDate >= start && c.acquisitionDate <= end) {
    return holdsInstallmentsSince(c.acquisitionDate) ?? true;
  }
  const principalRecorded = c.ledger.reduce((sum, e) => sum + e.principalCents, 0);
  const balanceAddsUp = c.currentBalanceCents + principalRecorded === c.originalPrincipalCents;
  if (balanceAddsUp && (!c.installments?.interestOnly || holdsInstallmentsSince(null) !== false)) return true;
  if (c.ledgerStartsOn && c.ledgerStartsOn <= start) return true;
  const paymentsBeganThisYear =
    (c.originationDate !== null && c.originationDate >= start) ||
    (c.firstScheduledPaymentDate !== null && c.firstScheduledPaymentDate >= start);
  if (paymentsBeganThisYear) return false;
  if (c.ledgerStartsOn) return holdsInstallmentsSince(start) === true;
  // Entry day unknown: an entry from before the year shows the ledger was running.
  return c.ledger.some((e) => e.date < start);
}

/**
 * Derive Box 2 — outstanding mortgage principal — or refuse.
 *
 * Four cases, each anchored on a date the IRS instructions name explicitly:
 *
 *  1. Originated during the tax year  → principal at origination (exact).
 *  2. Acquired during the tax year    → balance on the acquisition date.
 *     The org's ledger begins at acquisition, so rolling the live balance
 *     back over every posted principal entry lands exactly there.
 *  3. Held from before the year, but no payment was scheduled or recorded
 *     before Jan 1 → the original principal is exact.
 *  4. Held all year with payments before Jan 1 → roll the live balance
 *     back over principal posted on/after Jan 1.
 *
 * All four are only true of a ledger that holds every payment they count, so
 * `ledgerIsComplete` is asked first and an incomplete one is REFUSED.
 */
function resolveOutstandingPrincipal(
  c: Form1098Candidate,
  taxYear: number,
): PrincipalResolution | { refusal: Form1098RefusalCode } {
  const start = yearStartDay(taxYear);
  const end = yearEndDay(taxYear);
  if (!ledgerIsComplete(c, taxYear)) return { refusal: "LEDGER_COVERAGE_INCOMPLETE" };
  const hasEntryBeforeYear = c.ledger.some((e) => e.date < start);

  const origination = c.originationDate;
  const acquisition = c.acquisitionDate;

  // Case 1 — originated during the tax year.
  if (origination && origination >= start && origination <= end) {
    return { cents: c.originalPrincipalCents, basis: "origination_during_year" };
  }

  // Case 2 — acquired during the tax year. Balance at acquisition = live
  // balance + every principal dollar posted since (the ledger starts at
  // acquisition for an acquired note).
  if (acquisition && acquisition >= start && acquisition <= end) {
    const principalSinceAcquisition = c.ledger
      .filter((e) => e.date >= acquisition)
      .reduce((s, e) => s + e.principalCents, 0);
    const cents = c.currentBalanceCents + principalSinceAcquisition;
    if (cents < 0) return { refusal: "PRINCIPAL_DERIVATION_INCONSISTENT" };
    return { cents, basis: "acquisition_during_year" };
  }

  // Case 3 — held from before the year, but nothing was due yet.
  if (c.firstScheduledPaymentDate && c.firstScheduledPaymentDate >= start && !hasEntryBeforeYear) {
    return { cents: c.originalPrincipalCents, basis: "no_principal_due_before_year" };
  }

  // Case 4 — held all year.
  const principalSinceYearStart = c.ledger
    .filter((e) => e.date >= start)
    .reduce((s, e) => s + e.principalCents, 0);
  const cents = c.currentBalanceCents + principalSinceYearStart;
  if (cents < 0) return { refusal: "PRINCIPAL_DERIVATION_INCONSISTENT" };
  return { cents, basis: "rolled_back_from_current_balance" };
}

/**
 * Box 8 for a parcel with no street address: the parcel number, county and
 * state, which is how raw land is identified. Null when they are not on file.
 */
function parcelDescription(p: Form1098Candidate["propertyParcel"]): string | null {
  const [apn, county, state] = [p?.apn, p?.county, p?.state].map((v) => (v ?? "").trim());
  if (!apn || !county || !state) return null;
  const where = /\b(county|parish|borough|city)\b/i.test(county) ? county : `${county} County`;
  return `APN ${apn}, ${where}, ${state}`;
}

/** Is an address complete enough for the Pub 1220 payee fields? */
function addressIsComplete(a: PayerOrRecipientAddress | null): boolean {
  return Boolean(a && a.line1?.trim() && a.city?.trim() && a.state?.trim() && a.zip?.trim());
}

function formatAddressOneLine(a: PayerOrRecipientAddress): string {
  const parts = [a.line1, a.city, a.state, a.zip].map((p) => (p ?? "").trim()).filter(Boolean);
  return parts.join(", ");
}

function sameAddress(a: PayerOrRecipientAddress, b: PayerOrRecipientAddress): boolean {
  const norm = (v: string | undefined) => (v ?? "").trim().toUpperCase().replace(/\s+/g, " ");
  return (
    norm(a.line1) === norm(b.line1) &&
    norm(a.city) === norm(b.city) &&
    norm(a.state) === norm(b.state) &&
    norm(a.zip).slice(0, 5) === norm(b.zip).slice(0, 5)
  );
}

export interface LenderIdentity {
  name: string;
  address: PayerOrRecipientAddress;
  phone: string;
  tin: string;
  tinType: "EIN" | "SSN" | "ITIN";
  /**
   * The org's own IRS Transmitter Control Code, when one is on file.
   * Only the FIRE build reads it (and refuses without it, N-G8); the
   * PDF and borrower-copy paths never transmit, so it stays optional
   * for the identity literals those paths construct.
   */
  tcc?: string | null;
}

export type Form1098Outcome =
  | { kind: "form"; form: Form1098 }
  | { kind: "refusal"; refusal: Form1098Refusal }
  | { kind: "excluded"; exclusion: Form1098Exclusion };

/** Box 1 + Box 4, and any refusal a reversing entry forces. */
export interface Form1098InterestBoxes {
  /** Box 1 — mortgage interest RECEIVED during the tax year. */
  box1Cents: number;
  /** Box 4 — reimbursement of interest received (and reported) in a PRIOR year. */
  box4Cents: number;
  /** Non-empty when a reversing entry cannot be placed truthfully. */
  refusalCodes: Form1098RefusalCode[];
}

/**
 * Split the year's ledger into Box 1 and Box 4.
 *
 * ── WHY THIS IS NOT JUST A SUM ────────────────────────────────────────────
 * It used to be: `interest = sum(signed interestCents in year)`, which is
 * right only while every negative row reverses a payment made in the SAME
 * year. A card refund issued in February for a payment made in December
 * reverses interest that last year's Form 1098 already reported to the IRS
 * under the borrower's TIN. Netting it into THIS year's Box 1 understates the
 * interest actually received this year and leaves Box 4 — the box the IRS
 * created for exactly this event — reading zero.
 *
 * The rules (Instructions for Form 1098, boxes 1 and 4):
 *   • ordinary payment in-year                → Box 1
 *   • reversal of a payment made in the SAME
 *     tax year                                → nets out of Box 1 (the money
 *                                               was never, on balance, received)
 *   • REFUND of interest received in a PRIOR
 *     year                                    → Box 4, Box 1 untouched
 *   • NONPAYMENT reversal (ACH return / NSF)
 *     of a PRIOR year's payment                → REFUSE. The interest was
 *                                               never received, so the PRIOR
 *                                               year's form is wrong and needs
 *                                               a corrected 1098; it is not a
 *                                               Box 4 reimbursement and it must
 *                                               not silently shrink this year.
 *   • reversal whose original cannot be dated  → REFUSE. There is no honest
 *                                               default; guessing the year is
 *                                               guessing the figure.
 *
 * PURE. Exported so the gate can drive it directly.
 */
export function deriveInterestBoxes(
  ledger: Form1098LedgerEntry[],
  taxYear: number,
): Form1098InterestBoxes {
  const start = yearStartDay(taxYear);
  const end = yearEndDay(taxYear);

  let box1Cents = 0;
  let box4Cents = 0;
  const codes = new Set<Form1098RefusalCode>();

  for (const e of ledger) {
    if (e.date < start || e.date > end) continue;

    const rev = e.reversal;
    if (!rev) {
      box1Cents += e.interestCents;
      continue;
    }

    // A reversing entry must be negative; a positive one is an incoherent
    // row we cannot place, not a payment to report.
    if (e.interestCents > 0) {
      codes.add("REVERSAL_ORIGIN_UNRESOLVED");
      continue;
    }

    const origin = rev.originalDate;
    if (!origin || origin > end) {
      codes.add("REVERSAL_ORIGIN_UNRESOLVED");
      continue;
    }

    if (origin >= start) {
      // Same tax year — net it out of Box 1.
      box1Cents += e.interestCents;
      continue;
    }

    if (rev.kind === "refund") {
      box4Cents += -e.interestCents;
      continue;
    }

    codes.add("PRIOR_YEAR_NONPAYMENT_REVERSAL");
  }

  return { box1Cents, box4Cents, refusalCodes: Array.from(codes) };
}

/**
 * Turn one candidate into a form, a refusal, or an exclusion. PURE — no
 * DB, no clock, no randomness. This is the function that enforces
 * "derived, never estimated".
 */
export function deriveForm1098(
  candidate: Form1098Candidate,
  lender: LenderIdentity,
  taxYear: number,
): Form1098Outcome {
  const start = yearStartDay(taxYear);
  const end = yearEndDay(taxYear);

  // ── Boxes 1 and 4, off the ledger. A refunded payment does not count as
  // interest received; see deriveInterestBoxes for which box it lands in.
  const boxes = deriveInterestBoxes(candidate.ledger, taxYear);
  const interestCents = boxes.box1Cents;
  const reimbursementCents = boxes.box4Cents;

  // ── Exclusions: no form is REQUIRED (this is not a failure). ──────────
  //
  // Safe to test BEFORE the reversal refusals: a reversing entry can only
  // ever REDUCE Box 1, so a figure computed while ignoring an unplaceable
  // reversal is an upper bound. If even the upper bound is under threshold,
  // the true figure is too, and no form is required either way.
  //
  // A reimbursement of $600+ is separately reportable (Instructions for Form
  // 1098, box 4), so it can require a form on its own.
  //
  // Not safe when the ledger is missing payments: the figure is then a LOWER
  // bound, and "below $600" would be a guess. That is refused further down.
  const originatedAfterYear = candidate.originationDate !== null && candidate.originationDate > end;
  const figuresAreWhole = originatedAfterYear || ledgerIsComplete(candidate, taxYear);
  if (figuresAreWhole && interestCents <= 0 && reimbursementCents <= 0) {
    return {
      kind: "excluded",
      exclusion: {
        source: candidate.source,
        noteRef: candidate.noteRef,
        code: "NO_INTEREST_RECEIVED",
        reason: `No mortgage interest was received on ${candidate.noteRef} during ${taxYear} — no Form 1098 is required.`,
      },
    };
  }
  if (
    figuresAreWhole &&
    interestCents < FORM_1098_THRESHOLD_CENTS &&
    reimbursementCents < FORM_1098_THRESHOLD_CENTS
  ) {
    return {
      kind: "excluded",
      exclusion: {
        source: candidate.source,
        noteRef: candidate.noteRef,
        code: "BELOW_600_THRESHOLD",
        reason:
          `Mortgage interest received on ${candidate.noteRef} in ${taxYear} was ` +
          `$${(interestCents / 100).toFixed(2)}, below the $600 Form 1098 filing threshold.` +
          (reimbursementCents > 0
            ? ` A $${(reimbursementCents / 100).toFixed(2)} reimbursement of prior-year interest was also below the threshold.`
            : ""),
      },
    };
  }
  // Form 1098 is not required for interest received from a corporation,
  // partnership, trust, estate, association or company other than a sole
  // proprietor. An EIN-type payer is such an entity.
  if (candidate.borrowerTinType === "EIN") {
    return {
      kind: "excluded",
      exclusion: {
        source: candidate.source,
        noteRef: candidate.noteRef,
        code: "PAYER_NOT_AN_INDIVIDUAL",
        reason:
          `The payer on ${candidate.noteRef} is an entity (EIN), not an individual — ` +
          `Form 1098 is not required for interest received from a corporation, ` +
          `partnership, trust, estate, association or company.`,
      },
    };
  }

  // ── Refusal checks: a form IS required but cannot be filled truthfully.
  // A reversing entry we could not place comes first — it means the money
  // figures themselves are in doubt, which is the worst kind of wrong form.
  const codes: Form1098RefusalCode[] = [...boxes.refusalCodes];

  if (!candidate.borrowerName.trim()) codes.push("BORROWER_NAME_MISSING");

  let borrowerTin = "";
  if (!candidate.borrowerEncryptedTin) {
    codes.push("BORROWER_TIN_MISSING");
  } else {
    borrowerTin = decryptTin(candidate.borrowerEncryptedTin);
    if (!borrowerTin) codes.push("BORROWER_TIN_MISSING");
    else if (isPlaceholderTin(borrowerTin)) codes.push("BORROWER_TIN_PLACEHOLDER");
  }

  if (!addressIsComplete(candidate.borrowerAddress)) {
    codes.push("BORROWER_ADDRESS_INCOMPLETE");
  }

  if (!candidate.originationDate) codes.push("MORTGAGE_ORIGINATION_DATE_MISSING");

  // Box 7/8 — the property securing the mortgage must be identified by its own
  // record: a complete address, or the parcel's number, county and state. No
  // linked property used to read as "same as the borrower's address", which
  // reported raw land as the borrower's home.
  const propertyAddress = candidate.propertyAddress;
  const propertyHasAddress = propertyAddress !== null && addressIsComplete(propertyAddress);
  const propertyDescription =
    propertyHasAddress ? formatAddressOneLine(propertyAddress) : parcelDescription(candidate.propertyParcel);
  if (!propertyDescription) codes.push("PROPERTY_SECURING_MORTGAGE_UNKNOWN");

  const refuse = (): Form1098Outcome => ({
    kind: "refusal",
    refusal: {
      source: candidate.source,
      noteRef: candidate.noteRef,
      accountNumber: candidate.accountNumber,
      codes,
      missing: codes.map((c) => refusalExplanation(c, taxYear)),
      derivedInterestCents: interestCents,
      reason: refusalReason(candidate, codes, taxYear, interestCents),
    },
  });

  // Box 2 last, so its refusal reason joins any already collected. Returning
  // inside this branch also narrows `principal` for the rest of the function
  // without a cast.
  const principal = resolveOutstandingPrincipal(candidate, taxYear);
  if ("refusal" in principal) {
    codes.push(principal.refusal);
    return refuse();
  }
  if (codes.length > 0) return refuse();

  const borrowerAddress = candidate.borrowerAddress;
  const propertySameAsBorrower = propertyHasAddress && sameAddress(propertyAddress, borrowerAddress);

  const acquisition = candidate.acquisitionDate;
  const acquiredThisYear = Boolean(acquisition && acquisition >= start && acquisition <= end);

  return {
    kind: "form",
    form: {
      taxYear,
      source: candidate.source,
      noteRef: candidate.noteRef,
      accountNumber: candidate.accountNumber,

      lenderName: lender.name,
      lenderAddress: lender.address,
      lenderPhone: lender.phone,
      lenderTin: lender.tin,
      lenderTinType: lender.tinType,

      borrowerName: candidate.borrowerName.trim(),
      borrowerAddress,
      borrowerTin,
      // Absent an explicit type, an individual payer's TIN is an SSN. The
      // EIN case has already been excluded above.
      borrowerTinType: candidate.borrowerTinType ?? "SSN",

      // Never negative: same-year reversals can in principle outweigh the
      // year's receipts, and a negative Box 1 is not a figure the form can
      // carry. Reaching here at all means Box 4 required the form.
      box1MortgageInterestReceivedCents: Math.max(0, interestCents),
      box2OutstandingMortgagePrincipalCents: principal.cents,
      box2Basis: principal.basis,
      // Non-null: MORTGAGE_ORIGINATION_DATE_MISSING would have refused.
      box3MortgageOriginationDate: candidate.originationDate ?? "",
      box4RefundOfOverpaidInterestCents: reimbursementCents,
      box5MortgageInsurancePremiumCents: 0,
      box6PointsPaidCents: 0,
      box7PropertyAddressSameAsBorrower: propertySameAsBorrower,
      box8PropertyAddressOrDescription: propertySameAsBorrower ? "" : (propertyDescription ?? ""),
      // RangeMeridian models exactly one parcel per note, so "more than one
      // property secures this mortgage" is never true. Pub 1220 requires
      // blanks (not zeros) when fewer than two.
      box9NumberOfMortgagedProperties: null,
      box10Other: "",
      box11MortgageAcquisitionDate: acquiredThisYear ? acquisition : null,
    },
  };
}

function refusalExplanation(code: Form1098RefusalCode, taxYear: number): string {
  const explain: Record<Form1098RefusalCode, string> = {
    BORROWER_NAME_MISSING: "the borrower's name is missing",
    BORROWER_TIN_MISSING: "the borrower has no taxpayer identification number on file (collect a Form W-9)",
    BORROWER_TIN_PLACEHOLDER:
      "the borrower's taxpayer identification number on file is a placeholder, not a real TIN (collect a Form W-9)",
    BORROWER_ADDRESS_INCOMPLETE:
      "the borrower's mailing address is incomplete (street, city, state and ZIP are all required)",
    MORTGAGE_ORIGINATION_DATE_MISSING:
      "the mortgage origination date required by Box 3 is not recorded",
    PROPERTY_SECURING_MORTGAGE_UNKNOWN:
      "the property securing the mortgage cannot be identified for Box 7/8 — link the loan to its parcel, and give the parcel a complete address or its APN, county and state",
    LEDGER_COVERAGE_INCOMPLETE:
      `payments made before this loan was entered in RangeMeridian are not recorded here, so the interest received in ${taxYear} (Box 1) and the outstanding principal (Box 2) cannot be derived`,
    PRINCIPAL_DERIVATION_INCONSISTENT:
      "rolling the current balance back over posted principal produced a negative outstanding principal, so the ledger and the stored balance disagree",
    REVERSAL_ORIGIN_UNRESOLVED:
      "the ledger contains a reversing entry (a refund or a returned payment) that cannot be matched to the payment it reverses, so we cannot tell whether it belongs in Box 1 or Box 4 — link the reversal to its original payment",
    PRIOR_YEAR_NONPAYMENT_REVERSAL:
      `the ledger contains a returned/bounced payment posted in ${taxYear} that reverses a payment received in an EARLIER year — that interest was never actually received, so the earlier year's Form 1098 needs a CORRECTED filing rather than a silent reduction of this year's Box 1`,
  };
  return explain[code];
}

function refusalReason(
  candidate: Form1098Candidate,
  codes: Form1098RefusalCode[],
  taxYear: number,
  interestCents: number,
): string {
  const reasons = codes.map((c) => refusalExplanation(c, taxYear));
  const joined =
    reasons.length === 1
      ? reasons[0]
      : `${reasons.slice(0, -1).join("; ")}; and ${reasons[reasons.length - 1]}`;
  return (
    `Form 1098 REFUSED for ${candidate.noteRef} (${taxYear}): ` +
    (codes.includes("LEDGER_COVERAGE_INCOMPLETE")
      ? `$${(interestCents / 100).toFixed(2)} of mortgage interest is recorded here, `
      : `$${(interestCents / 100).toFixed(2)} of mortgage interest was received, so a form is required, `) +
    `but ${joined}. No form was produced — a wrong Form 1098 is worse than a missing one.`
  );
}

/**
 * Derive a whole batch. De-dupes by (source, noteRef) so a candidate list
 * containing the same mortgage twice cannot produce two forms or
 * double-count interest — the idempotency guarantee at the derivation
 * layer.
 */
export function derive1098Batch(
  candidates: Form1098Candidate[],
  lender: LenderIdentity,
  taxYear: number,
): {
  forms: Form1098[];
  refusals: Form1098Refusal[];
  exclusions: Form1098Exclusion[];
} {
  const seen = new Set<string>();
  const forms: Form1098[] = [];
  const refusals: Form1098Refusal[] = [];
  const exclusions: Form1098Exclusion[] = [];

  for (const c of candidates) {
    const key = `${c.source}::${c.noteRef}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const outcome = deriveForm1098(c, lender, taxYear);
    if (outcome.kind === "form") forms.push(outcome.form);
    else if (outcome.kind === "refusal") refusals.push(outcome.refusal);
    else exclusions.push(outcome.exclusion);
  }

  // Stable ordering so regeneration is byte-identical.
  forms.sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
  refusals.sort((a, b) => a.accountNumber.localeCompare(b.accountNumber));
  exclusions.sort((a, b) => a.noteRef.localeCompare(b.noteRef));

  return { forms, refusals, exclusions };
}

// ─── PDF rendering ────────────────────────────────────────────────────────

function money(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/**
 * Render one Form 1098 as a single-page PDF. This is a substitute
 * statement for the borrower (Copy B) — RangeMeridian does not print the
 * scannable red-ink Copy A, which must come from an IRS-approved vendor.
 */
export function render1098Pdf(f: Form1098): Buffer {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.5;
  let y = margin;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text("Form 1098 — Mortgage Interest Statement", margin, y + 0.2);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text(`Tax Year: ${f.taxYear}`, 7.0, y + 0.2, { align: "right" });
  y += 0.55;

  doc.setFontSize(9);
  doc.setFont("helvetica", "bold");
  doc.text("RECIPIENT'S/LENDER'S name and address", margin, y);
  doc.setFont("helvetica", "normal");
  doc.text(f.lenderName, margin, y + 0.18);
  doc.text(f.lenderAddress.line1, margin, y + 0.34);
  doc.text(
    `${f.lenderAddress.city}, ${f.lenderAddress.state} ${f.lenderAddress.zip}`,
    margin,
    y + 0.5,
  );
  if (f.lenderPhone) doc.text(`Phone: ${f.lenderPhone}`, margin, y + 0.66);
  doc.text(`RECIPIENT'S TIN: ${f.lenderTin}`, margin, y + 0.82);

  doc.setFont("helvetica", "bold");
  doc.text("PAYER'S/BORROWER'S name and address", 4.3, y);
  doc.setFont("helvetica", "normal");
  doc.text(f.borrowerName, 4.3, y + 0.18);
  doc.text(f.borrowerAddress.line1, 4.3, y + 0.34);
  doc.text(
    `${f.borrowerAddress.city}, ${f.borrowerAddress.state} ${f.borrowerAddress.zip}`,
    4.3,
    y + 0.5,
  );
  doc.text(`PAYER'S TIN: ${f.borrowerTin}`, 4.3, y + 0.82);
  y += 1.15;

  doc.text(`Account number: ${f.accountNumber}`, margin, y);
  y += 0.32;

  const boxes: Array<[string, string]> = [
    ["1. Mortgage interest received from payer(s)/borrower(s)", money(f.box1MortgageInterestReceivedCents)],
    ["2. Outstanding mortgage principal", money(f.box2OutstandingMortgagePrincipalCents)],
    ["3. Mortgage origination date", f.box3MortgageOriginationDate],
    ["4. Refund of overpaid interest", money(f.box4RefundOfOverpaidInterestCents)],
    ["5. Mortgage insurance premiums", money(f.box5MortgageInsurancePremiumCents)],
    ["6. Points paid on purchase of principal residence", money(f.box6PointsPaidCents)],
    [
      "7. Address of property securing mortgage is same as PAYER'S/BORROWER'S address",
      f.box7PropertyAddressSameAsBorrower ? "Yes" : "No",
    ],
    [
      "8. Address or description of property securing mortgage",
      f.box8PropertyAddressOrDescription || "(same as borrower's address)",
    ],
    [
      "9. Number of properties securing the mortgage",
      f.box9NumberOfMortgagedProperties === null
        ? "—"
        : String(f.box9NumberOfMortgagedProperties),
    ],
    ["10. Other", f.box10Other || "—"],
    ["11. Mortgage acquisition date", f.box11MortgageAcquisitionDate ?? "—"],
  ];

  doc.setFontSize(9);
  for (const [label, value] of boxes) {
    const wrapped = doc.splitTextToSize(label, 5.2) as string[];
    doc.text(wrapped, margin, y);
    doc.text(value, 7.0, y, { align: "right" });
    y += 0.18 * Math.max(1, wrapped.length);
  }

  y += 0.25;
  doc.setFontSize(8);
  doc.setTextColor(80, 80, 80);
  const footer = doc.splitTextToSize(
    "This is a substitute Form 1098 furnished to the borrower. The information in boxes 1 " +
      "through 11 is being reported to the Internal Revenue Service. Figures are derived from " +
      "posted ledger entries for the tax year shown.",
    6.5,
  ) as string[];
  doc.text(footer, margin, y);

  return Buffer.from(doc.output("arraybuffer") as ArrayBuffer);
}

/**
 * Render the Form 1096 annual summary + transmittal for a 1098 batch.
 * Box 5 on a 1096 transmitting Forms 1098 carries the total of Box 1
 * (mortgage interest received) across the batch.
 */
export function render1096For1098Pdf(forms: Form1098[], taxYear: number): Buffer {
  const doc = new jsPDF({ unit: "in", format: "letter" });
  const margin = 0.5;
  let y = margin;

  doc.setFont("helvetica", "bold");
  doc.setFontSize(17);
  doc.text("Form 1096 — Annual Summary and Transmittal", margin, y + 0.25);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text(`Tax Year: ${taxYear}`, 7.0, y + 0.25, { align: "right" });
  y += 0.7;

  const first = forms[0];
  if (first) {
    doc.setFont("helvetica", "bold");
    doc.text("Filer", margin, y);
    doc.setFont("helvetica", "normal");
    doc.text(first.lenderName, margin, y + 0.18);
    doc.text(first.lenderAddress.line1, margin, y + 0.34);
    doc.text(
      `${first.lenderAddress.city}, ${first.lenderAddress.state} ${first.lenderAddress.zip}`,
      margin,
      y + 0.5,
    );
    doc.text(`Federal TIN: ${first.lenderTin}`, margin, y + 0.66);
    y += 1.0;
  }

  const totalInterest = forms.reduce((s, f) => s + f.box1MortgageInterestReceivedCents, 0);

  const rows: Array<[string, string]> = [
    ["Box 3. Total number of forms", String(forms.length)],
    ["Box 4. Federal income tax withheld", money(0)],
    ["Box 5. Total amount reported (Box 1 of Forms 1098)", money(totalInterest)],
    ["Form being transmitted", "1098"],
  ];
  for (const [label, value] of rows) {
    doc.setFont("helvetica", "bold");
    doc.text(label, margin, y);
    doc.setFont("helvetica", "normal");
    doc.text(value, 7.0, y, { align: "right" });
    y += 0.26;
  }

  y += 0.2;
  doc.setFontSize(8);
  doc.setTextColor(80, 80, 80);
  doc.text(
    "Generated by RangeMeridian. For paper filing, Copy A must be printed on IRS-approved scannable forms.",
    margin,
    y,
  );

  return Buffer.from(doc.output("arraybuffer") as ArrayBuffer);
}

// ─── FIRE (Pub 1220) assembly ─────────────────────────────────────────────

/**
 * Build the Pub 1220 FIRE file for a 1098 batch.
 *
 * The record layout lives in `irsFireFormat.ts` and was verified
 * field-by-field against IRS Publication 1220 (Rev. 5-2026): Type of
 * Return "3", Amount Codes 1/2/3/4/6, and the Form 1098 payee-record tail
 * at positions 544-750.
 *
 * The transmitter record names the LENDER as transmitter (their name,
 * their TIN), so the Transmitter Control Code must be the
 * ORGANIZATION's own TCC, supplied by the caller from the org's tax
 * identity. There is no platform TCC and no placeholder: without an
 * org TCC on file this refuses (TaxIdentityError,
 * TRANSMITTER_TCC_MISSING) and builds nothing (N-G8). An empty batch
 * builds nothing either way and still returns null.
 */
export function build1098FireFile(
  forms: Form1098[],
  taxYear: number,
  orgTcc: string | null | undefined,
): FireFileResult | null {
  const first = forms[0];
  if (!first) return null;

  const tcc = usableOrgTcc(orgTcc);
  if (!tcc) {
    throw new TaxIdentityError(
      "TRANSMITTER_TCC_MISSING",
      "No Transmitter Control Code (TCC) is on file for this organization — a FIRE file names the organization as its own transmitter under its own TCC, and RangeMeridian does not lend a platform TCC or emit a placeholder. Capture the organization's IRS TCC in its tax identity before generating a FIRE file.",
    );
  }

  const transmitter: TransmitterRecord = {
    taxYear,
    tcc,
    transmitterTin: first.lenderTin,
    transmitterName: first.lenderName,
    transmitterAddress: first.lenderAddress.line1,
    city: first.lenderAddress.city,
    state: first.lenderAddress.state,
    zip: first.lenderAddress.zip,
    contactName: first.lenderName,
    contactPhone: first.lenderPhone,
    contactEmail: process.env.IRS_CONTACT_EMAIL ?? "",
    testIndicator: process.env.IRS_FIRE_TEST === "true" ? "T" : " ",
  };

  const issuer: Omit<IssuerRecord, "returnType" | "amountCodes"> = {
    taxYear,
    payerTin: first.lenderTin,
    nameControl: nameControlFor(first.lenderName),
    payerName: first.lenderName,
    payerAddress: first.lenderAddress.line1,
    payerCity: first.lenderAddress.city,
    payerState: first.lenderAddress.state,
    payerZip: first.lenderAddress.zip,
    payerPhone: first.lenderPhone,
  };

  const payees: Payee1098Record[] = forms.map((f) => ({
    taxYear,
    mortgageInterestReceivedCents: f.box1MortgageInterestReceivedCents,
    outstandingMortgagePrincipalCents: f.box2OutstandingMortgagePrincipalCents,
    refundOfOverpaidInterestCents: f.box4RefundOfOverpaidInterestCents,
    pointsPaidCents: f.box6PointsPaidCents,
    mortgageInsurancePremiumCents: f.box5MortgageInsurancePremiumCents,
    mortgageOriginationDate: f.box3MortgageOriginationDate,
    propertySecuringMortgageIsBorrowerAddress: f.box7PropertyAddressSameAsBorrower,
    propertyAddressOrDescription: f.box8PropertyAddressOrDescription,
    numberOfMortgagedProperties: f.box9NumberOfMortgagedProperties ?? undefined,
    mortgageAcquisitionDate: f.box11MortgageAcquisitionDate,
    recipientTin: f.borrowerTin,
    recipientTinType: f.borrowerTinType,
    accountNumber: f.accountNumber,
    recipientName: f.borrowerName,
    recipientAddress: f.borrowerAddress.line1,
    recipientCity: f.borrowerAddress.city,
    recipientState: f.borrowerAddress.state,
    recipientZip: f.borrowerAddress.zip,
    nameControl: nameControlFor(surnameOf(f.borrowerName)),
  }));

  return buildFire1098File({ transmitter, issuer, payees });
}

/** Pub 1220 name control is built from the payee's SURNAME. */
function surnameOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? parts[parts.length - 1]! : name;
}

// ─── Lender (issuer) identity ─────────────────────────────────────────────

/**
 * Resolve the filer's identity from the org row. Mirrors the 1099 path's
 * contract: missing identity throws TaxIdentityError so the whole batch
 * fails loudly rather than emitting forms with placeholder identifiers.
 */
export async function resolveLenderIdentity(orgId: number): Promise<LenderIdentity> {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
  if (!org) {
    throw new TaxIdentityError(
      "PAYER_NAME_MISSING",
      `Organization ${orgId} not found — cannot issue Forms 1098.`,
      { orgId },
    );
  }
  // One resolver for the org's own tax identity (shared with 1099-NEC).
  // The 1098 path refuses on name / TIN only; address completeness is not
  // gated here (unchanged behaviour).
  const id = resolveOrgTaxIdentity(org);
  if (!id.name) {
    throw new TaxIdentityError(
      "PAYER_NAME_MISSING",
      `Organization ${orgId} has no legal entity name — required on Form 1098 as RECIPIENT'S/LENDER'S name.`,
      { orgId },
    );
  }
  if (id.problems.includes("TIN_MISSING")) {
    throw new TaxIdentityError(
      "PAYER_EIN_MISSING",
      `Organization ${orgId} has no EIN on file — required on Form 1098 as RECIPIENT'S TIN.`,
      { orgId },
    );
  }
  if (id.problems.includes("TIN_PLACEHOLDER")) {
    throw new TaxIdentityError(
      "PAYER_EIN_MISSING",
      `Organization ${orgId} has a placeholder EIN on file — capture the real EIN before issuing Forms 1098.`,
      { orgId },
    );
  }

  return {
    name: id.name,
    address: id.address,
    phone: id.phone,
    tin: id.tin,
    tinType: id.tinType,
    tcc: id.tcc,
  };
}

// ─── Candidate collection (DB reads) ──────────────────────────────────────

function normalizeTinType(v: string | null | undefined): "SSN" | "EIN" | "ITIN" | null {
  return v === "SSN" || v === "EIN" || v === "ITIN" ? v : null;
}

function centsFromNumeric(v: string | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** The `note_payments` columns the 1098 ledger is built from. */
export interface AcquiredLedgerRow {
  id: string;
  noteId: string;
  paymentDate: string | Date | null;
  principalCents: number;
  interestCents: number;
  paymentType: string;
  originalPaymentId: string | null;
}

/**
 * `note_payments` rows → 1098 ledger entries, keyed by note.
 *
 * PURE, and exported so the gate can drive the REAL mapping over seeded rows
 * instead of re-implementing it (a rule the product computes independently
 * from the rule the test checks is not a rule).
 *
 * An NSF reversal backs out a payment that never cleared. WHICH YEAR that
 * payment landed in decides whether it nets out of Box 1 or invalidates an
 * already-filed prior-year form, so the original's date is carried across.
 */
export function toAcquiredLedgerEntries(
  rows: AcquiredLedgerRow[],
): Map<string, Form1098LedgerEntry[]> {
  const dayByPaymentId = new Map<string, string>();
  for (const l of rows) {
    const day = toIsoDay(l.paymentDate);
    if (day) dayByPaymentId.set(l.id, day);
  }

  const ledgerByNote = new Map<string, Form1098LedgerEntry[]>();
  for (const l of rows) {
    const day = toIsoDay(l.paymentDate);
    if (!day) continue;
    const list = ledgerByNote.get(l.noteId) ?? [];
    list.push({
      date: day,
      principalCents: l.principalCents,
      interestCents: l.interestCents,
      reversal:
        l.paymentType === "nsf_reversal"
          ? {
              kind: "nonpayment",
              originalDate: l.originalPaymentId
                ? (dayByPaymentId.get(l.originalPaymentId) ?? null)
                : null,
            }
          : null,
    });
    ledgerByNote.set(l.noteId, list);
  }
  return ledgerByNote;
}

/** The `payments` columns the 1098 ledger is built from. */
export interface OriginatedLedgerRow {
  noteId: number;
  paymentDate: string | Date | null;
  principalAmount: string | null;
  interestAmount: string | null;
  transactionId: string | null;
  status: string;
}

/**
 * `payments` rows → 1098 ledger entries, keyed by note. PURE, and exported
 * for the same reason as its acquired twin.
 *
 * Posts only `completed` rows, and drops a reversal whose original is NOT
 * itself posted — see collectOriginatedCandidates for why that second rule
 * is what keeps an ACH return from subtracting the same interest twice.
 */
/**
 * @param orgTimeZone  The org's IANA zone. Originated payments are INSTANTS
 *                     (`payments.payment_date` is a `timestamp`), so which day
 *                     one lands on is a question about a zone — and answering it
 *                     with the server's was the defect. The acquired ledger
 *                     needs no equivalent: `note_payments.payment_date` is a
 *                     `date`, already the recorded calendar day. That asymmetry
 *                     is why one lender's batch could file two different year
 *                     conventions in a single submission.
 */
export function toOriginatedLedgerEntries(
  rows: OriginatedLedgerRow[],
  orgTimeZone: string,
): Map<number, Form1098LedgerEntry[]> {
  interface PostedRowFacts {
    day: string;
    posted: boolean;
  }
  const rowByTransactionId = new Map<string, PostedRowFacts>();
  for (const l of rows) {
    const day = dayInZone(l.paymentDate, orgTimeZone);
    if (!day || !l.transactionId) continue;
    rowByTransactionId.set(l.transactionId, { day, posted: l.status === "completed" });
  }

  const ledgerByNote = new Map<number, Form1098LedgerEntry[]>();
  for (const l of rows) {
    if (l.status !== "completed") continue;
    const day = dayInZone(l.paymentDate, orgTimeZone);
    if (!day) continue;

    const link = parseReversalTransactionId(l.transactionId);
    let reversal: Form1098ReversalRef | null = null;
    if (link) {
      const original = rowByTransactionId.get(link.originalTransactionId);
      // The row it reverses was itself struck from the ledger (ACH return):
      // its interest never entered the sum, so backing it out again would
      // subtract it twice.
      if (original && !original.posted) continue;
      reversal = { kind: link.kind, originalDate: original?.day ?? null };
    }

    const list = ledgerByNote.get(l.noteId) ?? [];
    // Round each row to cents before summing — never sum floats then round.
    list.push({
      date: day,
      principalCents: centsFromNumeric(l.principalAmount),
      interestCents: centsFromNumeric(l.interestAmount),
      reversal,
    });
    ledgerByNote.set(l.noteId, list);
  }
  return ledgerByNote;
}

/**
 * The monthly installments that fell due on or after `since` and before
 * `nextDue`: the ones a note counts as paid. None when either end is unknown.
 */
function installmentsBetween(input: {
  firstDue: string | null;
  dueDay: number;
  since: string | null;
  nextDue: string | null;
}): string[] {
  const { firstDue, dueDay, since, nextDue } = input;
  if (!firstDue || !since || !nextDue) return [];
  const from = firstDue > since ? firstDue : since;
  const dues: string[] = [];
  // Months counted from year 0, so December steps into January by itself.
  for (let m = Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7)) - 1; ; m++) {
    const [year, month] = [Math.floor(m / 12), (m % 12) + 1];
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const due = `${year}-${String(month).padStart(2, "0")}-${String(Math.min(dueDay, lastDay)).padStart(2, "0")}`;
    if (due >= nextDue) return dues;
    if (due >= from) dues.push(due);
  }
}

/** A payment no larger than the month's interest: the balance never moves. */
function isInterestOnly(note: { originalPrincipal: string; interestRate: string; monthlyPayment: string }): boolean {
  const monthInterest = monthlyInterestCents(
    centsFromNumeric(note.originalPrincipal),
    Math.round(Number(note.interestRate) * 100),
  );
  return centsFromNumeric(note.monthlyPayment) <= monthInterest;
}

/**
 * Candidates from ACQUIRED notes: `acquired_notes` + the `note_payments`
 * ledger (integer cents, with NSF reversals posting negative).
 */
export async function collectAcquiredCandidates(
  orgId: number,
): Promise<Form1098Candidate[]> {
  const sampleParcels = await samplePropertyIds(orgId);
  const rows = (
    await db
      .select()
      .from(acquiredNotes)
      .where(eq(acquiredNotes.organizationId, orgId))
  ).filter((r) => !onSampleParcel(r, sampleParcels));
  if (rows.length === 0) return [];

  const noteIds = rows.map((r) => r.id);
  const ledgerRows = await db
    .select({
      id: notePayments.id,
      noteId: notePayments.noteId,
      paymentDate: notePayments.paymentDate,
      principalCents: notePayments.principalCents,
      interestCents: notePayments.interestCents,
      paymentType: notePayments.paymentType,
      originalPaymentId: notePayments.originalPaymentId,
    })
    .from(notePayments)
    .where(inArray(notePayments.noteId, noteIds));

  const ledgerByNote = toAcquiredLedgerEntries(ledgerRows);
  // A modification restarts the schedule at its new due date and amount. The
  // installments before it still count, at what they were.
  const modified = await schedulesBeforeModification(db, orgId, noteIds);
  const orgTimeZone = await resolveOrgTimeZone(orgId);

  const propertyIds = rows.map((r) => r.propertyId).filter((id): id is number => id !== null);
  const propertyById = await loadProperties(propertyIds);

  return rows.map((r): Form1098Candidate => ({
    source: "acquired",
    loanId: r.id,
    noteRef: `ANOTE-${r.noteNumber}`,
    accountNumber: `ANOTE-${r.noteNumber}`.slice(0, 20),
    originationDate: toIsoDay(r.originationDate),
    acquisitionDate: toIsoDay(r.acquisitionDate),
    firstScheduledPaymentDate: null,
    originalPrincipalCents: r.originalPrincipalCents,
    currentBalanceCents: r.currentBalanceCents,
    borrowerName: r.payerName ?? "",
    borrowerAddress: {
      line1: r.payerAddress?.line1 || "",
      line2: r.payerAddress?.line2,
      city: r.payerAddress?.city || "",
      state: r.payerAddress?.state || "",
      zip: r.payerAddress?.zip || "",
      country: r.payerAddress?.country,
    },
    borrowerEncryptedTin: r.payerEncryptedTin,
    borrowerTinType: normalizeTinType(r.payerTinType),
    propertyAddress: r.propertyId ? (propertyById.get(r.propertyId)?.address ?? null) : null,
    propertyParcel: r.propertyId ? (propertyById.get(r.propertyId)?.parcel ?? null) : null,
    ledgerStartsOn: dayInZone(r.createdAt, orgTimeZone),
    installments: {
      firstDue: toIsoDay(modified.get(r.id)?.firstPaymentDate === undefined ? r.firstPaymentDate : modified.get(r.id)?.firstPaymentDate) ?? toIsoDay(r.originationDate),
      dueDay: r.paymentDueDay,
      nextDue: toIsoDay(r.nextPaymentDate),
      // The ledger compared with this counts principal and interest only.
      amountCents: principalAndInterestCents(r),
      earlierAmounts: modified.get(r.id)?.earlierAmounts,
      interestOnly: principalAndInterestCents(r) <= monthlyInterestCents(r.originalPrincipalCents, r.interestRateBps),
    },
    ledger: ledgerByNote.get(r.id) ?? [],
  }));
}

/**
 * Candidates from ORIGINATED notes: `notes` + the `payments` ledger.
 * Only COMPLETED payments are posted entries — pending/failed/refunded
 * rows are not money received and must not appear on a tax form.
 *
 * ── WHY THE QUERY READS EVERY STATUS ──────────────────────────────────────
 * It still POSTS only completed rows. It has to READ the others because a
 * reversing row is only meaningful next to the row it reverses:
 *
 *   • card refund  — the original stays `completed` (it really happened) and
 *     the reversal is a second completed row with negative amounts. Both post;
 *     they net, or the refund lands in Box 4 when it crosses a year boundary.
 *   • ACH return   — achAutopay.ts flips the ORIGINAL to `failed` and appends
 *     a negative reversal. The original therefore never enters the sum, so
 *     posting the reversal too would subtract the same interest a SECOND time
 *     and understate Box 1 by the full amount of the returned payment. The
 *     reversal is skipped whenever the row it reverses is not itself posted.
 */
export async function collectOriginatedCandidates(
  orgId: number,
  onlyNoteIds?: number[],
): Promise<Form1098Candidate[]> {
  // Never the "Try with sample data" book: nobody paid interest on those loans.
  const rows = await db.select().from(notes).where(
    onlyNoteIds && onlyNoteIds.length > 0
      ? and(eq(notes.organizationId, orgId), inArray(notes.id, onlyNoteIds), realNote())
      : and(eq(notes.organizationId, orgId), realNote()),
  );
  if (rows.length === 0) return [];

  const noteIds = rows.map((r) => r.id);
  const ledgerRows = await db
    .select({
      noteId: payments.noteId,
      paymentDate: payments.paymentDate,
      principalAmount: payments.principalAmount,
      interestAmount: payments.interestAmount,
      transactionId: payments.transactionId,
      status: payments.status,
    })
    .from(payments)
    .where(inArray(payments.noteId, noteIds));

  // The org's own zone decides which calendar day an instant fell on, and
  // therefore which tax year a payment is filed in. `organizations.timezone`
  // is the field the digest and the Pax scheduler already run on; it carries a
  // column default, so this is a stated term, not one invented here.
  const orgTimeZone = await resolveOrgTimeZone(orgId);
  const ledgerByNote = toOriginatedLedgerEntries(ledgerRows, orgTimeZone);

  const borrowerIds = rows.map((r) => r.borrowerId).filter((id): id is number => id !== null);
  const borrowerById = await loadBorrowers(borrowerIds);

  const propertyIds = rows.map((r) => r.propertyId).filter((id): id is number => id !== null);
  const propertyById = await loadProperties(propertyIds);

  return rows.map((r): Form1098Candidate => {
    const borrower = r.borrowerId ? borrowerById.get(r.borrowerId) : undefined;
    return {
      source: "originated",
      loanId: String(r.id),
      noteRef: `NOTE-${r.id}`,
      accountNumber: `NOTE-${r.id}`.slice(0, 20),
      originationDate: toIsoDay(r.startDate),
      acquisitionDate: null,
      firstScheduledPaymentDate: toIsoDay(r.firstPaymentDate),
      originalPrincipalCents: centsFromNumeric(r.originalPrincipal),
      currentBalanceCents: centsFromNumeric(r.currentBalance),
      borrowerName: borrower?.name ?? "",
      borrowerAddress: borrower?.address ?? { line1: "", city: "", state: "", zip: "" },
      borrowerEncryptedTin: borrower?.encryptedTin ?? null,
      borrowerTinType: borrower?.tinType ?? null,
      propertyAddress: r.propertyId ? (propertyById.get(r.propertyId)?.address ?? null) : null,
      propertyParcel: r.propertyId ? (propertyById.get(r.propertyId)?.parcel ?? null) : null,
      ledgerStartsOn: dayInZone(r.createdAt, orgTimeZone),
      installments: {
        firstDue: toIsoDay(r.firstPaymentDate),
        dueDay: r.firstPaymentDate.getUTCDate(),
        nextDue: toIsoDay(r.nextPaymentDate),
        amountCents: centsFromNumeric(r.monthlyPayment),
        interestOnly: isInterestOnly(r),
      },
      ledger: ledgerByNote.get(r.id) ?? [],
    };
  });
}

interface BorrowerIdentity {
  name: string;
  address: PayerOrRecipientAddress;
  encryptedTin: string | null;
  tinType: "SSN" | "EIN" | "ITIN" | null;
}

async function loadBorrowers(ids: number[]): Promise<Map<number, BorrowerIdentity>> {
  const out = new Map<number, BorrowerIdentity>();
  if (ids.length === 0) return out;
  const rows = await db.select().from(leads).where(inArray(leads.id, ids));
  for (const l of rows) {
    out.set(l.id, {
      name: `${l.firstName ?? ""} ${l.lastName ?? ""}`.trim(),
      address: {
        line1: l.address || "",
        city: l.city || "",
        state: l.state || "",
        zip: l.zip || "",
      },
      encryptedTin: l.taxId ?? null,
      tinType: normalizeTinType(l.taxIdType),
    });
  }
  return out;
}

interface SecuringProperty {
  address: PayerOrRecipientAddress;
  parcel: { apn: string; county: string; state: string };
}

async function loadProperties(ids: number[]): Promise<Map<number, SecuringProperty>> {
  const out = new Map<number, SecuringProperty>();
  if (ids.length === 0) return out;
  const rows = await db.select().from(properties).where(inArray(properties.id, ids));
  for (const p of rows) {
    out.set(p.id, {
      address: { line1: p.address || "", city: p.city || "", state: p.state || "", zip: p.zip || "" },
      parcel: { apn: p.apn || "", county: p.county || "", state: p.state || "" },
    });
  }
  return out;
}

// ─── Public entry point ───────────────────────────────────────────────────

/**
 * Generate the Form 1098 batch for an org + tax year.
 *
 * Idempotent by construction: a pure derivation over the ledger with no
 * counters, no accumulation and no writes. Running it twice for the same
 * tax year produces identical forms, identical totals and an identical
 * FIRE file. Nothing is double-counted because each mortgage is keyed once
 * by (source, noteRef).
 */
export async function generate1098Batch(
  orgId: number,
  taxYear: number,
): Promise<Form1098BatchResult> {
  await assertTaxYearEnded(orgId, taxYear);
  const lender = await resolveLenderIdentity(orgId);

  const [acquired, originated] = await Promise.all([
    collectAcquiredCandidates(orgId),
    collectOriginatedCandidates(orgId),
  ]);

  const candidates = [...originated, ...acquired];
  const { forms, refusals, exclusions } = derive1098Batch(candidates, lender, taxYear);

  const formPdfs = forms.map((f) => ({
    accountNumber: f.accountNumber,
    noteRef: f.noteRef,
    pdfBase64: render1098Pdf(f).toString("base64"),
  }));
  const transmittal = render1096For1098Pdf(forms, taxYear);

  // Most lenders transmit nothing themselves and have no TCC. That withholds
  // the e-file and nothing else: their borrowers' forms do not depend on it.
  let fire: FireFileResult | null = null;
  let fireUnavailableReason: string | null = null;
  try {
    fire = build1098FireFile(forms, taxYear, lender.tcc);
  } catch (err) {
    if (!(err instanceof TaxIdentityError) || err.code !== "TRANSMITTER_TCC_MISSING") throw err;
    fireUnavailableReason = err.message;
  }
  const fireValidationErrors = fire ? validateFireFile(fire.text) : [];

  const totalInterestReceivedCents = forms.reduce(
    (s, f) => s + f.box1MortgageInterestReceivedCents,
    0,
  );

  // Structured, TIN-free telemetry. Refusal CODES are logged; refusal
  // reasons and borrower identifiers are not.
  logger.info("form1098Batch.generated", {
    organizationId: orgId,
    taxYear,
    formCount: forms.length,
    refusalCount: refusals.length,
    exclusionCount: exclusions.length,
    refusalCodes: Array.from(new Set(refusals.flatMap((r) => r.codes))),
    totalInterestReceivedCents,
    fireFileBytes: fire?.bytes ?? 0,
    fireValidationErrorCount: fireValidationErrors.length,
  });
  if (fireValidationErrors.length > 0) {
    logger.error(
      "form1098Batch.fireValidationFailed",
      new Error(fireValidationErrors.join("; ")),
    );
  }

  return {
    loans: loanStatuses(candidates, { forms, refusals, exclusions }),
    taxYear,
    organizationId: orgId,
    formCount: forms.length,
    totalInterestReceivedCents,
    forms,
    refusals,
    exclusions,
    formPdfs,
    transmittalPdfBase64: transmittal.toString("base64"),
    fireFile: fire?.text ?? "",
    fireFileBytes: fire?.bytes ?? 0,
    fireRecordCounts: fire?.recordCounts ?? { T: 0, A: 0, B: 0, C: 0, F: 0 },
    fireValidationErrors,
    fireUnavailableReason,
  };
}

function loanStatuses(
  candidates: Form1098Candidate[],
  derived: { forms: Form1098[]; refusals: Form1098Refusal[]; exclusions: Form1098Exclusion[] },
): Form1098LoanStatus[] {
  const keyOf = (r: { source: Form1098Source; noteRef: string }) => `${r.source}::${r.noteRef}`;
  const forms = new Map(derived.forms.map((f) => [keyOf(f), f]));
  const refusals = new Map(derived.refusals.map((r) => [keyOf(r), r]));
  const exclusions = new Map(derived.exclusions.map((e) => [keyOf(e), e]));
  return candidates
    .map((c): Form1098LoanStatus => {
      const form = forms.get(keyOf(c));
      const refusal = refusals.get(keyOf(c));
      const tin = c.borrowerEncryptedTin ? decryptTin(c.borrowerEncryptedTin) : "";
      return {
        source: c.source,
        loanId: c.loanId ?? null,
        noteRef: c.noteRef,
        accountNumber: c.accountNumber,
        borrowerName: c.borrowerName.trim(),
        borrowerTaxIdMasked: tin ? maskTaxId(tin) : null,
        status: form ? "ready" : refusal ? "missing" : "not_required",
        missing: refusal?.missing ?? [],
        missingCodes: refusal?.codes ?? [],
        notRequiredReason: exclusions.get(keyOf(c))?.reason ?? null,
        box1Cents: form?.box1MortgageInterestReceivedCents ?? null,
        box2Cents: form?.box2OutstandingMortgagePrincipalCents ?? null,
      };
    })
    .sort((a, b) => a.accountNumber.localeCompare(b.accountNumber, "en", { numeric: true }));
}

// ─── Borrower copy (portal) ───────────────────────────────────────────────

/**
 * What the borrower portal may say about one note's Form 1098.
 *
 * One derivation, one truth: the portal renders what `deriveForm1098` gives
 * the lender (it used to build its own, with today's balance in Box 2; audit
 * 2026-10-20, §3 P0 #4). And only once the LENDER has issued it: the form is
 * theirs, in their name, so until they act there is nothing to download
 * (N-G6; chosen default 2026-12-21, the founder can change it).
 */
export type BorrowerCopy1098 =
  | { kind: "form"; form: Form1098 }
  | { kind: "unavailable"; reason: string };

export interface BorrowerCopy1098Deps {
  /** What the lender issued for this loan and year; null when they have not. */
  loadIssued: () => Promise<Issued1098Figures | null>;
  loadCandidate: () => Promise<Form1098Candidate | undefined>;
  loadLender: () => Promise<LenderIdentity>;
}

export const BORROWER_1098_NOT_ISSUABLE =
  "Your lender can't issue a Form 1098 for this loan and year from the records on hand yet. Contact your lender for your mortgage interest statement.";

export const borrower1098NotIssued = (taxYear: number): string =>
  `Your lender hasn't issued a Form 1098 for ${taxYear}. When they do, you can download it here. Contact your lender if you expected one.`;

export const borrower1098Changed = (taxYear: number): string =>
  `Your lender's records for ${taxYear} have changed since they issued your Form 1098, so this copy isn't available until they issue it again. Contact your lender.`;

/** Everything the borrower's copy prints, and nothing it does not: no tax id. */
export interface Issued1098Figures {
  box1Cents: number;
  box2Cents: number;
  box3OriginationDate: string;
  box4Cents: number;
  box7SameAddress: boolean;
  box8Property: string;
  borrowerName: string;
  borrowerAddress: string;
  lenderName: string;
  lenderAddress: string;
}

export function issuedFiguresOf(form: Form1098): Issued1098Figures {
  return {
    box1Cents: form.box1MortgageInterestReceivedCents,
    box2Cents: form.box2OutstandingMortgagePrincipalCents,
    box3OriginationDate: form.box3MortgageOriginationDate,
    box4Cents: form.box4RefundOfOverpaidInterestCents,
    box7SameAddress: form.box7PropertyAddressSameAsBorrower,
    box8Property: form.box8PropertyAddressOrDescription,
    borrowerName: form.borrowerName,
    borrowerAddress: formatAddressOneLine(form.borrowerAddress),
    lenderName: form.lenderName,
    lenderAddress: formatAddressOneLine(form.lenderAddress),
  };
}

/** Same figures, field by field (jsonb does not keep key order). */
export function sameIssuedFigures(a: Issued1098Figures, b: Issued1098Figures): boolean {
  return (Object.keys(a) as Array<keyof Issued1098Figures>).every((k) => a[k] === b[k]);
}

export async function borrowerCopy1098(
  deps: BorrowerCopy1098Deps,
  taxYear: number,
): Promise<BorrowerCopy1098> {
  const issued = await deps.loadIssued();
  if (!issued) return { kind: "unavailable", reason: borrower1098NotIssued(taxYear) };
  const candidate = await deps.loadCandidate();
  if (!candidate) return { kind: "unavailable", reason: BORROWER_1098_NOT_ISSUABLE };
  let lender: LenderIdentity;
  try {
    lender = await deps.loadLender();
  } catch (err) {
    if (err instanceof TaxIdentityError) {
      return { kind: "unavailable", reason: BORROWER_1098_NOT_ISSUABLE };
    }
    throw err;
  }
  const outcome = deriveForm1098(candidate, lender, taxYear);
  // The borrower's copy is the form the lender issued. When the records have
  // moved since, neither the old figures nor the new ones are that form.
  if (outcome.kind !== "form" || !sameIssuedFigures(issuedFiguresOf(outcome.form), issued)) {
    return { kind: "unavailable", reason: borrower1098Changed(taxYear) };
  }
  return { kind: "form", form: outcome.form };
}
