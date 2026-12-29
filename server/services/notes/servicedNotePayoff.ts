/**
 * The one payoff quote for a SERVICED note (the `notes` book), computed by the
 * canonical engine and recorded (DEFECT-0097, DEFECT-0100).
 *
 * Two surfaces price a serviced note's payoff: the borrower portal
 * (`GET /api/borrower/payoff-quote`) and the operations agent's
 * `processPayoff` skill. The skill computed its own number — interest accrued
 * from the NEXT due date rather than the last payment, an early-payoff
 * "discount" of 2–3% of principal that no note contains, a 30-day validity,
 * rows in the legacy `payoff_quotes` table — so the same note could be quoted
 * two different amounts depending on who asked. Both now call this.
 *
 * The number comes from `computePayoffQuote` over inputs derived by
 * `payoffInputsFromServicedNote` from the note and its OWN completed payment
 * ledger; the row goes to `note_payoff_quotes`.
 */

import { db } from "../../storage";
import type { PrimaryDb } from "../../db";
import { notePayoffQuotes, type Note, type NotePayoffQuote, type PayoffQuoteChannel } from "@shared/schema";
import { paymentCounts } from "@shared/notes/countedPayment";
import {
  computePayoffQuote,
  decimalDollarsToCents,
  payoffInputsFromServicedNote,
  parseIsoDateUtc,
  isoDateUtc,
  PAYOFF_DAY_COUNT_CONVENTION,
  PAYOFF_ENGINE_VERSION,
  type PayoffQuote,
  type PayoffQuoteInput,
} from "../notePaymentMath";
import { dayInZone, resolveOrgTimeZone } from "../form1098Batch";
import { readNotePayments } from "../../storage/wholeBookReads";
import {
  assessRecentlyMissedInstallments,
  assessServicedNoteLateFee,
  lateFeeDueByCents,
  outstandingServicedLateFeesCents,
} from "./servicedLateFees";
import { clock } from "../../utils/clock";

export interface ServicedNotePayoffInputs {
  input: PayoffQuoteInput;
  ledgerRowsConsidered: number;
  /** SUM(late_fee_amount) over the completed ledger rows, in cents — fees already collected. */
  lateFeesCollectedToDateCents: number;
}

type PayoffLedgerRow = { status: string; paymentDate: Date; interestAmount: string };

/**
 * The day interest starts. A start day picked on a form is stored at UTC
 * midnight and is that day everywhere: read as an instant it was the evening
 * before in every US zone, and the first payoff charged a day too many.
 */
function noteStartDay(startDate: Date, lenderTimeZone: string): string {
  const iso = startDate.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : dayInZone(startDate, lenderTimeZone) ?? iso.slice(0, 10);
}

/**
 * The engine input from a note and its ledger rows. The quote and the posting
 * both build it here, so what is quoted and what is posted cannot drift.
 */
function payoffInputFromLedger(args: {
  note: Pick<Note, "currentBalance" | "interestRate" | "startDate">;
  ledger: PayoffLedgerRow[];
  payoffDate: Date;
  lenderTimeZone: string;
  lateFeesOutstandingCents: number;
}): PayoffQuoteInput {
  const { note, lenderTimeZone } = args;
  return payoffInputsFromServicedNote({
    note: {
      currentBalance: note.currentBalance,
      interestRate: note.interestRate,
      startDate: noteStartDay(note.startDate, lenderTimeZone),
    },
    ledgerRows: args.ledger
      .filter((p) => p.status === "completed")
      .map((p) => ({
        paymentDate: dayInZone(p.paymentDate, lenderTimeZone) ?? p.paymentDate,
        interestAmount: p.interestAmount,
      })),
    payoffDate: args.payoffDate,
    // The servicing book has no unapplied-funds column (an overpayment's
    // residue is recorded as an activity, not a balance — DEFECT-0098); 0
    // there is the absence of a tracked term, and callers say so.
    unappliedCreditCents: 0,
    // Owed (assessed minus collected) plus any fee due by the good-through date.
    lateFeesOutstandingCents: args.lateFeesOutstandingCents,
    // No org-configured payoff fee exists for serviced notes.
    payoffFeeCents: 0,
  });
}

/**
 * The payoff interest for money received at `receivedAt`, for a posting that
 * holds the note's row lock: the number a quote for that day gives, from the
 * locked row and the ledger rows the posting read under the lock. Takes no
 * lock and writes nothing.
 */
export async function payoffAsOfReceipt(
  tx: PrimaryDb,
  note: Pick<Note, "organizationId" | "currentBalance" | "interestRate" | "startDate">,
  ledger: PayoffLedgerRow[],
  receivedAt: Date,
): Promise<{ payoffDate: Date; interestCents: number }> {
  const lenderTimeZone = await resolveOrgTimeZone(note.organizationId, tx);
  const payoffDate = parseIsoDateUtc(dayInZone(receivedAt, lenderTimeZone) ?? isoDateUtc(receivedAt));
  const quote = computePayoffQuote(
    payoffInputFromLedger({ note, ledger, payoffDate, lenderTimeZone, lateFeesOutstandingCents: 0 }),
  );
  return { payoffDate, interestCents: quote.accruedInterestCents };
}

/**
 * Derive the engine input for one serviced note from the note and its OWN
 * completed payment ledger — the one derivation both payoff surfaces share.
 * `quoteServicedNotePayoff` records the quote; the operator calculator
 * (GET /api/notes/:id/payoff) calls this and quotes WITHOUT recording, so
 * the two surfaces can never price the same note differently again.
 *
 * Side effect, stated plainly: this assesses the current installment's late
 * fee when its grace has already passed — the same idempotent assessment
 * the daily job runs, and the one the borrower-portal GET already performs
 * on every read (it calls `quoteServicedNotePayoff`, which calls this).
 * The derivation writes a fee assessment, never a quote row.
 */
export async function deriveServicedNotePayoffInput(args: {
  note: Note;
  payoffDate: Date;
  /** The LENDER's zone — which calendar day a posting instant fell on. */
  lenderTimeZone: string;
}): Promise<ServicedNotePayoffInputs> {
  const { note, payoffDate, lenderTimeZone } = args;

  // The accrual start comes from the ledger — the most recent COMPLETED
  // posting that carried interest — never from a schedule guess. Pending
  // and failed rows settle nothing; refund reversals carry non-positive
  // interest and are ignored by the engine.
  const ledger = (await readNotePayments(note.organizationId, note.id)).filter(paymentCounts);
  // `payments.payment_date` is a TIMESTAMP; the engine counts whole days
  // between calendar dates. Handing it the instant floors a 09:30 posting
  // to one day fewer than the calendar says (measured: 11 days for
  // Aug 3 → Aug 15). Interest is settled THROUGH the day the payment
  // posted, and which day an instant fell on is a question about the
  // LENDER's zone — the same rule Form 1098 Box 1 uses (dayInZone's header
  // has what answering it with the server's zone cost).
  //
  // Late fees (founder ruling 2026-09-29 #6, DEFECT-0099): the current
  // installment is assessed first if grace has already passed, so the quote
  // never misses a fee the daily job has not reached yet; and a fee grace
  // will pass on BY the good-through date is quoted too — paying the quoted
  // total on that date must pay the note off, and posting would assess it.
  // The later installments the sweep assesses within its window (DEFECT-0185,
  // Option A) are brought current the same way.
  const now = clock.now();
  await assessServicedNoteLateFee(note, now);
  await assessRecentlyMissedInstallments(note, now);
  const lateFeesOwedCents =
    (await outstandingServicedLateFeesCents(note.organizationId, note.id)) +
    (payoffDate.getTime() > now.getTime() ? await lateFeeDueByCents(note, payoffDate, now) : 0);
  const input = payoffInputFromLedger({
    note,
    ledger,
    payoffDate,
    lenderTimeZone,
    lateFeesOutstandingCents: lateFeesOwedCents,
  });
  return {
    input,
    ledgerRowsConsidered: ledger.length,
    lateFeesCollectedToDateCents: ledger.reduce(
      (sum, p) => sum + decimalDollarsToCents(p.lateFeeAmount),
      0,
    ),
  };
}

export async function quoteServicedNotePayoff(args: {
  note: Note;
  payoffDate: Date;
  /** The LENDER's zone — which calendar day a posting instant fell on. */
  lenderTimeZone: string;
  channel: PayoffQuoteChannel;
  payerName: string | null;
  quotedByUserId: string | null;
  /** Free-text provenance stored in `notes` (e.g. `borrower_session:<id>`). */
  provenance: string;
}): Promise<{
  quote: PayoffQuote;
  row: NotePayoffQuote;
  ledgerRowsConsidered: number;
  /** SUM(late_fee_amount) over the completed ledger rows — fees already collected. */
  lateFeesCollectedToDateCents: number;
}> {
  const { note, payoffDate, lenderTimeZone } = args;

  // One derivation for both surfaces — see deriveServicedNotePayoffInput.
  const { input, ledgerRowsConsidered, lateFeesCollectedToDateCents } =
    await deriveServicedNotePayoffInput({
      note,
      payoffDate,
      lenderTimeZone,
    });
  const quote = computePayoffQuote(input);

  const [row] = await db
    .insert(notePayoffQuotes)
    .values({
      organizationId: note.organizationId,
      noteSystem: "serviced_note",
      noteRef: String(note.id),
      noteNumber: null,
      payerName: args.payerName,
      quotedByUserId: args.quotedByUserId,
      channel: args.channel,
      payoffDate: quote.payoffDate,
      // The engine accrues interest THROUGH payoffDate, so that IS the last
      // date the quoted total is valid.
      goodThroughDate: quote.payoffDate,
      principalBalanceCents: quote.principalBalanceCents,
      annualRateBpsHundredths: Math.round(quote.annualRateBps * 100),
      accrualStartDate: quote.accrualStartDate,
      daysAccrued: quote.daysAccrued,
      dayCountConvention: quote.dayCountConvention,
      perDiemInterestCents: quote.perDiemInterestCents,
      accruedInterestCents: quote.accruedInterestCents,
      unappliedCreditCents: quote.unappliedCreditCents,
      lateFeesOutstandingCents: quote.lateFeesOutstandingCents,
      payoffFeeCents: quote.payoffFeeCents,
      totalPayoffCents: quote.totalPayoffCents,
      engineVersion: quote.engineVersion,
      engineInputJson: {
        principalBalanceCents: input.principalBalanceCents,
        annualRateBps: input.annualRateBps,
        accrualStartDate: isoDateUtc(input.accrualStartDate),
        payoffDate: isoDateUtc(input.payoffDate),
        unappliedCreditCents: input.unappliedCreditCents ?? 0,
        lateFeesOutstandingCents: input.lateFeesOutstandingCents ?? 0,
        payoffFeeCents: input.payoffFeeCents ?? 0,
        dayCountConvention: PAYOFF_DAY_COUNT_CONVENTION,
        engineVersion: PAYOFF_ENGINE_VERSION,
        ledgerRowsConsidered,
      },
      notes: args.provenance,
    })
    .returning();

  return { quote, row, ledgerRowsConsidered, lateFeesCollectedToDateCents };
}
