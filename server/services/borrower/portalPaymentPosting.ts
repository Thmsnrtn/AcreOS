/**
 * ONE posting rule for a borrower's card payment on the serviced-note book.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 * A borrower's Stripe Checkout Session used to be posted by TWO live writers
 * that disagreed about what the payment meant:
 *
 *   * the browser return (`POST /api/borrower/verify-payment`) — integer-cent
 *     split via `splitPaymentCents`, grace-aware late fee, an atomic
 *     `INSERT … ON CONFLICT (transaction_id) DO NOTHING`, and a
 *     `payment.received` workflow event;
 *   * the Connect webhook (`WebhookHandlers.processBorrowerPortalPayment`) —
 *     a FLOAT ratio of the next schedule row (`.toFixed(2)`), late fee
 *     hard-coded to "0", a read-then-write dedupe that races on redelivery,
 *     NO workflow event, and the only receipt email the borrower ever got.
 *
 * Which one ran first was decided by network timing — Stripe's own docs say
 * the landing page and the webhook arrive in no guaranteed order — so the
 * same $100 could land as $10 or $20 of interest, with or without a late fee,
 * with or without a receipt, depending on whether the borrower kept the tab
 * open. Both writers also marked the next installment `paid` and advanced
 * the due date for ANY amount, so an authorized $50 against a $100 installment
 * showed the borrower nothing due next month.
 *
 * This module is the single writer both entry points now call. The callers
 * keep what is genuinely theirs — the browser route owns the borrower session
 * and the connected-account `retrieve`; the webhook owns signature/ownership
 * of the event — and hand the note plus the session here. Everything that
 * decides what the money MEANS lives in this one function.
 *
 * Writes go through `tx.*` inside `withTransaction` and `storage.updateNote`,
 * never `db.insert(payments)` / `db.update(notes)`:
 * `legacyNoteModelIsTerminal.test.ts` pins the set of direct writers on the
 * legacy book and must not see a new one.
 */

import type Stripe from "stripe";
import { and, eq, inArray, like } from "drizzle-orm";
import { achDebitAttempts, notes, payments, type Note, type Payment } from "@shared/schema";
import { paymentApplications } from "@shared/schema/reg-z";
import { noteGracePeriodDays } from "@shared/notes/delinquency";
import { NOTE_STATUSES_TAKING_PAYMENT } from "@shared/forms/entity-forms";
import { storage } from "../../storage";
import { db, withTransaction, type PrimaryDb } from "../../db";
import { logger } from "../../utils/logger";
import { addMonths } from "../../utils/dateUtils";
import { emitPaymentEvent } from "../workflow-engine";
import {
  countConsecutiveOnTimePayments,
  periodLabelForDueDate,
} from "../noteEvents";
import {
  decimalDollarsToCents,
  percentStringToBps,
} from "../notePaymentMath";
import {
  ACH_IN_FLIGHT_STATUSES,
  assessRecentlyMissedInstallments,
  assessServicedNoteLateFee,
  lateFeesAfterPayoffDateCents,
  outstandingServicedLateFeesCents,
} from "../notes/servicedLateFees";
import { allocateExtraPrincipal, allocateServicedPayment, openInstallmentCredit, paidTowardInstallmentCents } from "../notes/servicedPaymentAllocation";
import { splitDebitIntoParts } from "@shared/notes/installmentDue";
import { clock } from "../../utils/clock";
import { tellTeamNotePaidOff } from "../teamNotices";
import { centsFromDecimal } from "@shared/finance/cents";
import { hasWritableValues } from "../../utils/patch";
import { recordPostedPaymentApplication } from "../paymentApplication";
import { nextServicedStatus } from "@shared/notes/servicedStatus";
import { installmentAdvance, installmentsPaidBetween, markInstallmentsPaid, unmarkInstallmentsPaid } from "../notes/installmentAdvance";
import {
  HAND_REVERSAL_LABELS,
  REVERSED_PAYMENT_STATUS,
  handReversalTransactionId,
  isExtraPrincipalPayment,
  isHandRecordedPayment,
  type HandReversalReason,
} from "@shared/notes/handRecordedPayment";
import { ACH_RETURN_METHOD } from "@shared/notes/countedPayment";
import { liveNote } from "../../storage/liveNotes";
import { dayIn } from "@shared/dates/periods";
import { resolveOrgTimeZone } from "../../utils/orgTimeZone";
import { receivedAtFor } from "../notes/paymentReceivedDate";

// ─────────────────────────────────────────────────────────────────────
// Workflow payment events (Wave B — "wire the engine")
// ─────────────────────────────────────────────────────────────────────
// Both portal writers post through `postBorrowerPortalCheckoutPayment`, which
// posts at most one row per checkout session and returns `already_recorded`
// when the row exists — so emitting on the `posted` branch yields exactly ONE
// event per payment row, never one per retry or per redelivery.
//
// Money-path discipline: the emit runs AFTER the balance-mutating write has
// committed, and is wrapped so a workflow fault can never fail, roll back or
// re-post a borrower payment.
//
// Unlike the note/rent ledgers, `payments.id` is a serial integer, so the
// real payment id IS the emitted entityId.
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days between the scheduled due date and the moment the payment
 * posted. Returns null when the note carries no next-payment date, so the
 * event never publishes a guessed lateness. 0 means on-time-or-early.
 */
export function daysLateForBorrowerPayment(
  dueDate: Date | null | undefined,
  paymentDate: Date,
): number | null {
  if (!dueDate) return null;
  const due = dueDate instanceof Date ? dueDate.getTime() : new Date(dueDate).getTime();
  const paid = paymentDate.getTime();
  if (Number.isNaN(due) || Number.isNaN(paid)) return null;
  const diffDays = Math.floor((paid - due) / DAY_MS);
  return diffDays > 0 ? diffDays : 0;
}

/** Everything the emit needs, read from rows that are already committed. */
export interface PostedBorrowerPayment {
  organizationId: number;
  noteId: number;
  paymentId: number;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  lateFeeCents: number;
  /** notes.monthly_payment in cents — null when the note has none recorded. */
  scheduledPaymentCents: number | null;
  dueDate: Date | null;
  paymentDate: Date;
  remainingBalanceCents: number;
  paymentMethod: string;
  /**
   * Did this payment settle the installment? Earlier part payments count, and
   * a payment that closes the note settles it whatever its size. Absent, the
   * event compares this payment alone with the scheduled amount.
   */
  installmentSettled?: boolean;
  /** Extra principal: neither a full nor a partial installment. */
  extraPrincipal?: boolean;
  /**
   * Which entry point posted it: `borrower_portal` (browser return),
   * `stripe_webhook` (Connect `checkout.session.completed`), or the sunset
   * `borrower_portal_legacy_token` path.
   */
  source: string;
  /** Workflow-context fields the posting function resolves AFTER commit
   *  (borrower identity from the note's borrower lead, org display name,
   *  on-time streak counted from the ledger, next due date from the
   *  installment rule). Absent on a bare posting fact —
   *  buildBorrowerPaymentEventData sends them as null then, never as a
   *  missing key (a missing key renders as a literal {{placeholder}}). */
  borrowerName?: string | null;
  borrowerEmail?: string | null;
  orgName?: string | null;
  onTimeStreak?: number | null;
  nextDueDate?: Date | string | null;
}

/** The `data` bag workflow conditions match on / templates interpolate. */
export function buildBorrowerPaymentEventData(p: PostedBorrowerPayment): Record<string, any> {
  const scheduled = p.scheduledPaymentCents;
  const settled = scheduled === null || p.extraPrincipal ? null : (p.installmentSettled ?? p.amountCents >= scheduled);
  return {
    source: p.source,
    // Identity
    noteId: p.noteId,
    paymentId: p.paymentId,
    // Money
    amountCents: p.amountCents,
    amount: p.amountCents / 100,
    principalCents: p.principalCents,
    interestCents: p.interestCents,
    lateFeeCents: p.lateFeeCents,
    scheduledPaymentCents: scheduled,
    // Shape
    isFullPayment: settled,
    isPartial: settled === null ? null : !settled,
    paymentMethod: p.paymentMethod,
    paymentDate: p.paymentDate.toISOString(),
    dueDate: p.dueDate ? p.dueDate.toISOString() : null,
    daysLate: daysLateForBorrowerPayment(p.dueDate, p.paymentDate),
    // State after the payment
    remainingBalanceCents: p.remainingBalanceCents,
    remainingPrincipal: p.remainingBalanceCents / 100,
    isPaidOff: p.remainingBalanceCents <= 0,
    // Receipt-template fields (tpl_note_payment_received_receipt) — always
    // keys, real-or-null: the borrower identity + org name the caller
    // resolved, the period label derived from the due date the payment was
    // for, and the next-payment facts (null on a payoff — nothing is next).
    borrowerName: p.borrowerName ?? null,
    borrowerEmail: p.borrowerEmail ?? null,
    periodLabel: periodLabelForDueDate(p.dueDate),
    nextAmount:
      scheduled !== null && p.remainingBalanceCents > 0 ? scheduled / 100 : null,
    nextDueDate:
      p.remainingBalanceCents > 0 ? isoDayOrNull(p.nextDueDate) : null,
    onTimeStreak: p.onTimeStreak ?? null,
    orgName: p.orgName ?? null,
  };
}

/** A Date / ISO string → YYYY-MM-DD (UTC), or null. */
function isoDayOrNull(d: Date | string | null | undefined): string | null {
  if (d == null || d === "") return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

/**
 * Fire-and-forget workflow emit for a borrower payment that is ALREADY
 * committed. Never throws.
 */
export function emitBorrowerPaymentReceived(p: PostedBorrowerPayment): void {
  try {
    emitPaymentEvent(
      "payment.received",
      p.organizationId,
      p.paymentId,
      buildBorrowerPaymentEventData(p),
    );
  } catch (err) {
    // Swallowed on purpose — the borrower's money is banked and the response
    // must not change because a workflow misbehaved.
    logger.error(
      "Borrower payment workflow emit failed (payment already posted)",
      err instanceof Error ? err : undefined,
      { organizationId: p.organizationId, noteId: p.noteId, paymentId: p.paymentId },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────
// The posting rule
// ─────────────────────────────────────────────────────────────────────

/**
 * The fields of a Checkout Session the posting rule reads. The webhook has
 * the session straight from the signed event payload; the browser route has
 * it from a connected-account `retrieve`. Neither needs the full object.
 */
export type PortalCheckoutSession = Pick<
  Stripe.Checkout.Session,
  "id" | "amount_total" | "payment_status" | "metadata"
> &
  Partial<Pick<Stripe.Checkout.Session, "created">>;

/** Stripe closes a card page a day after it opens, so nobody pays on one later than that. */
const PAGE_LIFE_MS = 24 * 60 * 60 * 1000;

/**
 * When the borrower paid. A bank payment made on an older payment link reaches
 * us when it clears, days later, and dating it that day charged a late fee to
 * someone who paid on time. A page opened more than a day ago was paid the day
 * it opened or the next, so the payment is dated the day it opened, in the
 * lender's time zone. Never after now, and never before the note began.
 */
async function paidAt(session: PortalCheckoutSession, note: Note, now: Date): Promise<Date> {
  if (session.created == null) return now;
  const opened = new Date(session.created * 1000);
  if (now.getTime() - opened.getTime() <= PAGE_LIFE_MS) return now;
  const day = dayIn(opened, await resolveOrgTimeZone(note.organizationId));
  const received = receivedAtFor(day, now, note.startDate);
  return received.ok ? received.at : now;
}

/**
 * Which entry point posted the payment:
 *  - `borrower_portal`  — the portal's browser return (/api/borrower/verify-payment)
 *  - `stripe_webhook`   — the Connect `checkout.session.completed` for a portal session
 *  - `payment_link`     — the Connect `checkout.session.completed` for a lender-shared
 *                          Stripe Payment Link (metadata.paymentType === "note_payment")
 */
export type PortalPaymentSource = "borrower_portal" | "stripe_webhook" | "payment_link";

/**
 * Every source a serviced-note payment can be posted from. `operator_recorded`
 * is the lender recording money received outside a processor (a check, cash,
 * a wire) from the finance page — POST /api/payments.
 */
export type ServicedPaymentSource = PortalPaymentSource | "operator_recorded";

export interface PostBorrowerPortalCheckoutPaymentInput {
  /** Loaded and ownership-checked by the caller (session pin or webhook metadata). */
  note: Note;
  stripeSession: PortalCheckoutSession;
  source: PortalPaymentSource;
  /** Injectable clock for tests. */
  now?: Date;
}

/**
 * What happened to the installment the payment was applied against.
 *
 *  - `applied`         — this payment, with any earlier part payments toward
 *                        the same installment, covered the scheduled payment
 *                        (or paid the note off); the next pending schedule
 *                        row is `paid` and the due date moved one month.
 *  - `partial`         — the installment is still short of
 *                        `notes.monthly_payment`, earlier part payments
 *                        included. The
 *                        balance and ledger are updated (the money is real) but
 *                        the installment stays `pending` and the due date does
 *                        not move: a $50 payment against a $100 installment does
 *                        not mean nothing is due.
 *  - `no_schedule_row` — the note has no pending schedule row to mark.
 *  - `extra_principal` — the lender recorded it as extra principal. It is no
 *                        part of any installment, and no due date moves.
 */
export type InstallmentOutcome = "applied" | "partial" | "no_schedule_row" | "extra_principal";

/** The note as a payment found it and left it: what taking the payment back has to restore. */
export interface NoteAroundPayment {
  statusBefore: string;
  nextPaymentDateBefore: Date | null;
  statusAfter: string;
  nextPaymentDateAfter: Date | null;
  /** Schedule rows this payment marked paid. */
  scheduleRowsMarked: number;
}

export type PostBorrowerPortalCheckoutPaymentResult =
  | { outcome: "refused"; reason: "payment_not_completed" | "session_not_for_note" }
  | { outcome: "already_recorded"; payment: Payment }
  | {
      outcome: "posted";
      payment: Payment;
      amountCents: number;
      principalCents: number;
      interestCents: number;
      lateFeeCents: number;
      remainingBalanceCents: number;
      /** Money received beyond the payoff and applied to nothing (DEFECT-0098). */
      unappliedCents: number;
      installment: InstallmentOutcome;
      /** The note's due date AFTER this payment — unchanged when `partial`. */
      nextPaymentDate: Date | null;
      receiptEmailed: boolean;
      note: NoteAroundPayment;
    };

export async function postBorrowerPortalCheckoutPayment(
  input: PostBorrowerPortalCheckoutPaymentInput,
): Promise<PostBorrowerPortalCheckoutPaymentResult> {
  const { note, stripeSession, source } = input;

  // ── Refusals, before any write ──────────────────────────────────────
  // `checkout.session.completed` fires for delayed-notification payment
  // methods while `payment_status` is still `unpaid`; only a `paid` session
  // is money. The browser route always checked this; the webhook never did.
  if (stripeSession.payment_status !== "paid") {
    return { outcome: "refused", reason: "payment_not_completed" };
  }
  // Ownership: `metadata.noteId` is OURS — written by
  // `buildBorrowerCardCheckoutParams` at session-create time. Both callers
  // check it too; this is the invariant the posting rule owns regardless of
  // who calls it.
  const paidForNoteId = stripeSession.metadata?.noteId;
  if (paidForNoteId !== undefined && paidForNoteId !== null && Number(paidForNoteId) !== note.id) {
    return { outcome: "refused", reason: "session_not_for_note" };
  }

  // ── Amount ──────────────────────────────────────────────────────────
  const amountCents =
    stripeSession.amount_total != null && stripeSession.amount_total > 0
      ? stripeSession.amount_total
      : decimalDollarsToCents(stripeSession.metadata?.paymentAmount ?? note.monthlyPayment);

  const now = await paidAt(stripeSession, note, input.now ?? clock.now());
  const result = await postServicedNotePayment({
    note,
    amountCents,
    transactionId: stripeSession.id,
    source,
    paymentMethod: "card",
    now,
    sendReceipt: true,
  });
  const afterPaymentId = stripeSession.metadata?.afterPaymentId;
  if (result.outcome === "posted" && afterPaymentId !== undefined) {
    const { tellLenderIfPaidTwice } = await import("../lenderStripeNotices");
    await tellLenderIfPaidTwice({
      organizationId: note.organizationId,
      noteId: note.id,
      paymentId: result.payment.id,
      sessionId: stripeSession.id,
      amountCents,
      afterPaymentId: Number(afterPaymentId),
    });
  }
  return result;
}

/**
 * Does a serviced note take a payment recorded by hand? Yes while it is being
 * serviced — `active`, and `defaulted`, since money on a defaulted note is a
 * cure, not a mistake (audit of 1694a0b: the old list refused it). No once it
 * is finished (`paid_off`, `foreclosed`, `sold`) or before it is originated
 * (`pending` — origination runs through the Reg-Z chokepoint first). `late`
 * and `delinquent` are accepted for rows written before delinquency moved to
 * its own column (`delinquencyStatus`).
 */
// The set lives in shared/forms/entity-forms so the Record-payment picker offers
// exactly the notes this route will take a payment against.
const SERVICED_NOTE_STATUSES_TAKING_PAYMENT: ReadonlySet<string> = NOTE_STATUSES_TAKING_PAYMENT;
export function servicedNoteTakesPayment(status: string | null | undefined): boolean {
  return SERVICED_NOTE_STATUSES_TAKING_PAYMENT.has(String(status ?? ""));
}

export interface PostServicedNotePaymentInput {
  /** Loaded, org-checked by the caller. */
  note: Note;
  amountCents: number;
  /** The payment's identity — `payments.transaction_id` (unique). A repeat is a no-op. */
  transactionId: string;
  source: ServicedPaymentSource;
  paymentMethod: string;
  now?: Date;
  /**
   * The borrower receipt describes a charge on the lender's own processor;
   * money the lender recorded by hand (a check, cash) gets no such receipt.
   */
  sendReceipt: boolean;
  /**
   * Refuse, under the note's row lock, when an ACH debit for this note is in
   * flight (claimed, submitted or processing). Money the lender records by
   * hand sets this: a debit already paying the installment would otherwise
   * be paid a second time. The check sits AFTER the lock, and autopay
   * re-reads the due date under a share lock AFTER its claim, so one of the
   * two always sees the other (DEFECT-0265). Off for processor settlements,
   * which ARE the debit or a card charge already made.
   */
  refuseIfAchDebitInFlight?: boolean;
  /**
   * Refuse, under the note's row lock, money the note cannot take: more than
   * the balance, the interest and the late fees owed. The lender recording
   * money by hand sets this, because they can record the right amount. A card
   * charge has already happened, so its excess is posted and reported instead.
   * Measured by the same allocation that posts, so the two cannot disagree.
   */
  refuseMoreThanPayoff?: boolean;
  /**
   * The lender says this money is extra principal (allocateExtraPrincipal):
   * no interest, no fee, no installment and no due date. Throws
   * ExtraPrincipalTooMuchError when it is not less than the principal owed.
   */
  extraPrincipal?: boolean;
}

/** Thrown (rolling the posting back) when extra principal is the whole balance or more. */
export class ExtraPrincipalTooMuchError extends Error {
  constructor(readonly principalOwedCents: number) {
    super(`Extra principal must be less than the ${principalOwedCents} cents of principal owed`);
    this.name = "ExtraPrincipalTooMuchError";
  }
}

/** Thrown (rolling the posting back) when `refuseMoreThanPayoff` finds money beyond the payoff. */
export class MoreThanPayoffError extends Error {
  constructor(
    /** What the note takes on the received date — the payoff quote's number for that day. */
    readonly payoffCents: number,
    readonly lateFeesIncludedCents: number,
  ) {
    super(`The payment is more than the note's payoff of ${payoffCents} cents`);
    this.name = "MoreThanPayoffError";
  }
}

/** Thrown (rolling the posting back) when `refuseIfAchDebitInFlight` finds a debit in flight. */
export class AchDebitInFlightError extends Error {
  constructor(
    readonly achAttemptId: number,
    readonly achStatus: string,
  ) {
    super(`An ACH debit (attempt ${achAttemptId}, ${achStatus}) is in flight for this note`);
    this.name = "AchDebitInFlightError";
  }
}

export type PostServicedNotePaymentResult = Exclude<PostBorrowerPortalCheckoutPaymentResult, { outcome: "refused" }>;

/**
 * THE posting rule for the serviced-note book (`notes` / `payments`): the
 * late-fee rule, the integer-cents split, one idempotent row keyed by
 * `transactionId`, the balance moved on the locked row, the installment and
 * due date advanced only by a full installment, `payment.received` emitted
 * once. The portal, the Stripe webhook, Payment Links and the operator's
 * finance-page "Record payment" all post through it (audit of 224a5c0: the
 * finance route lowered the balance and nothing else, so a recorded payment
 * left the note overdue and autopay free to debit the same installment).
 */
export async function postServicedNotePayment(
  input: PostServicedNotePaymentInput,
): Promise<PostServicedNotePaymentResult> {
  const { note, amountCents, transactionId, source, paymentMethod } = input;
  const now = input.now ?? clock.now();

  // ── Late fee — assessed, then paid only from money ABOVE the installment
  // (founder ruling 2026-09-29 #6, DEFECT-0099). A payment arriving after
  // grace on an installment not yet paid in full records that installment's
  // fee as ASSESSED (idempotent — the daily job may already have). What this
  // payment COLLECTS toward fees is only what exceeds the scheduled
  // installment, up to what is owed; the installment is covered first, so a
  // fee never makes a payment short (§1026.36(c)(2)). This used to write the
  // day-count fee as "collected" while the whole amount went to principal
  // and interest — a collection no money made.
  const paymentDate = now;
  const scheduledCents =
    note.monthlyPayment != null ? decimalDollarsToCents(note.monthlyPayment) : null;
  const extraPrincipal = input.extraPrincipal === true;
  // Extra principal answers no installment, so it is not what records one as missed.
  if (!extraPrincipal) await assessServicedNoteLateFee(note, now);
  if (!extraPrincipal && amountCents >= decimalDollarsToCents(note.currentBalance)) {
    // This may be a payoff, and the payoff quote brings the later missed
    // installments' fees current before it adds them up. Same step here, so
    // the quoted total and the posted one contain the same fees.
    await assessRecentlyMissedInstallments(note, now);
  }
  if (noteGracePeriodDays(note.gracePeriodDays) === null && decimalDollarsToCents(note.lateFee) > 0) {
    logger.info("note_late_fee_skipped_grace_unstated", {
      metadata: { noteId: note.id, organizationId: note.organizationId, configuredLateFeeCents: decimalDollarsToCents(note.lateFee) },
    });
  }
  const annualRateBps = percentStringToBps(note.interestRate);

  // ── Split — integer cents ───────────────────────────────────────────
  // Decided by allocateServicedPayment (notes/servicedPaymentAllocation.ts):
  // money that covers the payoff engine's number for the received date settles
  // the note; anything else is an installment, whose monthly interest is taken
  // once however many payments make it up. It runs INSIDE the posting
  // transaction, under the note's row lock (below) — see "Owed under the lock".
  // `split.residueCents` is money the borrower sent beyond the payoff. It is
  // NOT invented into principal or interest, and it is not silently dropped
  // either (DEFECT-0098): the payment row keeps the full amount, and after
  // commit the lender gets an activity entry naming the unapplied excess, the
  // borrower's receipt says so, and the result carries it. Returning or
  // applying it is the lender's call — moving customer money is not ours.

  // ── Idempotent write ────────────────────────────────────────────────
  // INSERT … ON CONFLICT (transaction_id) DO NOTHING RETURNING * inside one
  // transaction. If the conflict fires (returned []), the other writer
  // already posted this session and we return its row without touching the
  // balance — no second mutation, no error to the borrower, no second
  // receipt. Both note queries carry the org: `noteId` is trusted from the
  // caller, but the tenant predicate is the invariant every read of `notes`
  // in this repo carries.
  const idempotentResult = await withTransaction(async (tx) => {
    // ── Owed under the lock (DEFECT-0185) ─────────────────────────────
    // The note row is locked BEFORE the fee owed and the balance are read.
    // They used to be read before this transaction, so two different
    // payments posting at once each saw the same fee outstanding and each
    // collected it (the floor at zero then hid the over-collection), and each
    // split against the same pre-payment balance. Under the lock the second
    // posting waits, and its reads — each a fresh statement under READ
    // COMMITTED — see the first one's committed payment row and balance.
    const [lockedNote] = await tx
      .select()
      .from(notes)
      .where(and(eq(notes.id, note.id), eq(notes.organizationId, note.organizationId), liveNote()))
      .for("update");
    if (!lockedNote) {
      // The note vanished between the caller's read and the lock. Recording a
      // payment with no balance movement would be a ledger that disagrees with
      // itself; throwing rolls back and Stripe will redeliver the webhook.
      throw new Error(`Note ${note.id} not found under organization ${note.organizationId} at posting time`);
    }
    if (input.refuseIfAchDebitInFlight) {
      // A fresh statement after the lock: a claim committed while this
      // transaction waited for the lock is visible here.
      const [inFlight] = await tx
        .select({ id: achDebitAttempts.id, status: achDebitAttempts.status })
        .from(achDebitAttempts)
        .where(
          and(
            eq(achDebitAttempts.organizationId, note.organizationId),
            eq(achDebitAttempts.noteId, note.id),
            inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
          ),
        )
        .limit(1);
      if (inFlight) throw new AchDebitInFlightError(inFlight.id, inFlight.status);
    }
    // The note's own ledger, as it stands under the lock: earlier payments
    // toward this installment, and the last day interest was settled through.
    const ledger = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.organizationId, note.organizationId), eq(payments.noteId, note.id)));
    const alreadyPosted = ledger.find((row) => row.transactionId === transactionId);
    if (alreadyPosted) {
      // The other writer posted this one while we waited for the lock. Answer
      // with its row before anything is measured: its own money is in the
      // balance already.
      return { row: alreadyPosted, created: false } as const;
    }
    // Extra principal is due on no date; the row carries the day it was received.
    const dueDate = extraPrincipal ? now : (lockedNote.nextPaymentDate ?? now);
    const lockedBalanceCents = Math.max(0, decimalDollarsToCents(lockedNote.currentBalance));
    const open = openInstallmentCredit(ledger, lockedNote.nextPaymentDate, scheduledCents);
    const lateFeesOwedCents = await outstandingServicedLateFeesCents(note.organizationId, note.id, tx);
    // Only money that covers the whole balance can be a payoff.
    const payoff =
      !extraPrincipal && amountCents >= lockedBalanceCents
        ? await (await import("../notes/servicedNotePayoff")).payoffAsOfReceipt(tx, lockedNote, ledger, now)
        : null;
    const extraSplit = extraPrincipal ? allocateExtraPrincipal(amountCents, lockedBalanceCents) : undefined;
    if (extraSplit === null) throw new ExtraPrincipalTooMuchError(lockedBalanceCents);
    const split = extraSplit ?? allocateServicedPayment({
      amountCents,
      balanceCents: lockedBalanceCents,
      annualRateBps,
      scheduledCents,
      open,
      lateFeesOwedCents,
      lateFeesInPayoffCents:
        payoff && lateFeesOwedCents > 0
          ? Math.max(0, lateFeesOwedCents - (await lateFeesAfterPayoffDateCents(lockedNote, payoff.payoffDate, tx)))
          : lateFeesOwedCents,
      payoffInterestCents: payoff?.interestCents ?? null,
    });
    const { lateFeeCents } = split;
    if (input.refuseMoreThanPayoff && split.residueCents > 0 && amountCents > split.mostPayableCents) {
      throw new MoreThanPayoffError(amountCents - split.residueCents, lateFeeCents);
    }

    const inserted = await tx
      .insert(payments)
      .values({
        organizationId: note.organizationId,
        noteId: note.id,
        amount: (amountCents / 100).toString(),
        principalAmount: (split.principalCents / 100).toString(),
        interestAmount: (split.interestCents / 100).toString(),
        feeAmount: "0",
        lateFeeAmount: (lateFeeCents / 100).toString(),
        paymentDate,
        dueDate,
        paymentMethod,
        transactionId,
        status: "completed",
      })
      .onConflictDoNothing({ target: payments.transactionId })
      .returning();

    if (inserted.length === 0) {
      // The row we collided with was written by the other writer for THIS
      // note, under this organization. Reading it back with the org
      // predicate means a transaction id that somehow exists under another
      // tenant is a loud error here, never another tenant's payment row
      // returned as this borrower's.
      const [existing] = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.transactionId, transactionId),
            eq(payments.organizationId, note.organizationId),
          ),
        );
      if (!existing) {
        throw new Error(
          `payments.transaction_id ${transactionId} is already recorded outside organization ${note.organizationId} — refusing to post or read it`,
        );
      }
      return { row: existing, created: false } as const;
    }

    const [row] = inserted;

    // The balance the borrower is told, and the event carries, is the one
    // the LOCKED row produced — not the caller's pre-lock snapshot, which a
    // concurrent posting may have moved.
    const newBalanceCents = lockedBalanceCents - split.principalCents;

    // ── Installment rule ──────────────────────────────────────────────
    // Decided from the LOCKED row and written with the balance, in one
    // statement. It used to be a second write after the commit, computed from
    // the caller's snapshot: a payment that got the lock in between saw the
    // new balance with the old due date, and two payments posting together
    // could each move the note to the same month.
    // `notes.monthly_payment` is NOT NULL in the schema; the null branch
    // exists for fixtures and legacy rows and applies the pre-existing
    // behaviour (the event's `isPartial` is null there — no verdict is
    // invented).
    const towardInstallmentCents = open.amountCents + amountCents - lateFeeCents;
    const settled =
      !extraPrincipal && (scheduledCents === null || towardInstallmentCents >= scheduledCents || newBalanceCents === 0);
    const schedule = lockedNote.amortizationSchedule ?? [];
    let installment: InstallmentOutcome = extraPrincipal ? "extra_principal" : "partial";
    let scheduleRowsMarked = 0;
    let nextPaymentDate: Date | null = lockedNote.nextPaymentDate ?? null;
    const installmentPatch: { amortizationSchedule?: typeof schedule; nextPaymentDate?: Date } = {};
    if (settled) {
      // A catch-up moves the note past every installment it funds (DEFECT-0185,
      // founder clarification 2026-12-12), up to those already due; a payment
      // ahead of schedule still moves one (installmentAdvance.ts). The last
      // payment on a note can be smaller than an installment; it moves one.
      const advance = installmentAdvance({
        appliedCents: Math.max(towardInstallmentCents, scheduledCents ?? 0),
        scheduledCents,
        nextPaymentDate: lockedNote.nextPaymentDate ? new Date(lockedNote.nextPaymentDate) : null,
        paidAt: paymentDate,
      });
      if (schedule.some((s) => s.status === "pending")) {
        installmentPatch.amortizationSchedule = markInstallmentsPaid(schedule, advance.installments);
        scheduleRowsMarked = Math.min(advance.installments, schedule.filter((s) => s.status === "pending").length);
        installment = "applied";
      } else {
        installment = "no_schedule_row";
      }
      nextPaymentDate = advance.nextPaymentDate;
      if (nextPaymentDate) installmentPatch.nextPaymentDate = nextPaymentDate;
    }
    const updated = await tx
      .update(notes)
      .set({
        currentBalance: (newBalanceCents / 100).toString(),
        ...installmentPatch,
        // Clear the pending-checkout slot only if it still names THIS session.
        // Clearing unconditionally would wipe the pointer to a newer session
        // that is still open (the one-slot confusion in the other direction).
        ...(lockedNote.pendingCheckoutSessionId === transactionId ? { pendingCheckoutSessionId: null } : {}),
        // Paid down to zero → paid off. Otherwise a DEFAULTED note stays
        // defaulted: a payment on it is money toward a cure, and whether the
        // loan is reinstated is the lender's decision — silently flipping it
        // to active re-armed autopay, reminders and the fee sweep (audit of
        // the fourth follow-up). A payment never consummates a pending
        // note. One rule for every payment path: shared/notes/servicedStatus.ts.
        // Extra principal cures nothing: a note that was late still is.
        status: extraPrincipal ? lockedNote.status : nextServicedStatus(lockedNote.status, newBalanceCents),
        version: (lockedNote.version ?? 1) + 1,
        updatedAt: clock.now(),
      })
      .where(
        and(
          eq(notes.id, note.id),
          eq(notes.organizationId, note.organizationId),
          eq(notes.version, lockedNote.version ?? 1),
        ),
      )
      .returning();
    if (updated.length === 0) {
      throw new Error(`Optimistic lock conflict on note ${note.id} — concurrent update detected`);
    }

    // The Reg-Z application breakdown, in the SAME transaction (D4): the
    // periodic-statement generator sums `payment_applications` only, and
    // refuses the borrower's statement when a posted payment has no row
    // there. Mirror the split this rule just recorded on the payment row —
    // principal / interest from the split, the collected late fee as fees,
    // and the payoff residue as unapplied (it was received and applied to
    // nothing). The buckets sum to the payment amount, as the table's
    // invariant requires.
    await recordPostedPaymentApplication(tx, {
      organizationId: note.organizationId,
      loanId: String(note.id),
      loanType: "note",
      paymentId: String(row.id),
      receivedAt: paymentDate,
      appliedAt: paymentDate,
      appliedToPrincipalCents: split.principalCents,
      appliedToInterestCents: split.interestCents,
      appliedToEscrowCents: 0,
      appliedToFeesCents: lateFeeCents,
      appliedToSuspenseCents: split.residueCents,
    });

    return {
      row,
      created: true,
      remainingBalanceCents: newBalanceCents,
      paidOff: lockedNote.status !== "paid_off" && nextServicedStatus(lockedNote.status, newBalanceCents) === "paid_off",
      lateFeeCents,
      split,
      installment,
      nextPaymentDate,
      paidForDueDate: extraPrincipal ? null : (lockedNote.nextPaymentDate ?? null),
      paymentLinkId: lockedNote.paymentLinkId ?? null,
      around: {
        statusBefore: lockedNote.status,
        nextPaymentDateBefore: lockedNote.nextPaymentDate ?? null,
        statusAfter: updated[0].status,
        nextPaymentDateAfter: nextPaymentDate,
        scheduleRowsMarked,
      } satisfies NoteAroundPayment,
    } as const;
  });

  if (!idempotentResult.created) {
    return { outcome: "already_recorded", payment: idempotentResult.row };
  }
  const { lateFeeCents, split, installment, nextPaymentDate, remainingBalanceCents } = idempotentResult;
  const payment = idempotentResult.row;

  if (installment === "partial") {
    logger.info("borrower_portal_partial_payment_installment_left_pending", {
      metadata: {
        noteId: note.id,
        organizationId: note.organizationId,
        amountCents,
        scheduledCents,
        source,
      },
    });
  }

  // ── Post-commit effects — exactly once, on the winning writer ───────
  // Receipt context for the workflow payload (audit NI-1): the borrower's
  // name/email (notes.borrowerId → the lead, resolved through storage like
  // the due detector does), the org's display name, the on-time streak
  // counted from the ledger this payment just joined, and the next due date
  // the installment rule computed. Best-effort: any failure degrades a field
  // to null (blank render) — the payment is already committed and the emit
  // must still happen.
  let borrowerName: string | null = null;
  let borrowerEmail: string | null = null;
  let orgName: string | null = null;
  let onTimeStreak: number | null = null;
  try {
    if (note.borrowerId != null) {
      const borrower = await storage.getLead(note.organizationId, note.borrowerId);
      borrowerName = borrower
        ? `${borrower.firstName} ${borrower.lastName}`.trim() || null
        : null;
      borrowerEmail = borrower?.email ?? null;
    }
    const org = await storage.getOrganization(note.organizationId);
    orgName = org?.name ?? null;
    onTimeStreak = await countConsecutiveOnTimePayments(
      note.organizationId,
      note.id,
      noteGracePeriodDays(note.gracePeriodDays) ?? 0,
    );
  } catch (err) {
    logger.warn("borrower_portal_payment workflow-context resolution failed (emitting with nulls)", {
      metadata: {
        organizationId: note.organizationId,
        noteId: note.id,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }

  emitBorrowerPaymentReceived({
    organizationId: note.organizationId,
    noteId: note.id,
    paymentId: payment.id,
    amountCents,
    principalCents: split.principalCents,
    interestCents: split.interestCents,
    lateFeeCents,
    scheduledPaymentCents: scheduledCents,
    // The stored schedule date, NOT the `?? now` fallback used for the
    // late-fee math — a missing due date stays null in the event.
    dueDate: idempotentResult.paidForDueDate,
    paymentDate,
    remainingBalanceCents,
    paymentMethod,
    installmentSettled: installment !== "partial",
    extraPrincipal,
    source,
    borrowerName,
    borrowerEmail,
    orgName,
    onTimeStreak,
    nextDueDate: nextPaymentDate,
  });

  if (split.residueCents > 0) {
    await reportUnappliedOverpayment({
      organizationId: note.organizationId,
      noteId: note.id,
      paymentId: payment.id,
      transactionId,
      unappliedCents: split.residueCents,
      source,
    });
  }

  turnOffPaymentLink(note, idempotentResult.paymentLinkId);

  if (idempotentResult.paidOff) void tellTeamNotePaidOff({ orgId: note.organizationId, noteId: note.id, paymentId: payment.id });

  // Activation telemetry. First borrower payment received. Idempotent
  // FIRST-occurrence on (org, eventName).
  try {
    const { recordActivationEventAsync } = await import("../activation");
    recordActivationEventAsync({
      orgId: note.organizationId,
      userId: null,
      eventName: "first_borrower_payment_received",
      eventValue: { paymentId: payment.id, noteId: note.id, amount: amountCents / 100 },
    });
  } catch {
    /* non-fatal */
  }

  const receiptEmailed = input.sendReceipt && await sendBorrowerPaymentReceipt(note, {
    amountCents,
    remainingBalanceCents,
    nextPaymentDate,
    installment,
    paymentDate,
    unappliedCents: split.residueCents,
  });

  return {
    outcome: "posted",
    payment,
    amountCents,
    principalCents: split.principalCents,
    interestCents: split.interestCents,
    lateFeeCents,
    remainingBalanceCents,
    unappliedCents: split.residueCents,
    installment,
    nextPaymentDate,
    receiptEmailed,
    note: idempotentResult.around,
  };
}

/**
 * Turn off the link still out for this note: a payment is recorded, or its
 * terms changed, so it asks for the wrong amount. Done at Stripe after the
 * answer is sent; the service never throws.
 */
export function turnOffPaymentLink(note: { id: number; organizationId: number }, paymentLinkId: string | null | undefined): void {
  if (!paymentLinkId) return;
  void import("./notePaymentLink").then(({ withdrawNotePaymentLink }) =>
    withdrawNotePaymentLink({ id: note.id, organizationId: note.organizationId, paymentLinkId }),
  );
}

/**
 * Tell the lender about money received beyond the payoff and applied to
 * nothing (DEFECT-0098). One notice for every rail: card, hand-recorded and
 * autopay. Never throws; the payment is already posted.
 */
async function reportUnappliedOverpayment(p: {
  organizationId: number;
  noteId: number;
  paymentId: number;
  transactionId: string;
  unappliedCents: number;
  source: ServicedPaymentSource | "ach_autopay";
}): Promise<void> {
  const excess = (p.unappliedCents / 100).toFixed(2);
  logger.warn("borrower_payment_unapplied_overpayment", { metadata: { ...p } });
  try {
    await storage.logActivity({
      organizationId: p.organizationId,
      action: "borrower_payment_unapplied_overpayment",
      entityType: "note",
      entityId: p.noteId,
      description:
        `Borrower payment ${p.transactionId} exceeded the payoff by $${excess}. ` +
        `The excess is included in the recorded payment amount but was not applied to the note — refund it or apply it by hand.`,
    });
  } catch (err) {
    logger.error(
      "borrower_payment_unapplied_overpayment_not_logged",
      err instanceof Error ? err : undefined,
      { metadata: { organizationId: p.organizationId, noteId: p.noteId, unappliedCents: p.unappliedCents } },
    );
  }
}

// ─────────────────────────────────────────────────────────────────────
// Receipt
// ─────────────────────────────────────────────────────────────────────

/**
 * Send the borrower one receipt for a payment that is ALREADY posted.
 *
 * WHO COLLECTED IT. The charge is a direct charge on the lender's own
 * connected processor (founder ruling 2026-07-29, "be the rail, not the
 * provider") — RangeMeridian never held this money and took no cut of it. The
 * receipt says so, and names the lender when the org has a name on file; it
 * degrades to "your lender" rather than inventing one.
 *
 * COUNTERPARTY lane (founder decision 2026-07-17): the lender org owns this
 * message — their borrower, their charge, their identity. No connected
 * identity → honest refusal from emailService, no platform fallback.
 *
 * Never throws; a mail failure must not roll back or re-post the payment.
 */
async function sendBorrowerPaymentReceipt(
  note: Note,
  posted: {
    amountCents: number;
    remainingBalanceCents: number;
    nextPaymentDate: Date | null;
    installment: InstallmentOutcome;
    paymentDate: Date;
    unappliedCents: number;
  },
): Promise<boolean> {
  try {
    const borrower = note.borrowerId
      ? await storage.getLead(note.organizationId, note.borrowerId)
      : null;
    const borrowerEmail = borrower?.email;
    if (!borrowerEmail) return false;

    const { emailService } = await import("../emailService");
    const lenderOrg = await storage.getOrganization(note.organizationId);
    const collector = lenderOrg?.name?.trim() || "your lender";
    const amount = (posted.amountCents / 100).toFixed(2);
    const remaining = (posted.remainingBalanceCents / 100).toFixed(2);
    const paidOff = posted.remainingBalanceCents <= 0;
    const nextDue = paidOff
      ? "Paid in full!"
      : posted.nextPaymentDate
        ? posted.nextPaymentDate.toLocaleDateString()
        : "See your loan details";
    const partialLine =
      posted.installment === "partial"
        ? "This was a partial payment. Your current installment remains open and its due date has not changed."
        : null;
    const unappliedLine =
      posted.unappliedCents > 0
        ? `Your payment was $${(posted.unappliedCents / 100).toFixed(2)} more than the remaining payoff. That amount was not applied to your loan — ${collector} will return it or contact you about it.`
        : null;
    const custodyLine = `This payment was collected by ${collector}. RangeMeridian is the software your lender uses — it doesn't hold your payment or take a share of it.`;

    const result = await emailService.sendEmail({
      organizationId: note.organizationId,
      purpose: "counterparty",
      to: borrowerEmail,
      subject: `Payment Receipt — $${amount}`,
      html: `
        <h2>Payment Receipt</h2>
        <p>Thank you for your payment.</p>
        <ul>
          <li><strong>Amount Paid:</strong> $${amount}</li>
          <li><strong>Paid To:</strong> ${collector}</li>
          <li><strong>Payment Date:</strong> ${posted.paymentDate.toLocaleDateString()}</li>
          <li><strong>Remaining Balance:</strong> $${remaining}</li>
          <li><strong>Next Payment Due:</strong> ${nextDue}</li>
        </ul>
        ${partialLine ? `<p>${partialLine}</p>` : ""}
        ${unappliedLine ? `<p>${unappliedLine}</p>` : ""}
        <p>${custodyLine}</p>
        <p>If you have questions about your account, please contact your lender.</p>
      `,
      text: [
        "Payment Receipt",
        "",
        `Amount Paid: $${amount}`,
        `Paid To: ${collector}`,
        `Payment Date: ${posted.paymentDate.toLocaleDateString()}`,
        `Remaining Balance: $${remaining}`,
        `Next Payment Due: ${nextDue}`,
        ...(partialLine ? ["", partialLine] : []),
        ...(unappliedLine ? ["", unappliedLine] : []),
        "",
        custodyLine,
      ].join("\n"),
    });

    if (result.success) {
      logger.info("borrower_payment_receipt_sent", {
        metadata: { organizationId: note.organizationId, noteId: note.id },
      });
      return true;
    }
    // sendEmail RETURNS a refusal (it does not throw). Log what actually
    // happened — the payment is recorded and must not be rolled back for it.
    logger.warn("borrower_payment_receipt_not_sent", {
      metadata: {
        organizationId: note.organizationId,
        noteId: note.id,
        errorType: result.errorType,
        error: result.error,
      },
    });
    return false;
  } catch (err) {
    logger.warn("borrower_payment_receipt_failed", {
      metadata: {
        organizationId: note.organizationId,
        noteId: note.id,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────
// Q8 Money Ledger P1 — the kernel is the ONE writer of the serviced-note
// book. The ACH settlement / ACH return / card-refund writers and the
// dispute flagger used to be private copies inside achAutopay.ts,
// webhookHandlers.ts and connectDisputes.ts; they live here now, and those
// files delegate. Behaviour is preserved exactly (design §3-P1, D4),
// with ONE deliberate change, named in the PR body: the ACH reversal path
// gains the organization predicates it was missing (S0-confirmed hazard,
// design §1.4 item 2) — the original-row select, the reversal read-back,
// the status flip, and the note lock/update are all org-scoped now, as is
// the ACH settlement's conflict read-back.
// ─────────────────────────────────────────────────────────────────────

/** The note fields the ACH settlement rule reads (structural — the autopay store's AutopayNote satisfies it). */
export interface ServicedNoteSettlementNote {
  id: number;
  organizationId: number;
  status: string;
  currentBalance: string;
  interestRate: string;
  monthlyPayment: string;
  lateFee: string | null;
  gracePeriodDays: number | null;
  nextPaymentDate: Date | null;
  /** What the debit carried besides the installment. The locked row's terms are used when it is there. */
  serviceFee?: string | null;
  taxEscrowEnabled?: boolean | null;
  monthlyTaxEscrow?: string | null;
}

export interface ServicedNoteSettlementInput {
  note: ServicedNoteSettlementNote;
  attempt: { amountCents: number; dueDate: Date };
  paymentIntentId: string;
  settledAt: Date;
}

export interface ServicedNoteSettlementResult {
  paymentId: number;
  /** false = the ledger row for this PaymentIntent already existed. */
  created: boolean;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  lateFeeCents: number;
  /** The service fee and tax escrow the debit carried, and money applied to nothing. */
  serviceFeeCents: number;
  escrowCents: number;
  unappliedCents: number;
  remainingBalanceCents: number;
  /** With the payments before it, this debit covers the scheduled installment. */
  installmentSettled: boolean;
  dueDate: Date | null;
  paymentDate: Date;
}

export interface ServicedNoteAchReversalInput {
  /** The attempt's organization — every read and write below is scoped to it. */
  organizationId: number;
  /** The settled payment row the attempt posted (ach_debit_attempts.payment_id). */
  paymentId: number | null;
  /** `<paymentIntentId>:return` — computed by the caller via achAutopay's reversalTransactionId, whose format this module does not restate. */
  reversalTransactionId: string;
  returnCode: { code: string; description: string };
  returnedAt: Date;
}

export interface ServicedNoteReversalResult {
  reversalPaymentId: number | null;
  /** false = the reversal row already existed (nothing was double-posted). */
  created: boolean;
  /** The installment the note asks for again; null when its date was left alone. */
  dueAgainOn: Date | null;
}

/** One reversing row to append for a card refund (negative cents throughout), as derived by the caller's refund split. */
export interface ServicedNoteRefundReversal {
  refundId: string;
  postedAt: Date;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  feeCents: number;
  lateFeeCents: number;
}

export interface ServicedNoteCardRefundInput {
  /** The original payment row, already ownership-verified by the webhook caller (signature/ownership checks stay with the caller — design §4.1). */
  original: Payment;
  /** The Stripe charge id, for error messages. */
  chargeId: string;
  reversals: ServicedNoteRefundReversal[];
  /** The reversal transaction id for a refund id — the encoder stays with its reader in form1098Batch; the caller passes it in so this writer cannot drift from that reader. */
  reversalTransactionIdFor: (refundId: string) => string;
  /** Why the money went back, when it was not a refund the lender made. */
  reasonFor?: (refundId: string) => string;
}

/**
 * Post the card-refund reversal rows for a borrower payment and restore the
 * note's principal, in ONE transaction. Moved verbatim from
 * webhookHandlers.processBorrowerPaymentRefund (Q8 P1); the caller keeps
 * the session lookup, the org-mismatch refusal, the already-reversed
 * pre-check and the refund split (deriveRefundReversals).
 *
 * Refunds and a lost dispute can arrive in any order, or at once, so the note
 * is locked before anything is written, and never more than what is left of
 * the payment comes off the book.
 */
export async function postServicedNoteCardRefundReversals(
  input: ServicedNoteCardRefundInput,
): Promise<{ restoredPrincipalCents: number }> {
  const { original, chargeId, reversals, reversalTransactionIdFor } = input;
  const reasonFor = input.reasonFor ?? ((refundId: string) => `Refunded on the lender's Stripe account (refund ${refundId})`);
  const restored = await withTransaction(async (tx) => {
    let restored = 0;
    const [locked] = await tx
      .select()
      .from(notes)
      .where(and(eq(notes.id, original.noteId), eq(notes.organizationId, original.organizationId)))
      .for('update');
    const prefix = reversalTransactionIdFor('');
    const left = {
      amountCents: centsFromDecimal(original.amount),
      principalCents: centsFromDecimal(original.principalAmount),
      interestCents: centsFromDecimal(original.interestAmount),
      feeCents: centsFromDecimal(original.feeAmount),
      lateFeeCents: centsFromDecimal(original.lateFeeAmount),
    };
    const takeOff = (row: typeof left) => {
      for (const part of Object.keys(left) as Array<keyof typeof left>) left[part] += row[part];
    };
    const onBook = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.organizationId, original.organizationId), eq(payments.noteId, original.noteId), like(payments.transactionId, `${prefix}%`)));
    for (const row of onBook) {
      if (!row.transactionId?.startsWith(prefix)) continue; // `_` in a Stripe id is a LIKE wildcard
      takeOff({
        amountCents: centsFromDecimal(row.amount),
        principalCents: centsFromDecimal(row.principalAmount),
        interestCents: centsFromDecimal(row.interestAmount),
        feeCents: centsFromDecimal(row.feeAmount),
        lateFeeCents: centsFromDecimal(row.lateFeeAmount),
      });
    }
    for (const asked of reversals) {
      if (left.amountCents <= 0) break;
      // The last of the payment comes off as exactly what is left of each part.
      const rev =
        -asked.amountCents < left.amountCents
          ? asked
          : {
              ...asked,
              amountCents: -left.amountCents,
              principalCents: -left.principalCents,
              interestCents: -left.interestCents,
              feeCents: -left.feeCents,
              lateFeeCents: -left.lateFeeCents,
            };
      const inserted = await tx
        .insert(payments)
        .values({
          organizationId: original.organizationId,
          noteId: original.noteId,
          amount: (rev.amountCents / 100).toString(),
          principalAmount: (rev.principalCents / 100).toString(),
          interestAmount: (rev.interestCents / 100).toString(),
          feeAmount: (rev.feeCents / 100).toString(),
          lateFeeAmount: (rev.lateFeeCents / 100).toString(),
          paymentDate: rev.postedAt,
          // Same period as the payment it reverses.
          dueDate: original.dueDate,
          paymentMethod: 'card_refund',
          transactionId: reversalTransactionIdFor(rev.refundId),
          // 'completed' means POSTED, not "money received". The tax
          // collectors read only posted rows, so a reversal that is not
          // marked completed would never reach Form 1098 and Box 1 would go
          // on reporting interest that was handed back.
          status: 'completed',
          failureReason: reasonFor(rev.refundId),
          processedAt: rev.postedAt,
        })
        // No conflict TARGET on purpose — a deliberate choice, not a
        // partial-index workaround: migration 0023's PARTIAL unique index
        // was replaced by migration 0262's FULL UNIQUE constraint on
        // transaction_id (S0 Item 2, staging-verified), so the bare form
        // and a targeted form are both valid today. The bare form is kept
        // as-is from the pre-kernel writer (P1 preserves behaviour); the
        // caller's pre-check is the primary idempotency guard and this is
        // the race backstop.
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) continue; // already posted by a redelivery
      restored += -rev.principalCents;
      takeOff(rev);

      // The reversal's own application breakdown, in the SAME transaction
      // (D4): a reversal row is itself a 'completed' posting, so without a
      // mirror row the statement generator would refuse the refund cycle's
      // statement as undescribed money movement. The reversal's split is
      // already negative; the applications table carries a single fees
      // bucket, so the fee and late-fee parts combine there. The original
      // payment's breakdown stays in its own cycle — this row nets the
      // refund in the cycle it happened.
      await recordPostedPaymentApplication(tx, {
        organizationId: original.organizationId,
        loanId: String(original.noteId),
        loanType: 'note',
        paymentId: String(inserted[0].id),
        receivedAt: rev.postedAt,
        appliedAt: rev.postedAt,
        appliedToPrincipalCents: rev.principalCents,
        appliedToInterestCents: rev.interestCents,
        appliedToEscrowCents: 0,
        appliedToFeesCents: rev.feeCents + rev.lateFeeCents,
        appliedToSuspenseCents: 0,
      });
    }

    if (restored !== 0) {
      if (locked) {
        const newBalance = Number(locked.currentBalance) + restored / 100;
        const updated = await tx
          .update(notes)
          .set({
            currentBalance: String(Math.max(0, newBalance)),
            // A refund can un-pay-off a note. Leaving it 'paid_off' would
            // tell the lender a balance they are still owed is settled.
            //
            // ONLY 'paid_off' may be lifted, and the guard is the whole
            // point: `newBalance > 0 ? 'active' : …` would ALSO reset a
            // note sitting in 'late', 'delinquent' or 'defaulted' back to
            // 'active', silently clearing a delinquency state the product
            // reads as truth (routes-finance.ts reads 'defaulted';
            // routes-today.ts reads 'late'/'delinquent'). A refund says
            // nothing about whether the borrower is current. Same guard,
            // same reason, as achAutopay.ts's ACH-return reversal.
            status:
              newBalance > 0 && locked.status === 'paid_off'
                ? 'active'
                : locked.status,
            version: (locked.version ?? 1) + 1,
            updatedAt: clock.now(),
          })
          .where(and(eq(notes.id, original.noteId), eq(notes.organizationId, original.organizationId), eq(notes.version, locked.version ?? 1)))
          .returning();
        if (updated.length === 0) {
          throw new Error(`Optimistic lock conflict on note ${original.noteId} while reversing refund ${chargeId}`);
        }
      }
    }
    return restored;
  });
  return { restoredPrincipalCents: restored };
}

export async function postServicedNoteSettlement(
input: ServicedNoteSettlementInput,
): Promise<ServicedNoteSettlementResult> {
  const { note, attempt, paymentIntentId, settledAt } = input;
  const amountCents = attempt.amountCents;
  const annualRateBps = percentStringToBps(note.interestRate);

  const dueDate = attempt.dueDate;
  // Late fees (founder ruling 2026-09-29 #6, DEFECT-0099). A settlement
  // landing after grace records that installment's fee as ASSESSED (the
  // shared ledger; idempotent with the daily job). It COLLECTS nothing: the
  // debit is the scheduled installment plus service fee and escrow, so no
  // part of it is above the installment — the fee stays owed rather than
  // being written as "collected" out of money that went to principal and
  // interest. An unstated grace period still means no fee at all.
  await assessServicedNoteLateFee(
    {
      id: note.id,
      organizationId: note.organizationId,
      nextPaymentDate: dueDate,
      gracePeriodDays: note.gracePeriodDays,
      lateFee: note.lateFee,
      monthlyPayment: note.monthlyPayment,
      // The sweep's status rule applies here too: an accelerated note
      // accrues no monthly fee (audit of the fourth follow-up).
      status: note.status,
    },
    settledAt,
  );
  const lateFeeCents = 0;

  const outcome = await withTransaction(async (tx) => {
    // Lock the note FIRST and split against the locked balance (DEFECT-0185
    // residue; the same order as postServicedNotePayment). Inserting the
    // payment row first takes the note's foreign-key share lock, and two
    // postings that both hold it and then both want FOR UPDATE deadlock
    // (40P01); and the caller's snapshot balance is stale once another
    // posting on the note has committed.
    const [locked] = await tx
      .select()
      .from(notes)
      .where(and(eq(notes.id, note.id), eq(notes.organizationId, note.organizationId), liveNote()))
      .for("update");
    const terms = locked ?? note;
    const scheduledCents = centsFromDecimal(terms.monthlyPayment);
    // The debit is the installment plus escrow plus the service fee, and its
    // amount was fixed when it was submitted. The escrow and the fee come out
    // first and are recorded as what they are; the rest is the installment.
    // Payments already on the ledger toward the installment this debit moves
    // the note past: the debit asked only for the rest of it, and the month's
    // interest is taken once.
    const ledger = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.organizationId, note.organizationId), eq(payments.noteId, note.id)));
    const open = openInstallmentCredit(ledger, locked?.nextPaymentDate ?? dueDate, scheduledCents);
    const parts = splitDebitIntoParts(amountCents, terms, open);
    const split = allocateServicedPayment({
      amountCents: parts.installmentCents,
      balanceCents: Math.max(0, centsFromDecimal(terms.currentBalance)),
      annualRateBps,
      scheduledCents,
      open,
      // This rail collects no late fee (above), and a scheduled debit is an
      // installment, never a payoff.
      lateFeesOwedCents: 0,
      payoffInterestCents: null,
    });
    const inserted = await tx
      .insert(payments)
      .values({
        organizationId: note.organizationId,
        noteId: note.id,
        amount: (amountCents / 100).toString(),
        principalAmount: (split.principalCents / 100).toString(),
        interestAmount: (split.interestCents / 100).toString(),
        feeAmount: (parts.serviceFeeCents / 100).toString(),
        lateFeeAmount: (lateFeeCents / 100).toString(),
        paymentDate: settledAt,
        dueDate,
        paymentMethod: "ach",
        transactionId: paymentIntentId,
        status: "completed",
        processedAt: settledAt,
      })
      .onConflictDoNothing({ target: payments.transactionId })
      .returning();

    if (inserted.length === 0) {
      // Layer 3 firing: this settlement was already posted. Return the
      // existing row and touch NOTHING — no second balance move.
      const [existing] = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.transactionId, paymentIntentId),
            eq(payments.organizationId, note.organizationId),
          ),
        );
      if (!existing) {
        throw new Error(
          `postSettlement: conflict on transactionId=${paymentIntentId} but no existing payment row found`,
        );
      }
      // A replay reports what the FIRST posting recorded, read from its row,
      // and the balance as it stands — not a split recomputed now, against a
      // balance that posting already moved.
      return {
        paymentId: existing.id,
        created: false,
        principalCents: centsFromDecimal(existing.principalAmount),
        interestCents: centsFromDecimal(existing.interestAmount),
        ...(await bucketsOffThePaymentRow(tx, existing)),
        remainingBalanceCents: centsFromDecimal((locked ?? note).currentBalance),
        // The ledger already holds this debit's row.
        installmentSettled: paidTowardInstallmentCents(ledger, dueDate) >= scheduledCents,
        paidOff: false,
        locked: undefined,
        nextPaymentDate: null,
      };
    }

    const [row] = inserted;

    // Balance move under the same optimistic lock the card path uses.
    let remainingBalanceCents = Math.max(0, centsFromDecimal(note.currentBalance) - split.principalCents);
    let nextPaymentDate: Date | null = null;
    if (locked) {
      const lockedBalanceCents = centsFromDecimal(locked.currentBalance);
      remainingBalanceCents = Math.max(0, lockedBalanceCents - split.principalCents);
      // An autopay debit is ONE period's (its `periodKey`), and its amount
      // carries escrow and the service fee — so it moves the note exactly one
      // installment, never a count read off the amount (DEFECT-0185: only a
      // lump-sum posting funds several).
      const nextDue = locked.nextPaymentDate
        ? addMonths(new Date(locked.nextPaymentDate), 1)
        : addMonths(settledAt, 1);
      nextPaymentDate = nextDue;
      const schedule = locked.amortizationSchedule ?? [];
      const updatedSchedule = markInstallmentsPaid(schedule, 1);

      const updated = await tx
        .update(notes)
        .set({
          currentBalance: (remainingBalanceCents / 100).toString(),
          // A settlement on a note the lender has since accelerated leaves
          // it defaulted; reinstatement is the lender's call (the same
          // rule as postServicedNotePayment — audit of the fourth follow-up).
          // A settlement never consummates a pending note. One rule for
          // every payment path: shared/notes/servicedStatus.ts.
          status: nextServicedStatus(locked.status, remainingBalanceCents),
          nextPaymentDate: nextDue,
          amortizationSchedule: updatedSchedule,
          // Escrow collected is held for the property's taxes: it joins the
          // balance the escrow analysis and the tax screens read.
          ...(parts.escrowCents > 0
            ? { taxEscrowBalance: ((centsFromDecimal(locked.taxEscrowBalance) + parts.escrowCents) / 100).toString() }
            : {}),
          version: (locked.version ?? 1) + 1,
          updatedAt: clock.now(),
        })
        .where(and(eq(notes.id, note.id), eq(notes.organizationId, note.organizationId), eq(notes.version, locked.version ?? 1)))
        .returning();
      if (updated.length === 0) {
        throw new Error(`Optimistic lock conflict on note ${note.id} — concurrent update detected`);
      }
    }

    // The Reg-Z application breakdown, in the SAME transaction (D4):
    // mirror the split this settlement just recorded on the payment row,
    // so the periodic-statement generator can describe the payment
    // instead of refusing the borrower's statement for the cycle. The fees
    // bucket is the service fee (this rail collects no late fee, by the rule
    // above); the residue is received-but-unapplied.
    await recordPostedPaymentApplication(tx, {
      organizationId: note.organizationId,
      loanId: String(note.id),
      loanType: "note",
      paymentId: String(row.id),
      receivedAt: settledAt,
      appliedAt: settledAt,
      appliedToPrincipalCents: split.principalCents,
      appliedToInterestCents: split.interestCents,
      appliedToEscrowCents: parts.escrowCents,
      appliedToFeesCents: parts.serviceFeeCents + lateFeeCents,
      appliedToSuspenseCents: split.residueCents,
    });

    return {
      paymentId: row.id,
      created: true,
      principalCents: split.principalCents,
      interestCents: split.interestCents,
      serviceFeeCents: parts.serviceFeeCents,
      escrowCents: parts.escrowCents,
      unappliedCents: split.residueCents,
      remainingBalanceCents,
      installmentSettled: paidTowardInstallmentCents(ledger, dueDate) + parts.installmentCents >= scheduledCents,
      paidOff: !!locked && locked.status !== "paid_off" && nextServicedStatus(locked.status, remainingBalanceCents) === "paid_off",
      locked,
      nextPaymentDate,
    };
  });

  if (outcome.created) turnOffPaymentLink(note, outcome.locked?.paymentLinkId);
  if (outcome.paidOff) void tellTeamNotePaidOff({ orgId: note.organizationId, noteId: note.id, paymentId: outcome.paymentId });

  // Money the note could not take: tell the lender and the borrower, once, the
  // way a card payment does (DEFECT-0098). The debit is capped at what is
  // owed, so this is a note paid down while its debit was in flight.
  if (outcome.created && outcome.unappliedCents > 0) {
    await reportUnappliedOverpayment({
      organizationId: note.organizationId,
      noteId: note.id,
      paymentId: outcome.paymentId,
      transactionId: paymentIntentId,
      unappliedCents: outcome.unappliedCents,
      source: "ach_autopay",
    });
    if (outcome.locked) {
      await sendBorrowerPaymentReceipt(outcome.locked, {
        amountCents,
        remainingBalanceCents: outcome.remainingBalanceCents,
        nextPaymentDate: outcome.nextPaymentDate,
        installment: "applied",
        paymentDate: settledAt,
        unappliedCents: outcome.unappliedCents,
      });
    }
  }

  return {
    paymentId: outcome.paymentId,
    created: outcome.created,
    amountCents,
    principalCents: outcome.principalCents,
    interestCents: outcome.interestCents,
    lateFeeCents,
    serviceFeeCents: outcome.serviceFeeCents,
    escrowCents: outcome.escrowCents,
    unappliedCents: outcome.unappliedCents,
    remainingBalanceCents: Math.max(0, outcome.remainingBalanceCents),
    installmentSettled: outcome.installmentSettled,
    dueDate,
    paymentDate: settledAt,
  };
}

/**
 * The parts of a posted payment that are not principal, interest or a late
 * fee: the service fee from the payment row, the escrow and the unapplied
 * residue from its application row (`payments` has no column for either).
 */
async function bucketsOffThePaymentRow(
  tx: PrimaryDb,
  payment: Payment,
): Promise<{ serviceFeeCents: number; escrowCents: number; unappliedCents: number }> {
  const [application] = await tx
    .select()
    .from(paymentApplications)
    .where(
      and(
        eq(paymentApplications.organizationId, payment.organizationId),
        eq(paymentApplications.paymentId, String(payment.id)),
      ),
    );
  return {
    serviceFeeCents: centsFromDecimal(payment.feeAmount),
    escrowCents: application?.appliedToEscrowCents ?? 0,
    unappliedCents: application?.appliedToSuspenseCents ?? 0,
  };
}

export async function postServicedNoteAchReversal(
  input: ServicedNoteAchReversalInput,
): Promise<ServicedNoteReversalResult> {
  const { organizationId, paymentId, reversalTransactionId, returnCode, returnedAt } = input;

  return withTransaction(async (tx) => {
    // The note's row lock first, as every posting on it takes.
    const [note] = await tx
      .select()
      .from(notes)
      .where(
        and(
          eq(notes.organizationId, organizationId),
          inArray(notes.id, tx.select({ id: payments.noteId }).from(payments).where(and(eq(payments.id, paymentId ?? 0), eq(payments.organizationId, organizationId)))),
        ),
      )
      .for("update");
    const [original] = paymentId
      ? await tx
          .select()
          .from(payments)
          .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)))
      : [];
    if (!original) {
      // Nothing posted ⇒ nothing to reverse. Refusing to invent a row.
      return { reversalPaymentId: null, created: false, dueAgainOn: null };
    }
    const reason = `ACH Return ${returnCode.code}: ${returnCode.description}`;
    const goesBack = note ? await returnedInstallmentGoesBack(tx, note, original) : false;
    const { reversal, created } = await reverseWholePayment(tx, original, {
      transactionId: reversalTransactionId,
      paymentMethod: ACH_RETURN_METHOD,
      reversalStatus: "completed",
      originalStatus: "failed",
      reversalReason: reason,
      originalReason: reason,
      datedAt: returnedAt,
      processedAt: returnedAt,
      ...(goesBack
        ? {
            restore: {
              nextPaymentDate: original.dueDate,
              amortizationSchedule: unmarkInstallmentsPaid(note.amortizationSchedule ?? [], 1),
            },
          }
        : {}),
    });
    return {
      reversalPaymentId: reversal?.id ?? null,
      created,
      // Already reversed: the date says whether that pass moved it.
      dueAgainOn: goesBack || (!created && note?.nextPaymentDate?.getTime() === original.dueDate.getTime()) ? original.dueDate : null,
    };
  });
}

/**
 * Is the installment a returned debit paid the one the note should ask for
 * again? Only when the note stands exactly one step past it: then nothing
 * later was paid and nobody has set the date since. A debit already on its way
 * for the next installment counts as later, because it settles against that
 * one. Otherwise the date stays and the lender is told an installment is owed.
 */
async function returnedInstallmentGoesBack(tx: PrimaryDb, note: Note, original: Payment): Promise<boolean> {
  if (note.status !== "paid_off" && !servicedNoteTakesPayment(note.status)) return false;
  const moved = installmentsPaidBetween({ before: original.dueDate, after: note.nextPaymentDate, paidAt: original.paymentDate });
  if (moved?.installments !== 1) return false;
  const [onItsWay] = await tx
    .select({ id: achDebitAttempts.id })
    .from(achDebitAttempts)
    .where(
      and(
        eq(achDebitAttempts.organizationId, note.organizationId),
        eq(achDebitAttempts.noteId, note.id),
        inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
      ),
    )
    .limit(1);
  return !onItsWay;
}

interface WholePaymentReversal {
  /** The reversing row's unique identity: the same payment is taken back once. */
  transactionId: string;
  paymentMethod: string;
  reversalStatus: string;
  originalStatus: string;
  reversalReason: string;
  originalReason: string;
  /** The day the reversing row and its breakdown are dated. */
  datedAt: Date;
  processedAt: Date;
  /** The status to put back, when it is known. Without it a paid-off note reopens and any other keeps its status. */
  status?: string;
  /** What else goes back on the note besides the principal and the escrow. */
  restore?: Partial<Pick<typeof notes.$inferInsert, "nextPaymentDate" | "amortizationSchedule">>;
}

/**
 * Take one whole payment back out of the serviced book, in the caller's
 * transaction: a negative row beside it (never a delete), the original marked,
 * the principal and escrow restored on the locked note, and the negative
 * breakdown the statements read. An ACH return and a payment the lender takes
 * back by hand both come through here.
 */
async function reverseWholePayment(
  tx: PrimaryDb,
  original: Payment,
  rev: WholePaymentReversal,
): Promise<{ reversal: Payment | null; created: boolean }> {
  const { organizationId } = original;
  const principalCents = centsFromDecimal(original.principalAmount);
  const interestCents = centsFromDecimal(original.interestAmount);
  const lateFeeCents = centsFromDecimal(original.lateFeeAmount);
  const amountCents = centsFromDecimal(original.amount);
  // The whole payment came back, so every part of it is taken back out.
  const { serviceFeeCents, escrowCents, unappliedCents } = await bucketsOffThePaymentRow(tx, original);

  const inserted = await tx
    .insert(payments)
    .values({
      organizationId,
      noteId: original.noteId,
      amount: (-amountCents / 100).toString(),
      principalAmount: (-principalCents / 100).toString(),
      interestAmount: (-interestCents / 100).toString(),
      feeAmount: (-serviceFeeCents / 100).toString(),
      lateFeeAmount: (-lateFeeCents / 100).toString(),
      paymentDate: rev.datedAt,
      dueDate: original.dueDate,
      paymentMethod: rev.paymentMethod,
      transactionId: rev.transactionId,
      status: rev.reversalStatus,
      failureReason: rev.reversalReason,
      processedAt: rev.processedAt,
    })
    .onConflictDoNothing({ target: payments.transactionId })
    .returning();

  if (inserted.length === 0) {
    // Already reversed. Exactly-once holds.
    const [existing] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.transactionId, rev.transactionId), eq(payments.organizationId, organizationId)));
    return { reversal: existing ?? null, created: false };
  }

  const [reversal] = inserted;

  // The original row is now historically false as a *received* payment.
  // Mark it (with the reason) rather than deleting it — the reversal pair IS
  // the audit trail.
  await tx
    .update(payments)
    .set({ status: rev.originalStatus, failureReason: rev.originalReason })
    .where(and(eq(payments.id, original.id), eq(payments.organizationId, organizationId)));

  // Restore the principal we had applied, under the optimistic lock.
  const [locked] = await tx
    .select()
    .from(notes)
    .where(and(eq(notes.id, original.noteId), eq(notes.organizationId, organizationId)))
    .for("update");
  if (locked) {
    const restoredCents = centsFromDecimal(locked.currentBalance) + principalCents;
    const updated = await tx
      .update(notes)
      .set({
        currentBalance: (restoredCents / 100).toString(),
        status: rev.status ?? (restoredCents > 0 && locked.status === "paid_off" ? "active" : locked.status),
        ...rev.restore,
        ...(escrowCents !== 0
          ? { taxEscrowBalance: ((centsFromDecimal(locked.taxEscrowBalance) - escrowCents) / 100).toString() }
          : {}),
        version: (locked.version ?? 1) + 1,
        updatedAt: clock.now(),
      })
      .where(
        and(
          eq(notes.id, original.noteId),
          eq(notes.organizationId, organizationId),
          eq(notes.version, locked.version ?? 1),
        ),
      )
      .returning();
    if (updated.length === 0) {
      throw new Error(`Optimistic lock conflict reversing note ${original.noteId}`);
    }
  }

  // The reversal's own application breakdown, negative, in the SAME
  // transaction (D4): the statement generator adds up this table, so without a
  // mirror row it would refuse the cycle's statement as undescribed money
  // movement, or go on showing the payment. The original payment's breakdown
  // stays as it was, and the sums across both net to the truth.
  await recordPostedPaymentApplication(tx, {
    organizationId,
    loanId: String(original.noteId),
    loanType: "note",
    paymentId: String(reversal.id),
    receivedAt: rev.datedAt,
    appliedAt: rev.datedAt,
    appliedToPrincipalCents: -principalCents,
    appliedToInterestCents: -interestCents,
    appliedToEscrowCents: -escrowCents,
    appliedToFeesCents: -(serviceFeeCents + lateFeeCents),
    appliedToSuspenseCents: -unappliedCents,
  });

  return { reversal, created: true };
}

export interface ReverseHandRecordedPaymentInput {
  organizationId: number;
  paymentId: number;
  reason: HandReversalReason;
  /** The note around the payment, kept when it was recorded. Null when nothing was kept. */
  around: NoteAroundPayment | null;
  now?: Date;
}

export type ReverseHandRecordedPaymentResult =
  | { outcome: "not_found" }
  | { outcome: "refused"; code: string; message: string }
  | { outcome: "already_reversed"; reversal: Payment }
  | {
      outcome: "reversed";
      reversal: Payment;
      noteId: number;
      noteStatus: string;
      balanceCents: number;
      nextPaymentDate: Date | null;
    };

/**
 * Take back a payment the lender typed in: the check bounced, or it was a
 * mistake. Bookkeeping only; no money moves. The note goes back to what it was
 * before the payment, or the request is refused with the reason:
 *
 *  - money a processor collected is refunded there, and the refund posts here;
 *  - a payment with a later one on top of it is refused, because the later
 *    one's interest was worked out on the balance this one left;
 *  - a due date or status somebody has since changed is not guessed over.
 *
 * Both rows carry the payment's own date and the `reversed` status, so no
 * month, year or report counts either.
 */
export async function reverseHandRecordedPayment(
  input: ReverseHandRecordedPaymentInput,
): Promise<ReverseHandRecordedPaymentResult> {
  const { organizationId, paymentId, around } = input;
  const now = input.now ?? clock.now();
  const refuse = (code: string, message: string) => ({ outcome: "refused", code, message }) as const;

  return withTransaction(async (tx) => {
    const thePayment = and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId));
    const [found] = await tx.select({ noteId: payments.noteId }).from(payments).where(thePayment);
    if (!found) return { outcome: "not_found" } as const;
    // The note's row lock first, as every posting on it takes: a double click
    // waits here and then reads the payment as already taken back.
    const [note] = await tx
      .select()
      .from(notes)
      .where(and(eq(notes.id, found.noteId), eq(notes.organizationId, organizationId), liveNote()))
      .for("update");
    if (!note) return { outcome: "not_found" } as const;
    const ledger = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.organizationId, organizationId), eq(payments.noteId, note.id)));
    const original = ledger.find((row) => row.id === paymentId);
    if (!original?.transactionId || !isHandRecordedPayment(original.transactionId)) {
      return refuse(
        "PAYMENT_NOT_RECORDED_BY_HAND",
        "Only a payment recorded by hand can be reversed here. A card or bank payment is refunded at the payment processor, and the refund then shows here.",
      );
    }
    const transactionId = handReversalTransactionId(original.transactionId);
    const earlier = ledger.find((row) => row.transactionId === transactionId);
    if (earlier) return { outcome: "already_reversed", reversal: earlier } as const;
    if (original.status !== "completed") {
      return refuse("PAYMENT_NOT_POSTED", `This payment is ${original.status}, so there is nothing to reverse.`);
    }
    // A debit on its way to the bank was worked out from this payment: it asks
    // for the rest of the installment only. Taking the payment back now would
    // leave the installment short once that debit settles.
    const [inFlight] = await tx
      .select({ id: achDebitAttempts.id })
      .from(achDebitAttempts)
      .where(
        and(
          eq(achDebitAttempts.organizationId, organizationId),
          eq(achDebitAttempts.noteId, note.id),
          inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
        ),
      )
      .limit(1);
    if (inFlight) {
      return refuse(
        "ACH_DEBIT_IN_FLIGHT",
        "An autopay debit for this note is still processing, and its amount was worked out from this payment. Reverse the payment once the debit settles or is returned.",
      );
    }
    // Later negative rows (a refund or return of an older payment) moved
    // principal only, which adds up in any order.
    const later = ledger.filter(
      (row) => row.id > original.id && row.status === "completed" && centsFromDecimal(row.amount) > 0,
    );
    if (later.length > 0) {
      return refuse(
        "LATER_PAYMENT_RECORDED",
        later.every((row) => isHandRecordedPayment(row.transactionId))
          ? "A later payment was recorded on this note, and its interest was worked out from this one. Reverse the later payment first, then this one, and record the later payment again."
          : "A later card or bank payment was posted on this note, and its interest was worked out from this one, so this payment can no longer be reversed here.",
      );
    }
    const closedByThis = note.status === "paid_off" && around?.statusAfter === "paid_off";
    if (note.status === "paid_off" && !around) {
      return refuse(
        "STATUS_BEFORE_UNKNOWN",
        "This payment paid the note off before RangeMeridian began keeping what the note's status was before a payment, so it cannot be reversed here.",
      );
    }
    if (!closedByThis && !servicedNoteTakesPayment(note.status)) {
      return refuse("NOTE_CLOSED", `This note is now ${note.status.replace(/_/g, " ")}, so its payments cannot be reversed here.`);
    }

    // Extra principal never moved the date. Otherwise the date must be the one
    // this payment left: a month's deferral granted since is a whole step too,
    // and would read as an installment this payment had paid.
    const dateMovedSince = around !== null && around.nextPaymentDateAfter?.getTime() !== note.nextPaymentDate?.getTime();
    const restored = isExtraPrincipalPayment(original.transactionId)
      ? { installments: 0, nextPaymentDate: note.nextPaymentDate }
      : dateMovedSince
      ? null
      : installmentsPaidBetween({
          before: dueDateBefore(original, around),
          after: note.nextPaymentDate,
          paidAt: original.paymentDate,
        });
    if (!restored) {
      return refuse(
        "DUE_DATE_CHANGED",
        "This note's next due date was changed after the payment was recorded, so the date to go back to is not known. Nothing was reversed.",
      );
    }
    // The status goes back only if it is still the one this payment left. A
    // default declared since then is the lender's decision and stands.
    const status = around && note.status === around.statusAfter ? around.statusBefore : note.status;
    const rowsMarked = around ? around.scheduleRowsMarked : restored.installments;

    const label = HAND_REVERSAL_LABELS[input.reason];
    const { reversal, created } = await reverseWholePayment(tx, original, {
      transactionId,
      paymentMethod: "reversal",
      reversalStatus: REVERSED_PAYMENT_STATUS,
      originalStatus: REVERSED_PAYMENT_STATUS,
      reversalReason: `${label}: reverses payment #${original.id}`,
      originalReason: label,
      datedAt: original.paymentDate,
      processedAt: now,
      status,
      restore: {
        nextPaymentDate: restored.nextPaymentDate,
        ...(rowsMarked > 0
          ? { amortizationSchedule: unmarkInstallmentsPaid(note.amortizationSchedule ?? [], rowsMarked) }
          : {}),
      },
    });
    if (!reversal || !created) {
      throw new Error(`payments.transaction_id ${transactionId} is already recorded outside this note — refusing to reverse`);
    }
    return {
      outcome: "reversed",
      reversal,
      noteId: note.id,
      noteStatus: status,
      balanceCents: centsFromDecimal(note.currentBalance) + centsFromDecimal(original.principalAmount),
      nextPaymentDate: restored.nextPaymentDate,
    } as const;
  });
}

/**
 * The note's due date before a payment. The payment row carries it, except on
 * a note that had none: the row then carries the moment of payment instead.
 */
function dueDateBefore(original: Payment, around: NoteAroundPayment | null): Date | null {
  if (around) return around.nextPaymentDateBefore;
  const due = original.dueDate.getTime();
  const isTheMomentOfPayment = due === original.paymentDate.getTime() && due % 60_000 !== 0;
  return isTheMomentOfPayment ? null : original.dueDate;
}

/**
 * The dispute_* columns a flag write may carry — and nothing else. Every
 * field is optional so a write carries exactly the columns it means to
 * change (the escalation sweep stamps its tier without touching the
 * status/reason the webhook recorded). Moved from connectDisputes.ts
 * (Q8 P1), which re-exports this type.
 */
export interface DisputeFlagPatch {
  disputeId?: string;
  disputeStatus?: string | null;
  disputeReason?: string | null;
  disputeAmountCents?: number | null;
  disputeDueBy?: Date | null;
  disputeOpenedAt?: Date;
  disputeClosedAt?: Date;
  disputeEscalation72hAt?: Date;
  disputeEscalation24hAt?: Date;
}

const DISPUTE_FLAG_KEYS: ReadonlySet<string> = new Set([
  "disputeId",
  "disputeStatus",
  "disputeReason",
  "disputeAmountCents",
  "disputeDueBy",
  "disputeOpenedAt",
  "disputeClosedAt",
  "disputeEscalation72hAt",
  "disputeEscalation24hAt",
]);

/**
 * THE dispute flagger for the serviced-note book: writes ONLY dispute_*
 * columns on one org-scoped payments row. No amount or balance change is
 * expressible through it — a patch key outside the dispute_* set is refused
 * at runtime (the type already refuses it at compile time). An all-undefined
 * patch is a no-op (drizzle would render an empty SET and Postgres would
 * reject the statement).
 */
export async function flagServicedNotePaymentDispute(
  paymentId: number,
  organizationId: number,
  patch: DisputeFlagPatch,
): Promise<void> {
  for (const key of Object.keys(patch)) {
    if (!DISPUTE_FLAG_KEYS.has(key)) {
      throw new Error(
        `flagServicedNotePaymentDispute: refusing non-dispute column "${key}" — the flagger may touch dispute_* columns only`,
      );
    }
  }
  if (!hasWritableValues(patch)) return;
  await db
    .update(payments)
    .set(patch)
    .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));
}
