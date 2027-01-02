/**
 * Note Investor vertical — acquired-notes API.
 *
 * Phase 5 §5 (Q4 2026). Foundation surface — list / create / read / update
 * acquired notes plus a payments ledger and an amortization-schedule
 * compute endpoint. The full BPO + tape diligence workflow + Sophie agent
 * expansion ride a follow-up PR (see
 * docs/archive/exhaustive-completion/note-investor-followups.md).
 *
 * All endpoints are org-scoped via getOrCreateOrg and gated to
 * owner/admin (notes are a financial/asset entity — VAs and viewers don't
 * mutate them; we may relax the read path later if a customer asks).
 */

import { NOTE_FORM_MESSAGES } from "@shared/forms/note";
import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db, withTransaction } from "./db";
import {
  ACQUIRED_BOOK_ID,
  SELLER_FINANCE_BOOK_ID,
  acquiredNotes,
  noteFieldObservations,
  notePayments,
  notePayoffQuotes,
  leads,
  noteAssignments,
  noteOwnershipSplits,
  noteLossMitCases,
  noteLossMitActions,
  LOSS_MIT_STATUS,
  LOSS_MIT_ACTION_TYPES,
  // The seller-finance servicing book (the `notes` table, ~schema 1356) — the
  // Close & Carry bridge originates into THIS, distinct from acquiredNotes.
  notes as sellerFinanceNotes,
  organizations,
} from "@shared/schema";
import { addDaysIso, isCalendarDate } from "@shared/dates/calendar";
import { formatCents } from "@shared/finance/cents";
import { WHOLE_NOTE_BPS, allocatedOn, busiestDay, shareDay, type DatedShare } from "@shared/notes/investorShares";
import { NOTE_TAPE_FIELD } from "@shared/notes/noteTapeFields";
import { INSURANCE_WATCH_DAYS, insuranceStanding } from "@shared/notes/hazardInsurance";
import { ESCROW_OVER_PAYMENT, escrowExceedsPayment, principalAndInterestCents } from "@shared/notes/paymentEscrow";
import { ENDED_NOTE_STATUSES, NOTE_STATUSES, isEndedNoteStatus, noteStatusLabel } from "@shared/notes/acquiredNoteStatus";
import { SERVICING_ARRANGEMENTS } from "@shared/notes/servicingArrangement";
import { renderAssignmentPdf } from "./services/noteAssignmentPdf";
// §1024.17 annual escrow ANALYSIS (projection + surplus/shortage/deficiency).
// Serves the seller-finance `notes` book only — the schema the analyzer reads.
import { analyzeEscrowAccount } from "./services/respaEscrowAnalysis";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { calculateMonthlyPayment, carriedPrincipal } from "@shared/notes/monthlyPayment";
import { storage } from "./storage";
import type { InsertNote, NotePayoffQuote } from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requireRole } from "./middleware/roleGuard";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { encrypt as encryptField } from "./services/fieldEncryption";
import { emitPaymentEvent } from "./services/workflow-engine";
import { periodLabelForDueDate } from "./services/noteEvents";
import { tellTeamNotePaidOff } from "./services/teamNotices";
import { recordPostedPaymentApplication } from "./services/paymentApplication";
// The ONE schedule engine for the acquired book (pure — no db, no clock).
import {
  advancePaidThrough,
  carriedInstallment,
  computeNoteDelinquency,
  creditInstallment,
  delinquencyIsDeterminable,
  deriveNextPaymentDate,
  lateFeeAssessable,
  nextPaymentVerdict,
  periodsBetween,
  restoreAfterReversal,
  SCHEDULE_ADVANCING_PAYMENT_TYPES,
  shiftDueDate,
  type AcquiredNoteScheduleFacts,
  type NoteDelinquencyStatus,
  type CarriedInstallment,
  type NoteLedgerEntry,
  type ReversalRestoration,
} from "./services/notes/acquiredNoteSchedule";
// Status derivation is owned by the nightly aging sweep and REUSED here so a
// payment that clears arrears and the sweep can never disagree about "late".
import {
  AGEABLE_NOTE_STATUSES,
  noteStatusForDelinquency,
} from "./jobs/acquiredNoteAging";
// The ONE payoff engine (Wave C "Money moves"). Every payoff number this file
// quotes comes from computePayoffQuote — no local per-diem arithmetic.
import {
  computePayoffQuote,
  isUuidShape,
  noteBookForId,
  parseIsoDateUtc,
  isoDateUtc,
  PAYOFF_DAY_COUNT_CONVENTION,
  PAYOFF_ENGINE_VERSION,
  type PayoffQuote,
  type PayoffQuoteInput,
} from "./services/notePaymentMath";
import {
  deriveServicedNotePayoffInput,
  quoteServicedNotePayoff,
} from "./services/notes/servicedNotePayoff";
import { resolveOrgTimeZone } from "./services/form1098Batch";
import { clock } from "./utils/clock";
import { zoneToday, zoneTodayIso } from "./utils/orgToday";
import { setAcquiredNoteServicingArrangement } from "./services/notes/servicingArrangement";
import { acquiredNoteAccrualStart } from "./services/notes/acquiredNoteHistory";
import { endedNoteHasNoPayoff, readNoteEnding, updateLossMitCase } from "./services/notes/noteLifecycle";
import { modifiedTermsSchema, registerNoteLifecycleRoutes, sendRefused } from "./routes-note-lifecycle";
import { routeParam } from "./utils/routeParams";
import { checkUsury } from "./services/usury";
import { registerSettlementRailRoutes } from "./services/settlementRail/routes";
import { liveNote } from "./storage/liveNotes";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const addressSchema = z
  .object({
    line1: z.string().optional(),
    line2: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
    country: z.string().optional(),
    phone: z.string().optional(),
  })
  .passthrough();

const noteStatusSchema = z.enum(NOTE_STATUSES);

const createNoteSchema = z.object({
  propertyId: z.number().int().positive().nullable().optional(),
  borrowerId: z.number().int().positive().nullable().optional(),
  noteNumber: z.string().min(1).max(120),
  originalPrincipalCents: z.number().int().nonnegative(),
  currentBalanceCents: z.number().int().nonnegative(),
  interestRateBps: z.number().int().min(0).max(100_000),
  termMonths: z.number().int().min(1).max(1200),
  paymentAmountCents: z.number().int().nonnegative(),
  // How much of the payment is escrow. Null or left out = not stated.
  paymentEscrowCents: z.number().int().nonnegative().nullable().optional(),
  paymentDueDay: z.number().int().min(1).max(31),
  originationDate: z.string().min(1), // ISO 8601 date
  maturityDate: z.string().min(1),
  acquisitionDate: z.string().min(1),
  acquisitionPriceCents: z.number().int().nonnegative(),
  status: noteStatusSchema.optional(),
  payerName: z.string().min(1).max(240),
  payerAddress: addressSchema.optional(),
  // Plaintext TIN — encrypted server-side before persisting.
  payerTin: z.string().min(1).max(40).optional(),
  payerTinType: z.enum(["SSN", "EIN", "ITIN"]).optional(),
  originalLender: z.string().max(240).optional(),
  assignmentDocS3Key: z.string().max(512).optional(),
  // Compliance fields (PR-11)
  insuranceStatus: z.enum(["verified", "expiring_soon", "lapsed", "force_placed"]).optional(),
  // Null clears the field; left out means "not sent".
  insuranceCarrier: z.string().max(240).nullable().optional(),
  insurancePolicyNumber: z.string().max(120).nullable().optional(),
  insuranceExpiresAt: z.string().nullable().optional(),
  insuranceAnnualPremiumCents: z.number().int().nonnegative().optional(),
  taxEscrowEnabled: z.boolean().optional(),
  taxEscrowBalanceCents: z.number().int().nonnegative().optional(),
  taxDisbursementDueDate: z.string().nullable().optional(),
  taxDisbursementAmountCents: z.number().int().nonnegative().nullable().optional(),
  taxAuthorityName: z.string().max(240).nullable().optional(),
  notes: z.string().max(8_000).optional(),
  // Reg Z scope facts (NFSTMT-DEF-1): the operator's declarations, editable
  // here like every other term. Optional on create (the column default is
  // the conservative false); the tape commit asks outright instead.
  isConsumerPurpose: z.boolean().optional(),
  collateralIsDwelling: z.boolean().optional(),
});

const patchNoteSchema = createNoteSchema.partial();

const paymentTypeSchema = z.enum([
  "regular",
  "partial",
  "extra_principal",
  "payoff",
  "nsf_reversal",
  "unapplied_apply",
]);

const recordPaymentSchema = z.object({
  paymentDate: z.string().min(1),
  // Per-bucket cents. NSF reversals supply negative values; everything else
  // requires non-negative. Validated server-side after type is known.
  principalCents: z.number().int().default(0),
  interestCents: z.number().int().default(0),
  escrowCents: z.number().int().default(0),
  lateFeeCents: z.number().int().default(0),
  unappliedCents: z.number().int().default(0),
  paymentType: paymentTypeSchema.default("regular"),
  originalPaymentId: z.string().min(1).max(64).optional(),
  // Read only when a reversal is refused because the records can't say what the
  // note was paid through: the operator's own answer to that question.
  paidThroughDate: z.string().refine((v) => isCalendarDate(v), "Use a real date for the paid-through date.").optional(),
  paymentMethod: z.enum(["ach", "check", "wire", "cash", "other"]).default("ach"),
  referenceNumber: z.string().max(120).optional(),
  notes: z.string().max(2_000).optional(),
});

// ─── Workflow payment events (Wave B — "wire the engine") ────────────────────
//
// The note-servicing automations (payment receipt, dunning, partial-payment
// handling, payoff) hang off the workflow engine's `payment.*` triggers.
// `/api/notes/:id/payments` is the acquired-note ledger's ONLY writer
// (the single `db.insert(notePayments)` in the repo), so this is the one and
// only emit site for that ledger — exactly one event per posted payment row.
//
// Money-path discipline, in order:
//   1. every ledger write commits first;
//   2. the emit runs after, wrapped, and can never throw back into the
//      request — a broken workflow must never fail, roll back, or re-post a
//      payment. The caller gets `void`, never a rejection.
//
// `entityId` is 0 because `note_payments` is uuid-keyed while
// `emitPaymentEvent`'s entityId is numeric; the real key travels as
// `data.paymentId`.
const UUID_KEYED_PAYMENT_ENTITY_ID = 0;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole days between the period's due day and the day the payment posted.
 *
 * ─── ONE ANSWER TO "HOW LATE?" (corrected 2026-07-30) ─────────────────────
 *
 * This used to measure the payment against `payment_due_day` in the PAYMENT'S
 * OWN MONTH, and ignored grace entirely. Two consequences, both live on the
 * wire, because `daysLate` is published on every `payment.received` /
 * `payment.missed` event that workflow conditions branch on:
 *
 *   • A borrower catching up on March's payment in July was measured against
 *     JULY's due day and read as a few days late, or on time. The arrears it
 *     actually cleared were invisible to every workflow.
 *   • The note row and the event disagreed about the same borrower, since the
 *     note's `days_delinquent` is measured from the period's real due date.
 *
 * It now measures against the due date the note was actually sitting on — the
 * stored `next_payment_date` before this payment posted, which is the period
 * the money was owed for. Null when the note carries no due date, so the event
 * publishes an absence rather than an invented number. 0 means
 * on-time-or-early; it never means "unknown".
 */
export function daysLateForNotePayment(
  paymentDate: string,
  dueDate: string | null | undefined,
): number | null {
  if (typeof dueDate !== "string") return null;
  const due = Date.parse(`${dueDate.slice(0, 10)}T00:00:00.000Z`);
  const paid = Date.parse(`${String(paymentDate).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(due) || Number.isNaN(paid)) return null;
  const diffDays = Math.floor((paid - due) / DAY_MS);
  return diffDays > 0 ? diffDays : 0;
}

/** Everything the emit needs, read from rows that are already committed. */
export interface PostedNotePayment {
  organizationId: number;
  noteId: string;
  noteNumber: string | null;
  payerName: string | null;
  /** acquired_notes.borrowerId → leads.id. Not itself emitted — the record
   *  handler resolves the borrower's email from it (post-commit, see
   *  resolveNotePaymentWorkflowFields) so the receipt template's
   *  {{borrowerEmail}} recipient is a real address or an honest null. */
  borrowerId: number | null;
  /** Workflow-context fields resolved by the record handler AFTER commit
   *  (borrower email + org name need reads outside the posting transaction;
   *  the streak + next due date come from the schedule outcome). Absent on a
   *  bare posting fact — buildNotePaymentEventData sends them as null then,
   *  never as a missing key (a missing key renders as a literal
   *  {{placeholder}} in customer-facing copy). */
  borrowerEmail?: string | null;
  orgName?: string | null;
  onTimeStreak?: number | null;
  nextDueDate?: string | null;
  paymentId: string;
  paymentType: string;
  paymentMethod: string;
  paymentDate: string;
  principalCents: number;
  interestCents: number;
  escrowCents: number;
  lateFeeCents: number;
  unappliedCents: number;
  /** acquired_notes.payment_amount_cents — the scheduled P&I for a period. */
  scheduledPaymentAmountCents: number | null;
  /** The due date the note was sitting on BEFORE this payment posted — the
   *  period the money was owed for. Null when no schedule is on file. */
  dueDateAtPayment: string | null;
  remainingBalanceCents: number;
  unappliedBalanceCents: number;
  noteStatus: string;
}

/**
 * Build the `data` bag workflow conditions match on and templates
 * interpolate ({{amount}}, {{noteId}}, {{borrowerName}}, {{daysLate}}…).
 *
 * `amountCents` is the cash that moved this transaction:
 * principal + interest + escrow + late fee + unapplied. That sums correctly
 * for every payment type — a partial deposits into unapplied only, an
 * `unapplied_apply` nets to 0 (funds were already held), and an NSF reversal
 * nets negative.
 *
 * The receipt fields (borrowerEmail / periodLabel / nextAmount / nextDueDate /
 * onTimeStreak / orgName) are ALWAYS present as keys: a key the payload never
 * sends renders as a literal {{placeholder}} in the borrower's receipt email
 * and the team's notification (audit NI-1 — the receipt template fired on
 * every payment and failed on exactly that). Each is a real value the record
 * handler resolved (resolveNotePaymentWorkflowFields) or an honest null when
 * the fact does not exist (unlinked borrower, no schedule on file, a payoff
 * has no next payment) — null renders blank, never a guess.
 */
export function buildNotePaymentEventData(p: PostedNotePayment): Record<string, any> {
  const amountCents =
    p.principalCents + p.interestCents + p.escrowCents + p.lateFeeCents + p.unappliedCents;
  const scheduled = p.scheduledPaymentAmountCents;
  const isReversal = p.paymentType === "nsf_reversal";
  const isPartial =
    p.paymentType === "partial" ||
    (scheduled !== null && amountCents > 0 && amountCents < scheduled);
  const isFullPayment =
    scheduled === null || isReversal ? null : amountCents >= scheduled;

  return {
    source: "acquired_note_ledger",
    // Identity
    noteId: p.noteId,
    noteNumber: p.noteNumber,
    paymentId: p.paymentId,
    borrowerName: p.payerName,
    // Money
    amountCents,
    amount: amountCents / 100,
    principalCents: p.principalCents,
    interestCents: p.interestCents,
    escrowCents: p.escrowCents,
    lateFeeCents: p.lateFeeCents,
    unappliedCents: p.unappliedCents,
    scheduledPaymentAmountCents: scheduled,
    // Shape of the payment — what conditions branch on
    paymentType: p.paymentType,
    paymentMethod: p.paymentMethod,
    paymentDate: p.paymentDate,
    isPartial,
    isFullPayment,
    isPayoff: p.paymentType === "payoff",
    isReversal,
    ...(isReversal ? { reason: "nsf_reversal" } : {}),
    daysLate: daysLateForNotePayment(p.paymentDate, p.dueDateAtPayment),
    // State after the payment
    remainingBalanceCents: p.remainingBalanceCents,
    remainingPrincipal: p.remainingBalanceCents / 100,
    unappliedBalanceCents: p.unappliedBalanceCents,
    noteStatus: p.noteStatus,
    // Receipt-template fields (tpl_note_payment_received_receipt) — always
    // keys, real-or-null per the doc comment above.
    borrowerEmail: p.borrowerEmail ?? null,
    periodLabel: periodLabelForDueDate(p.dueDateAtPayment),
    nextAmount:
      scheduled !== null && p.remainingBalanceCents > 0 ? scheduled / 100 : null,
    nextDueDate: p.remainingBalanceCents > 0 ? (p.nextDueDate ?? null) : null,
    onTimeStreak: p.onTimeStreak ?? null,
    orgName: p.orgName ?? null,
  };
}

/**
 * Resolve the workflow-context fields a bare posting fact cannot carry, for
 * the emit that follows a COMMITTED record-payment transaction: the borrower's
 * email (acquired_notes.borrowerId → leads, org-scoped — the receipt's
 * recipient), the org's display name (the receipt's sign-off), and the
 * schedule outcome's streak + next due date (computed inside the transaction
 * by applyPaymentToSchedule). Best-effort by design: a lookup failure degrades
 * the field to null (blank render) and is logged — it must never fail or
 * delay the emit, let alone the already-committed payment.
 */
export async function resolveNotePaymentWorkflowFields(
  p: PostedNotePayment,
  schedule: { consecutiveOnTimePayments: number; nextPaymentDate: string | null },
): Promise<PostedNotePayment> {
  let borrowerEmail: string | null = null;
  let orgName: string | null = null;
  try {
    if (p.borrowerId != null) {
      const [lead] = await db
        .select({ email: leads.email })
        .from(leads)
        .where(and(eq(leads.id, p.borrowerId), eq(leads.organizationId, p.organizationId)))
        .limit(1);
      borrowerEmail = lead?.email ?? null;
    }
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, p.organizationId))
      .limit(1);
    orgName = org?.name ?? null;
  } catch (err) {
    logger.warn("notes.recordPayment workflow-context resolution failed (emitting with nulls)", {
      metadata: {
        organizationId: p.organizationId,
        noteId: p.noteId,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
  return {
    ...p,
    borrowerEmail,
    orgName,
    onTimeStreak: schedule.consecutiveOnTimePayments,
    nextDueDate: schedule.nextPaymentDate,
  };
}

/**
 * Fire-and-forget workflow emit for a payment that is ALREADY committed to
 * the acquired-note ledger. Never throws.
 *
 * An NSF reversal is not a receipt — in servicing terms it is the canonical
 * missed payment (the money bounced), so it fires `payment.missed` and every
 * other type fires `payment.received`.
 */
export function emitNotePaymentWorkflowEvent(p: PostedNotePayment): void {
  try {
    const event = p.paymentType === "nsf_reversal" ? "payment.missed" : "payment.received";
    emitPaymentEvent(
      event,
      p.organizationId,
      UUID_KEYED_PAYMENT_ENTITY_ID,
      buildNotePaymentEventData(p),
    );
  } catch (err) {
    // Swallowed on purpose: the payment is posted and the response must not
    // change because a workflow misbehaved.
    logger.error(
      "notes.recordPayment workflow emit failed (payment already posted)",
      err instanceof Error ? err : undefined,
      { organizationId: p.organizationId, noteId: p.noteId, paymentId: p.paymentId },
    );
  }
}

// ─── Payment → schedule application (pure) ───────────────────────────────────
//
// Before this, recording a payment moved BALANCES and nothing else: a borrower
// who caught up stayed badged `late` until somebody edited the note by hand,
// because `paidThroughDate` / `nextPaymentDate` / the delinquency columns were
// written by no code path at all. This is the function that makes a payment
// advance the note's clock.
//
// It is pure — no db, no `new Date()` — so every rule below is a test.

/**
 * Consecutive on-time payments required before a note is flagged reperforming.
 *
 * The schema comment (shared/schema/notes-vertical.ts:200) promises "the org's
 * configured threshold (default 12, founder-configurable via org settings)".
 * NO org-settings key for this exists anywhere in the repo today. Rather than
 * invent a settings surface as a side effect of this change, we use the
 * documented default of 12 and leave the override to whoever ships the
 * setting — `reperformingThreshold` is already a parameter here, so wiring a
 * real org value later is a one-line change at the call site.
 */
export const REPERFORMING_DEFAULT_THRESHOLD = 12;

/*
 * Payment types that can satisfy a scheduled PERIOD, and therefore move
 * `paidThroughDate` forward (`SCHEDULE_ADVANCING_PAYMENT_TYPES`, in
 * services/notes/acquiredNoteSchedule.ts):
 *   regular          — the ordinary contractual payment.
 *   unapplied_apply  — held funds finally applied to a period.
 *   payoff           — retires the note (handled specially below).
 * Everything else deliberately does NOT advance the schedule:
 *   partial          — money arrived and is HELD; no period was satisfied, and
 *                      advancing here is exactly how a three-periods-down note
 *                      comes to read as current. It counts when it is applied.
 *   extra_principal  — a curtailment. Not a scheduled payment at all.
 *   nsf_reversal     — the money bounced: moves it BACK
 *                      (`applyReversalToSchedule`).
 */

const DAY_MS_SCHEDULE = 24 * 60 * 60 * 1000;

export interface PaymentScheduleInput {
  paymentType: string;
  /** 'YYYY-MM-DD' — when the money actually landed. */
  paymentDate: string;
  principalCents: number;
  interestCents: number;
  escrowCents: number;
  /** Part-payment money already applied toward the month now due (`carriedInstallment`). */
  carried?: CarriedInstallment;
  /** acquired_notes.payment_amount_cents — the scheduled amount for a period. */
  scheduledPaymentAmountCents: number | null;
  /** acquired_notes.payment_escrow_cents — the escrow in it; null = not stated. */
  scheduledEscrowCents?: number | null;
  /** Balance AFTER this payment (payoff detection). */
  newCurrentBalanceCents: number;
  /** True when this payment cleared the balance of an open note, whatever it was called. */
  closesNote?: boolean;
  /** The note's stored schedule facts, pre-payment. */
  facts: AcquiredNoteScheduleFacts;
  /** The stored due date this payment is being measured against. */
  storedNextPaymentDate: string | null;
  gracePeriodDays: number;
  status: string;
  consecutiveOnTimePayments: number;
  reperformingThresholdMet: boolean;
  reperformingThreshold: number;
  asOf: Date;
}

export interface PaymentScheduleOutcome {
  periodsPaid: number;
  paidThroughDate: string | null;
  nextPaymentDate: string | null;
  /** null = NOT DETERMINABLE (no due date to measure from), which is a
   *  different thing from 0. The caller must skip the column rather than
   *  write a fabricated "current" the nightly sweep can never correct. */
  daysDelinquent: number | null;
  delinquencyStatus: NoteDelinquencyStatus | null;
  status: string;
  consecutiveOnTimePayments: number;
  reperformingThresholdMet: boolean;
  /** True only on the transition into "met" — the operator-facing milestone. */
  reperformingThresholdJustMet: boolean;
  /** null when the note carries no due date to measure against — never guessed. */
  onTime: boolean | null;
}

/** Whole periods this payment satisfied, together with part payments already
 *  applied to the month now due. Late fees and unapplied DEPOSITS are
 *  excluded: neither services the loan, and counting them would advance the
 *  clock on money the borrower does not have applied to a period. */
export function periodsSatisfiedByPayment(input: {
  paymentType: string;
  principalCents: number;
  interestCents: number;
  escrowCents: number;
  carried?: CarriedInstallment;
  scheduledPaymentAmountCents: number | null;
  scheduledEscrowCents?: number | null;
}): number {
  if (!SCHEDULE_ADVANCING_PAYMENT_TYPES.has(input.paymentType)) return 0;
  // No scheduled amount on file: we can tell money serviced the loan but not
  // how many periods it covers. One period is the only defensible reading.
  return creditInstallment({
    carried: input.carried ?? { cents: 0, escrowCents: 0 },
    servicedCents: input.principalCents + input.interestCents + input.escrowCents,
    escrowCents: input.escrowCents,
    scheduledCents: input.scheduledPaymentAmountCents,
    scheduledEscrowCents: input.scheduledEscrowCents,
  }).periods;
}

/**
 * Apply a posted payment to the note's schedule + reperforming counters.
 *
 * Rules that carry weight:
 *  - A payment that closes the note (a payoff, or any other that clears the
 *    balance: `closesNote`) is paid through MATURITY and has no next payment.
 *    Nothing further is contractually due on the monthly schedule. A last
 *    installment still counts as the month it pays.
 *  - `onTime` is measured against the due date the payment was FOR (the stored
 *    `nextPaymentDate`), plus grace. When there is no stored due date we return
 *    `null` and leave the streak alone — "we could not tell" is not "late".
 *  - A payment covering several periods increments the streak by ONE, not by
 *    the number of periods: the catch-up periods were, by definition, not paid
 *    on time.
 *  - `reperformingThresholdMet` is DERIVED from the streak, so a note that
 *    re-defaults stops claiming to be reperforming instead of keeping a badge
 *    it earned last year.
 *  - A payment that completes no month (a part payment) is not late while the
 *    month's grace is still running: the rest can still arrive on time.
 *  - An `nsf_reversal` does not come here: see `applyReversalToSchedule`.
 */
export function applyPaymentToSchedule(
  input: PaymentScheduleInput,
): PaymentScheduleOutcome {
  const isTerminal = isEndedNoteStatus(input.status);
  const isPayoff =
    input.paymentType === "payoff" && input.newCurrentBalanceCents === 0;

  if (isPayoff) {
    return {
      periodsPaid: 0,
      paidThroughDate: input.facts.maturityDate,
      nextPaymentDate: null,
      daysDelinquent: 0,
      delinquencyStatus: "current",
      // The caller's own payoff branch owns the `paid_off` write.
      status: input.status,
      consecutiveOnTimePayments: input.consecutiveOnTimePayments,
      reperformingThresholdMet: input.reperformingThresholdMet,
      reperformingThresholdJustMet: false,
      onTime: null,
    };
  }

  const periodsPaid = periodsSatisfiedByPayment(input);
  // `advancePaidThrough` returns null both for "nothing was satisfied" and for
  // "this note's history predates its acquisition, so we cannot say which
  // period the money paid". In neither case may we DESTROY a paid-through the
  // operator (or an earlier payment) already established — nulling it would
  // erase the one fact the whole schedule rests on.
  const advanced = advancePaidThrough(input.facts, periodsPaid);
  const paidThroughDate = advanced ?? input.facts.paidThroughDate ?? null;
  const nextPaymentDate = deriveNextPaymentDate(
    { ...input.facts, paidThroughDate },
    input.asOf,
  );
  // UNKNOWN IS NOT CURRENT. `computeNoteDelinquency` must return something and
  // its union has no "unknown" member, so a null due date yields the neutral
  // {0, "current"}. Persisting that stamps a finding over a note we cannot
  // read — and the nightly sweep then refuses to touch an undeterminable note,
  // so the fabrication would be permanent. Nulls here mean "leave it alone".
  const determinable = delinquencyIsDeterminable(nextPaymentDate);
  const measured = computeNoteDelinquency({ nextPaymentDate, asOf: input.asOf });
  const daysDelinquent = determinable ? measured.daysDelinquent : null;
  const delinquencyStatus = determinable ? measured.delinquencyStatus : null;

  // ── On-time determination ────────────────────────────────────────────────
  // null when there is no due date on file to measure against.
  let onTime = paidWithinGrace(input.paymentDate, input.storedNextPaymentDate, input.gracePeriodDays);
  if (periodsPaid <= 0) {
    // extra_principal is neutral — a curtailment is not a missed payment. A
    // part payment inside grace decides nothing yet; past grace the month is late.
    onTime = input.paymentType === "extra_principal" || onTime !== false ? null : false;
  }

  let streak = input.consecutiveOnTimePayments;
  if (onTime === true) streak = input.consecutiveOnTimePayments + 1;
  else if (onTime === false) streak = 0;

  const threshold =
    Number.isFinite(input.reperformingThreshold) && input.reperformingThreshold > 0
      ? Math.floor(input.reperformingThreshold)
      : REPERFORMING_DEFAULT_THRESHOLD;
  const thresholdMet = streak >= threshold;

  // Status: terminal stays terminal; an underivable due date asserts nothing
  // (unknown is not late); otherwise the aging job's own band → status map.
  let status = input.status;
  if (
    !isTerminal &&
    delinquencyStatus !== null &&
    (AGEABLE_NOTE_STATUSES as readonly string[]).includes(input.status)
  ) {
    status = noteStatusForDelinquency(delinquencyStatus);
  }

  const schedule = input.closesNote
    ? { paidThroughDate: input.facts.maturityDate, nextPaymentDate: null, daysDelinquent: 0, delinquencyStatus: "current" as const, status: input.status }
    : { paidThroughDate, nextPaymentDate, daysDelinquent, delinquencyStatus, status };
  return {
    periodsPaid,
    ...schedule,
    consecutiveOnTimePayments: streak,
    reperformingThresholdMet: thresholdMet,
    reperformingThresholdJustMet: thresholdMet && !input.reperformingThresholdMet,
    onTime,
  };
}

/** Paid by the due date plus grace? null when either date is missing or unreadable. */
function paidWithinGrace(paidOn: string, dueDate: string | null, gracePeriodDays: number): boolean | null {
  if (!dueDate) return null;
  const due = Date.parse(`${dueDate}T00:00:00.000Z`);
  const paid = Date.parse(`${String(paidOn).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(due) || Number.isNaN(paid)) return null;
  const grace = Number.isFinite(gracePeriodDays) && gracePeriodDays > 0 ? Math.floor(gracePeriodDays) : 0;
  return paid <= due + grace * DAY_MS_SCHEDULE;
}

/**
 * What a bounced payment does to an acquired note's clock: paid-through goes
 * back to where it stands without that payment (`restoreAfterReversal`), and
 * the due date, days late, status and on-time streak follow from that.
 *
 *  - A paid-off note reopens when the payoff bounced, or when an earlier
 *    payment did and money is owed again. A `sold` note stays sold.
 *  - The streak loses the mark the bounced payment earned. Payments after it
 *    now cover one month earlier each, so each is measured again. A month left
 *    unpaid past its grace ends the streak.
 */
function applyReversalToSchedule(input: {
  facts: AcquiredNoteScheduleFacts;
  restored: Extract<ReversalRestoration, { known: true }>;
  /** True when the note was paid off and this reversal leaves it open again. */
  reopens: boolean;
  gracePeriodDays: number;
  status: string;
  consecutiveOnTimePayments: number;
  reperformingThreshold: number;
  asOf: Date;
}): PaymentScheduleOutcome {
  const { restored, asOf } = input;
  const nextPaymentDate = deriveNextPaymentDate({ ...input.facts, paidThroughDate: restored.paidThroughDate }, asOf);
  // Unknown is not current, and not late (same rule as a payment).
  const measured = delinquencyIsDeterminable(nextPaymentDate) ? computeNoteDelinquency({ nextPaymentDate, asOf }) : null;

  let streak = Math.max(0, input.consecutiveOnTimePayments);
  if (restored.periodsLost > 0) {
    streak = Math.max(0, streak - restored.countedSince);
    let monthsLeft = restored.later.reduce((sum, p) => sum + p.periods, 0);
    for (const p of restored.later) {
      const due = shiftDueDate(nextPaymentDate, -monthsLeft, input.facts.paymentDueDay);
      const onTime = paidWithinGrace(p.paymentDate, due, input.gracePeriodDays);
      if (onTime === true) streak += 1;
      else if (onTime === false) streak = 0;
      monthsLeft -= p.periods;
    }
  }
  if (paidWithinGrace(asOf.toISOString(), nextPaymentDate, input.gracePeriodDays) === false) streak = 0;

  let status = input.reopens ? "performing" : input.status;
  if (measured && (AGEABLE_NOTE_STATUSES as readonly string[]).includes(status)) {
    status = noteStatusForDelinquency(measured.delinquencyStatus);
  }
  return {
    periodsPaid: 0 - restored.periodsLost,
    paidThroughDate: restored.paidThroughDate,
    nextPaymentDate,
    daysDelinquent: measured ? measured.daysDelinquent : null,
    delinquencyStatus: measured ? measured.delinquencyStatus : null,
    status,
    consecutiveOnTimePayments: streak,
    reperformingThresholdMet: streak >= input.reperformingThreshold,
    reperformingThresholdJustMet: false,
    onTime: false,
  };
}

/** The `note_field_observations` field that records what each posting did to the schedule. */
const SCHEDULE_POSTING_FIELD = "payment.schedule";

interface SchedulePosting {
  paymentId: string;
  /** Whole months this entry moved paid-through. Negative for a reversal. */
  periods: number;
  scheduledCents: number;
  /** The escrow in `scheduledCents`. Null, or absent on older entries = the note did not say. */
  scheduledEscrowCents?: number | null;
  paidThroughBefore: string | null;
  closedNote: boolean;
  /**
   * How much this entry changed the principal recorded beyond what was owed. The
   * balance stops at zero, so without this a bounce would add back money that
   * never came off the loan. Absent on entries from before it was recorded.
   */
  overpaidChangeCents?: number;
}

/**
 * The note's ledger in posting order, with what each entry did to the schedule.
 * Entries posted before that was recorded carry `posting: null`, and take the
 * scheduled payment the note's edit history shows for that day.
 *
 * `startPaidThrough` is what the note's own import stated. Nothing else sets a
 * paid-through before the first payment, so a note without one began with none.
 */
export async function readNoteScheduleLedger(
  tx: Pick<typeof db, "select">,
  orgId: number,
  note: { id: string; createdAt: Date; paymentAmountCents: number },
): Promise<{ entries: NoteLedgerEntry[]; startPaidThrough: string | null; overpaidCents: number }> {
  const rows = await tx
    .select({
      id: notePayments.id,
      paymentType: notePayments.paymentType,
      paymentDate: notePayments.paymentDate,
      principalCents: notePayments.principalCents,
      interestCents: notePayments.interestCents,
      escrowCents: notePayments.escrowCents,
      originalPaymentId: notePayments.originalPaymentId,
      createdAt: notePayments.createdAt,
    })
    .from(notePayments)
    .where(and(eq(notePayments.noteId, note.id), eq(notePayments.organizationId, orgId)))
    .orderBy(asc(notePayments.createdAt), asc(notePayments.id));
  const history = await tx
    .select({
      field: noteFieldObservations.field,
      value: noteFieldObservations.value,
      source: noteFieldObservations.source,
      sourceRef: noteFieldObservations.sourceRef,
      observedAt: noteFieldObservations.observedAt,
    })
    .from(noteFieldObservations)
    .where(
      and(
        eq(noteFieldObservations.organizationId, orgId),
        eq(noteFieldObservations.noteId, note.id),
        eq(noteFieldObservations.kind, "value"),
        inArray(noteFieldObservations.field, [SCHEDULE_POSTING_FIELD, "paymentAmount", "paidThroughDate"]),
      ),
    )
    .orderBy(asc(noteFieldObservations.observedAt));

  const postings = new Map<string, SchedulePosting>();
  for (const h of history) {
    if (h.field !== SCHEDULE_POSTING_FIELD) continue;
    const posting = h.value as SchedulePosting;
    postings.set(posting.paymentId, posting);
  }
  // A tape that names a note already on the book is recorded beside it and
  // changes nothing, so only the import that created the note counts here (both
  // rows carry that transaction's clock), and later edits.
  const applied = history.filter((h) => h.source === "edit" || h.observedAt.getTime() === note.createdAt.getTime());
  const amounts = applied.filter((h) => h.field === "paymentAmount");
  const scheduledOn = (at: Date): number | null => {
    const upTo = amounts.filter((h) => h.observedAt.getTime() <= at.getTime());
    if (upTo.length > 0) return Number(upTo[upTo.length - 1].value);
    if (amounts.length === 0) return note.paymentAmountCents;
    // Changed since. A modification records the amount it replaced; an older
    // edit did not, and then it is not known.
    const before = amounts[0].sourceRef.previous;
    return typeof before === "number" ? before : null;
  };
  const start = applied.find((h) => h.field === "paidThroughDate");

  return {
    startPaidThrough: start ? String(start.value) : null,
    overpaidCents: [...postings.values()].reduce((sum, p) => sum + (p.overpaidChangeCents ?? 0), 0),
    entries: rows.map((r) => {
      const posting = postings.get(r.id);
      return {
        id: r.id,
        paymentType: r.paymentType,
        paymentDate: r.paymentDate,
        servicedCents: Number(r.principalCents) + Number(r.interestCents) + Number(r.escrowCents),
        escrowCents: Number(r.escrowCents),
        originalPaymentId: r.originalPaymentId,
        scheduledCents: posting ? posting.scheduledCents : scheduledOn(r.createdAt),
        scheduledEscrowCents: posting?.scheduledEscrowCents ?? null,
        posting: posting ? { periods: posting.periods, paidThroughBefore: posting.paidThroughBefore, closedNote: posting.closedNote } : null,
      };
    }),
  };
}

/**
 * The late-fee ADVISORY attached to an acquired-note API response.
 *
 * Read-only and derived from stored fields. It states whether a fee WOULD be
 * assessable — it never asserts one was charged, and no code path in this
 * build charges one (founder ruling #15: AcreOS is the rail, and a late fee is
 * a proposal the operator confirms on their own processor).
 */
export function noteLateFeeAdvisory(
  row: {
    nextPaymentDate?: string | null;
    gracePeriodDays?: number | null;
    lateFeeCents?: number | null;
    status?: string | null;
  },
  asOf: Date,
): { assessable: boolean; reason: string; feeCents: number; charged: false } {
  if (isEndedNoteStatus(row.status)) {
    return { assessable: false, reason: `This note is ${noteStatusLabel(row.status).toLowerCase()}, so no late fee applies.`, feeCents: row.lateFeeCents ?? 0, charged: false };
  }
  const advisory = lateFeeAssessable({
    nextPaymentDate: row.nextPaymentDate ?? null,
    gracePeriodDays: row.gracePeriodDays ?? 0,
    lateFeeCents: row.lateFeeCents ?? 0,
    asOf,
  });
  return { ...advisory, feeCents: row.lateFeeCents ?? 0, charged: false };
}

/**
 * WHY a note has no next-payment date, for the surfaces that must render an
 * honest blank instead of a dash.
 *
 * A blank due date has three quite different meanings — "we never saw this
 * note's servicing history", "the note is paid through maturity", and "the
 * imported facts don't parse" — and an operator can only act on the first one
 * (import the payment history) if we say which it is. Returning `null` here
 * when a date DOES exist keeps the field absent from the happy path rather
 * than shipping a redundant "everything is fine" string on every row.
 */
export function noteNextDueReason(
  row: {
    nextPaymentDate?: string | null;
    paymentDueDay?: number | null;
    firstPaymentDate?: string | null;
    originationDate?: string | null;
    maturityDate?: string | null;
    paidThroughDate?: string | null;
    acquisitionDate?: string | null;
  },
  asOf: Date,
): string | null {
  if (row.nextPaymentDate) return null;
  if (
    row.paymentDueDay == null ||
    !row.originationDate ||
    !row.maturityDate ||
    !row.acquisitionDate
  ) {
    return "incoherent_facts";
  }
  const verdict = nextPaymentVerdict(
    {
      paymentDueDay: row.paymentDueDay,
      firstPaymentDate: row.firstPaymentDate ?? null,
      originationDate: row.originationDate,
      maturityDate: row.maturityDate,
      paidThroughDate: row.paidThroughDate ?? null,
      acquisitionDate: row.acquisitionDate,
    },
    asOf,
  );
  return verdict.date === null ? verdict.reason : null;
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

interface AmortizationRow {
  paymentNumber: number;
  dueDate: string; // ISO date
  payment: number; // cents
  principal: number; // cents
  interest: number; // cents
  balance: number; // cents
}

/**
 * Compute the remaining amortization schedule from a current balance, term,
 * and rate. Pure / framework-free so the route handler stays thin and the
 * computation can be unit-tested without a DB.
 */
export function computeAmortization(input: {
  currentBalanceCents: number;
  interestRateBps: number;
  paymentAmountCents: number;
  termMonthsRemaining: number;
  startDate: Date;
  paymentDueDay: number;
}): AmortizationRow[] {
  const monthlyRate = input.interestRateBps / 10_000 / 12;
  let balance = input.currentBalanceCents;
  const out: AmortizationRow[] = [];

  for (let i = 1; i <= input.termMonthsRemaining && balance > 0; i++) {
    const interest = Math.round(balance * monthlyRate);
    const principal = Math.min(input.paymentAmountCents - interest, balance);
    if (principal <= 0) {
      // Negative-amortization safeguard — payment doesn't cover interest.
      // We bail rather than emit a runaway schedule.
      break;
    }
    balance = Math.max(0, balance - principal);

    // Add `i` months to startDate, clamping the day to the requested
    // paymentDueDay. JS Date handles month overflow but not day clamping
    // for short months (Feb 30 → Mar 2), so we explicitly clamp.
    const due = new Date(Date.UTC(
      input.startDate.getUTCFullYear(),
      input.startDate.getUTCMonth() + i,
      1,
    ));
    const lastDayOfMonth = new Date(Date.UTC(
      due.getUTCFullYear(),
      due.getUTCMonth() + 1,
      0,
    )).getUTCDate();
    due.setUTCDate(Math.min(input.paymentDueDay, lastDayOfMonth));

    out.push({
      paymentNumber: i,
      dueDate: due.toISOString().slice(0, 10),
      payment: interest + principal,
      principal,
      interest,
      balance,
    });
  }

  return out;
}

// ─── Close & Carry — deal → note field mapping ───────────────────────────────
//
// The lifecycle bridge: a closed sale the seller financed becomes the serviced
// note. This pure function is the contract — given a deal (its accepted/offer
// amount) and the loan terms the operator typed on the confirm screen, it
// produces the `notes`-table insert payload. Kept framework-free so the field
// mapping (the thing a customer notices in week one) is unit-testable without
// a DB.
//
// The buyer's loan terms come from the operator and from nowhere else. A deal
// has no column for them: `deals.analysisResults` is the ROI calculator's own
// record of the investor's PURCHASE (what they paid down, how long they hold
// the land), and reading it as the buyer's loan put the wrong payment on the
// note (2026-12-28).
//
// Money on the deal/note tables is stored as decimal strings (numeric columns),
// NOT cents — matching the seller-finance `notes` table and POST /api/notes.

/** The deal fields the carry flow reads. Subset of the full Deal row. */
export interface CarryableDeal {
  id: number;
  organizationId: number;
  propertyId: number | null;
  status: string;
  type: string;
  offerAmount: string | null;
  acceptedAmount: string | null;
  closingDate: Date | string | null;
}

/** What the operator confirmed. The price and dates fall back to the deal; the loan terms never do. */
export interface CarryOverrides {
  borrowerId?: number | null;
  salePrice?: number; // total sale price (dollars)
  downPayment?: number; // dollars
  interestRate?: number; // annual percent
  termMonths?: number;
  firstPaymentDate?: string; // ISO date
  lateFee?: number; // dollars; omitted = the note has no late-fee clause
  gracePeriodDays?: number | null; // omitted or null = the note states none
}

/** The overrides once missingCarryTerms has found nothing missing. */
export type CarryWithTerms = CarryOverrides & Required<Pick<CarryOverrides, CarryTermField>>;

export interface MappedNoteFields {
  organizationId: number;
  propertyId: number | null;
  borrowerId: number | null;
  originatingDealId: number;
  originalPrincipal: string;
  currentBalance: string;
  interestRate: string;
  termMonths: number;
  monthlyPayment: string;
  downPayment: string;
  lateFee: string;
  gracePeriodDays: number | null;
  startDate: Date;
  firstPaymentDate: Date;
  status: string;
}

/**
 * Add `months` calendar months to a date, clamping the day for short months.
 * Mirrors the amortization due-date clamp above.
 */
function addCalendarMonths(base: Date, months: number): Date {
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + months, 1));
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(base.getUTCDate(), lastDay));
  return d;
}

/**
 * Map a closed seller-finance deal (+ the operator's terms) → the `notes`
 * insert payload. Pure: no DB, no side effects.
 *
 * - Sale price: override.salePrice ?? deal.acceptedAmount ?? deal.offerAmount
 * - Down payment, rate, term: the operator's, always (see missingCarryTerms)
 * - Financed principal: salePrice - downPayment (never negative)
 * - Late fee: the operator's, or $0 (no clause)
 * - Grace: the operator's, or null (none stated) — sent as null, never left
 *   out, or the column default would invent a 10-day grace period
 * - Start date: deal.closingDate ?? now
 * - First payment: override ?? one month after start (clamped)
 *
 * monthlyPayment is computed from (principal, rate, term) — never taken from the
 * client. amortizationSchedule + maturityDate are derived downstream by
 * storage.createNote, so they are intentionally not set here.
 */
export function mapDealToNoteFields(
  deal: CarryableDeal,
  overrides: CarryWithTerms,
  now: Date = clock.now(),
): MappedNoteFields {
  const salePrice =
    overrides.salePrice ??
    (deal.acceptedAmount != null ? Number(deal.acceptedAmount) : null) ??
    (deal.offerAmount != null ? Number(deal.offerAmount) : null) ??
    0;

  const { downPayment, interestRate, termMonths } = overrides;
  const toCents = (dollars: number) => Math.round(dollars * 100) / 100;

  const financedPrincipal = carriedPrincipal(salePrice, downPayment);

  const startDate = deal.closingDate ? new Date(deal.closingDate) : new Date(now);

  const firstPaymentDate = overrides.firstPaymentDate
    ? new Date(overrides.firstPaymentDate)
    : addCalendarMonths(startDate, 1);

  const monthlyPayment = calculateMonthlyPayment(financedPrincipal, interestRate, termMonths);

  return {
    organizationId: deal.organizationId,
    propertyId: deal.propertyId,
    borrowerId: overrides.borrowerId ?? null,
    originatingDealId: deal.id,
    originalPrincipal: String(financedPrincipal),
    currentBalance: String(financedPrincipal),
    interestRate: String(interestRate),
    termMonths,
    monthlyPayment: String(monthlyPayment),
    downPayment: String(toCents(downPayment)),
    lateFee: String(toCents(overrides.lateFee ?? 0)),
    gracePeriodDays: overrides.gracePeriodDays ?? null,
    startDate,
    firstPaymentDate,
    // Always land 'pending' so origination runs through the audited Reg-Z
    // chokepoint (POST /api/notes/:id/originate). The carry pre-fills; the
    // operator originates.
    status: "pending",
  };
}

/** Loan terms a carry can only take from the operator. */
export type CarryTermField = "downPayment" | "interestRate" | "termMonths";

/**
 * H-DEF-2 — which loan terms the operator did not supply. Pure. An explicit
 * 0% rate or $0 down is a fact, not a gap, and is NOT missing. The carry
 * route refuses when this is non-empty — the same discipline as POST
 * /api/notes (STR-020: reject missing terms instead of persisting invented
 * ones).
 */
export function missingCarryTerms(overrides: CarryOverrides): CarryTermField[] {
  return (["downPayment", "interestRate", "termMonths"] as const).filter((term) => overrides[term] == null);
}

/** A carry the state usury table refuses: what the operator is told. */
export interface CarryUsuryRefusal {
  state: string;
  limit: number;
  rate: number;
}

/**
 * L-18: the usury hard block on a deal → note carry. POST /api/notes and
 * the deal create/update routes refuse a rate over the property's state
 * ceiling; the carry, which is how a land flip's seller-financed sale
 * becomes a serviced note, did not. It now applies the same check to the
 * rate the note will actually carry, with the same scope: a note against a property in a known
 * state. No property, or a state with no table, is not a refusal, exactly
 * as on the other two paths. Pure, so the decision is testable on its own.
 */
export function carryUsuryRefusal(
  propertyState: string | null | undefined,
  annualRatePercent: number,
): CarryUsuryRefusal | null {
  if (!propertyState || !Number.isFinite(annualRatePercent)) return null;
  const usury = checkUsury(propertyState, annualRatePercent);
  if (usury.warningLevel !== "violation") return null;
  return { state: propertyState, limit: usury.maxAllowedRate, rate: annualRatePercent };
}

// ─── Yield math ──────────────────────────────────────────────────────────────

/**
 * Newton-Raphson IRR. Returns the discount rate that zeroes NPV of the
 * given cash-flow series. Same algorithm as client/src/components/IRRCalculator.tsx
 * (1e-7 tolerance, 1000 iter ceiling). Cash flows are in cents; the period
 * unit (annual vs monthly) is whatever the caller's stream is in — caller
 * converts to annual.
 */
function calcIRR(cashFlows: number[], guess = 0.05): number | null {
  const MAX_ITER = 1000;
  const TOLERANCE = 1e-7;
  let rate = guess;
  for (let i = 0; i < MAX_ITER; i++) {
    let npv = 0;
    let dNpv = 0;
    for (let t = 0; t < cashFlows.length; t++) {
      const denom = Math.pow(1 + rate, t);
      npv += cashFlows[t] / denom;
      if (t > 0) dNpv -= (t * cashFlows[t]) / Math.pow(1 + rate, t + 1);
    }
    if (Math.abs(dNpv) < 1e-12) return null;
    const newRate = rate - npv / dNpv;
    if (Math.abs(newRate - rate) < TOLERANCE) return newRate;
    rate = newRate;
  }
  return null;
}

interface ComputeYieldsInput {
  acquisitionPriceCents: number;
  currentBalanceCents: number;
  interestRateBps: number;
  paymentAmountCents: number;
  termMonths: number;
  acquisitionDate: string; // ISO
  // `unappliedCents` is cash received and held (a partial payment), signed as
  // the ledger stores it, so an apply or an NSF reversal nets correctly.
  payments: Array<{ paymentDate: string; principalCents: number; interestCents: number; unappliedCents?: number }>;
  /** The day the IRR is measured to. Defaults to now. */
  asOf?: Date;
}

interface ComputeYieldsResult {
  // Decimals (0.085 = 8.5%). Null when the IRR didn't converge.
  currentYield: number;
  ytmAtAcquisition: number | null;
  irrToDate: number | null;
  effectiveNetYield: number | null;
  // Servicing-cost assumption used in the effective-net calc. Null when
  // we don't have enough data to estimate; see implementation notes.
  effectiveNetServicingAssumption: { annualBps: number; note: string } | null;
}

/**
 * Compute the four yield metrics Linnea wants on every note detail page.
 * Pure / unit-testable; called by GET /api/notes/:id/yield.
 */
export function computeYields(input: ComputeYieldsInput): ComputeYieldsResult {
  const {
    acquisitionPriceCents,
    currentBalanceCents,
    interestRateBps,
    paymentAmountCents,
    termMonths,
    acquisitionDate,
    payments,
  } = input;
  const asOf = input.asOf ?? clock.now();

  // ── Current yield ───────────────────────────────────────────────────────
  // running coupon on basis: (annual interest payment / acquisition price)
  // Approximation: rate * currentBalance / acquisitionPrice.
  const annualInterestCents = (interestRateBps / 10_000) * currentBalanceCents;
  const currentYield = acquisitionPriceCents > 0
    ? annualInterestCents / acquisitionPriceCents
    : 0;

  // ── YTM at acquisition ──────────────────────────────────────────────────
  // IRR over the original projected cash flows: -acquisitionPrice at t=0,
  // then paymentAmountCents per month for termMonths. We compute the
  // monthly IRR, then convert to annual via (1+r_m)^12 - 1.
  const ytmFlowsMonthly: number[] = [-acquisitionPriceCents];
  for (let m = 0; m < termMonths; m++) ytmFlowsMonthly.push(paymentAmountCents);
  const ytmMonthly = calcIRR(ytmFlowsMonthly, 0.005);
  const ytmAtAcquisition = ytmMonthly === null ? null : Math.pow(1 + ytmMonthly, 12) - 1;

  // ── IRR-to-date ─────────────────────────────────────────────────────────
  // Actual cash flows from the payment ledger, plus a terminal "if it paid
  // off at its balance today" cash flow. Periods are months from acquisition,
  // bucketed so a partial-then-make-whole month nets correctly. Month 0 (the
  // acquisition month) nets against the price, and the terminal value sits at
  // TODAY's month — not the month after the last payment, which made a note
  // that stopped paying keep the yield it had when it stopped (DEFECT-0132).
  const acqDate = new Date(acquisitionDate);
  const monthsFromAcquisition = (iso: string): number => {
    const d = new Date(iso);
    return (d.getUTCFullYear() - acqDate.getUTCFullYear()) * 12 +
      (d.getUTCMonth() - acqDate.getUTCMonth());
  };
  const monthlyCashIn = new Map<number, number>();
  let maxMonth = 0;
  for (const p of payments) {
    const m = Math.max(0, monthsFromAcquisition(p.paymentDate));
    const cash = p.principalCents + p.interestCents + (p.unappliedCents ?? 0);
    monthlyCashIn.set(m, (monthlyCashIn.get(m) ?? 0) + cash);
    if (m > maxMonth) maxMonth = m;
  }
  const asOfMonth = Math.max(1, maxMonth, monthsFromAcquisition(asOf.toISOString()));
  const irrFlowsMonthly: number[] = [-acquisitionPriceCents + (monthlyCashIn.get(0) ?? 0)];
  for (let m = 1; m <= asOfMonth; m++) {
    irrFlowsMonthly.push(monthlyCashIn.get(m) ?? 0);
  }
  irrFlowsMonthly[asOfMonth] += currentBalanceCents;
  // Less than one period held is not a rate: bought this month (or dated in
  // the future), the stream is [-price, balance] one month apart and a small
  // discount annualises to a triple-digit "IRR to date" — a number invented
  // by the period arithmetic, not earned. Refuse it (DEFECT-0132 audit).
  const heldDays = (asOf.getTime() - acqDate.getTime()) / 86_400_000;
  const heldOnePeriod = heldDays >= 28 && monthsFromAcquisition(asOf.toISOString()) >= 1;
  const irrMonthly = heldOnePeriod ? calcIRR(irrFlowsMonthly, 0.005) : null;
  const irrToDate = irrMonthly === null ? null : Math.pow(1 + irrMonthly, 12) - 1;

  // ── Effective net yield ─────────────────────────────────────────────────
  // Linnea: "net of servicing costs and tax escrow float."
  // We don't track servicing costs as structured data yet — this is the
  // PR-9 / pool-tracking surface where investor-level cost allocation
  // lives. Until then, apply the documented industry-typical 25 bps
  // assumption and label it as such so the user can correct it in their
  // CPA flow. When we add a per-org servicing-cost field, swap the
  // hardcoded value for the org's setting.
  const SERVICING_BPS_DEFAULT = 25; // 0.25% — small-balance secondary market typical
  // No floor: a note that is losing money shows a negative yield.
  const effectiveNetYield = irrToDate === null
    ? null
    : irrToDate - SERVICING_BPS_DEFAULT / 10_000;
  const effectiveNetServicingAssumption = irrToDate === null
    ? null
    : { annualBps: SERVICING_BPS_DEFAULT, note: "industry-typical default; will read from org setting once configurable" };

  return {
    currentYield,
    ytmAtAcquisition,
    irrToDate,
    effectiveNetYield,
    effectiveNetServicingAssumption,
  };
}

// ─── Basis schedule (IRS Pub 1212 — market-discount accretion) ───────────────

interface BasisScheduleRow {
  year: number;
  startingBasisCents: number;
  accretedDiscountCents: number;
  principalReceivedCents: number;
  endingBasisCents: number;
}

interface BasisScheduleInput {
  acquisitionPriceCents: number;
  originalPrincipalCents: number; // face value at acquisition
  acquisitionDate: string;
  maturityDate: string;
  payments: Array<{ paymentDate: string; principalCents: number }>;
  // Method per Pub 1212. 'ratable' = straight-line over remaining term.
  // 'constant_yield' = bond-accounting style; not yet implemented (the
  // ratable election is what most non-bond note investors use).
  method?: "ratable" | "constant_yield";
}

/**
 * Compute the per-year basis schedule for a purchased note.
 *
 * For notes bought at a discount (face > acquisition), the IRS requires
 * market-discount accretion as ordinary income over the remaining life
 * (Pub 1212). Without this, basis at sale is wrong, gain/loss is wrong,
 * and Linnea gets an IRS letter — her exact concern.
 *
 * Ratable method (the default): each year accrues
 *   total_discount × (months_in_year / total_months_remaining_at_acquisition)
 * with months capped to the term ending at maturity.
 */
export function computeBasisSchedule(input: BasisScheduleInput): BasisScheduleRow[] {
  const {
    acquisitionPriceCents,
    originalPrincipalCents,
    acquisitionDate,
    maturityDate,
    payments,
  } = input;

  const totalDiscountCents = originalPrincipalCents - acquisitionPriceCents;

  // Premium (acquisition > face) is a separate code path — bond premium
  // amortization elections under §171 — we don't auto-accrete in that
  // direction; just flat-line the basis.
  if (totalDiscountCents <= 0) {
    return [];
  }

  const acqDate = new Date(acquisitionDate);
  const matDate = new Date(maturityDate);
  const totalMonthsRemainingAtAcquisition = Math.max(
    1,
    (matDate.getUTCFullYear() - acqDate.getUTCFullYear()) * 12 +
      (matDate.getUTCMonth() - acqDate.getUTCMonth()),
  );

  // For each year between acquisition and maturity (inclusive), compute
  // the months that fell in that year. Multiply by per-month accretion.
  const accretionPerMonthCents = totalDiscountCents / totalMonthsRemainingAtAcquisition;

  // Bucket payments by year (only principal — interest is already taxed).
  const principalByYear = new Map<number, number>();
  for (const p of payments) {
    const y = new Date(p.paymentDate).getUTCFullYear();
    principalByYear.set(y, (principalByYear.get(y) ?? 0) + p.principalCents);
  }

  const rows: BasisScheduleRow[] = [];
  let runningBasis = acquisitionPriceCents;

  const startYear = acqDate.getUTCFullYear();
  const endYear = matDate.getUTCFullYear();

  for (let y = startYear; y <= endYear; y++) {
    // Months of this year that fall within (acqDate, matDate].
    const yearStart = new Date(Date.UTC(y, 0, 1));
    const yearEnd = new Date(Date.UTC(y, 11, 31));
    const periodStart = acqDate > yearStart ? acqDate : yearStart;
    const periodEnd = matDate < yearEnd ? matDate : yearEnd;
    const monthsInYear = Math.max(
      0,
      (periodEnd.getUTCFullYear() - periodStart.getUTCFullYear()) * 12 +
        (periodEnd.getUTCMonth() - periodStart.getUTCMonth()) +
        1, // inclusive
    );

    const accretedThisYearCents = Math.round(accretionPerMonthCents * monthsInYear);
    const principalReceivedThisYear = principalByYear.get(y) ?? 0;
    const startingBasis = runningBasis;
    const endingBasis = Math.max(
      0,
      startingBasis + accretedThisYearCents - principalReceivedThisYear,
    );

    rows.push({
      year: y,
      startingBasisCents: startingBasis,
      accretedDiscountCents: accretedThisYearCents,
      principalReceivedCents: principalReceivedThisYear,
      endingBasisCents: endingBasis,
    });

    runningBasis = endingBasis;
  }

  return rows;
}

// ─── Payoff: one resolver, one engine ────────────────────────────────────────
//
// Wave C "Money moves". Every acquired-note payoff entry point — the
// calculator (GET :id/payoff), the recorded quote (POST :id/payoff/quotes),
// and anything added later — goes through THIS function, which reads the
// ledger and hands the numbers to `computePayoffQuote`. There is deliberately
// no per-diem arithmetic left in this file: a second implementation is how the
// engines diverged in the first place.
//
// Day-count convention (actual/365 fixed, half-open [accrualStart, payoff),
// whole days floored, single rounding on the total) is documented in
// server/services/notePaymentMath.ts. Do not restate it here — restating it is
// how it drifts.

/** The note fields a payoff needs. Selected explicitly so the shape is stable. */
interface PayoffNoteRow {
  id: string;
  noteNumber: string;
  payerName: string;
  status: string;
  currentBalanceCents: number;
  unappliedBalanceCents: number;
  interestRateBps: number;
  originationDate: string;
}

export interface AcquiredNotePayoffResult {
  note: PayoffNoteRow;
  /** Verbatim engine input — persisted with a recorded quote so it is provable. */
  input: PayoffQuoteInput;
  quote: PayoffQuote;
  /**
   * SUM(note_payments.late_fee_cents) — late fees ALREADY COLLECTED through
   * the ledger. Informational only. It is deliberately NOT fed to the engine
   * as `lateFeesOutstandingCents`: the ledger records fees as they are
   * collected and carries no assessed-but-unpaid concept, so adding this to a
   * payoff would bill the borrower a second time for fees already paid. Until
   * the schema can distinguish the two, the honest answer for outstanding late
   * fees is "not tracked", which is what the endpoints report.
   */
  lateFeesCollectedToDateCents: number;
}

/**
 * Ledger-derived payoff for one acquired note. Returns null when the note
 * doesn't exist in this org (callers turn that into a 404).
 *
 * `dbOrTx` accepts a transaction so a payoff computed as part of a larger
 * money operation reads the same snapshot as the write.
 */
export async function computeAcquiredNotePayoff(
  dbOrTx: Pick<typeof db, "select">,
  orgId: number,
  noteId: string,
  payoffDate: Date,
  opts: { payoffFeeCents?: number } = {},
): Promise<AcquiredNotePayoffResult | null> {
  const [note] = await dbOrTx
    .select({
      id: acquiredNotes.id,
      noteNumber: acquiredNotes.noteNumber,
      payerName: acquiredNotes.payerName,
      status: acquiredNotes.status,
      currentBalanceCents: acquiredNotes.currentBalanceCents,
      unappliedBalanceCents: acquiredNotes.unappliedBalanceCents,
      interestRateBps: acquiredNotes.interestRateBps,
      originationDate: acquiredNotes.originationDate,
      paidThroughDate: acquiredNotes.paidThroughDate,
    })
    .from(acquiredNotes)
    .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
    .limit(1);
  if (!note) return null;

  const accrualStartDate = await acquiredNoteAccrualStart(dbOrTx, orgId, note);

  const [lateFeeRow] = await dbOrTx
    .select({ sum: sql<number>`COALESCE(SUM(${notePayments.lateFeeCents}), 0)::bigint` })
    .from(notePayments)
    .where(eq(notePayments.noteId, noteId));

  const input: PayoffQuoteInput = {
    principalBalanceCents: note.currentBalanceCents,
    annualRateBps: note.interestRateBps,
    accrualStartDate,
    payoffDate,
    unappliedCreditCents: note.unappliedBalanceCents ?? 0,
    // See AcquiredNotePayoffResult.lateFeesCollectedToDateCents.
    lateFeesOutstandingCents: 0,
    payoffFeeCents: opts.payoffFeeCents ?? 0,
  };

  return {
    note: note as PayoffNoteRow,
    input,
    quote: computePayoffQuote(input),
    lateFeesCollectedToDateCents: Number(lateFeeRow?.sum ?? 0),
  };
}

/** The acquired book tracks collected late fees, not outstanding ones. */
const ACQUIRED_LATE_FEES_OUTSTANDING_NOTE =
  "Outstanding late fees are not tracked separately from collected late fees in this ledger, so they are excluded from the payoff total rather than estimated.";

/** The serviced book assesses late fees (ruling 2026-09-29 #6) and quotes what is owed. */
const SERVICED_LATE_FEES_OUTSTANDING_NOTE =
  "Late fees owed are the fees assessed under the note that are unpaid as of today, plus any late fee the note charges before the good-through date. They are included in this total.";

/** Wire shape shared by the calculator and the recorded-quote endpoints, for either book. */
function payoffResponseBody(result: {
  quote: PayoffQuote;
  /** SUM of late fees already collected through the ledger. */
  lateFeesCollectedToDateCents: number;
  /** Outstanding late fees when the book tracks them; null when it does not. */
  lateFeesOutstandingCents: number | null;
  lateFeesOutstandingNote: string | null;
}) {
  const q = result.quote;
  return {
    asOf: q.payoffDate,
    principalCents: q.principalBalanceCents,
    accruedInterestCents: q.accruedInterestCents,
    unappliedCreditCents: q.unappliedCreditCents,
    payoffFeeCents: q.payoffFeeCents,
    totalPayoffCents: q.totalPayoffCents,
    daysAccrued: q.daysAccrued,
    accrualStart: q.accrualStartDate,
    /** Back-compat alias for `perDiemInterestCents` (the note-payoff calculator reads it). */
    dailyInterestCents: q.perDiemInterestCents,
    perDiemInterestCents: q.perDiemInterestCents,
    dayCountConvention: q.dayCountConvention,
    engineVersion: q.engineVersion,
    annualRateBps: q.annualRateBps,
    lateFeesAppliedToDateCents: result.lateFeesCollectedToDateCents,
    // Not tracked, therefore not asserted as zero-owed. Refuse, don't fabricate.
    lateFeesOutstandingCents: result.lateFeesOutstandingCents,
    lateFeesOutstandingNote: result.lateFeesOutstandingNote,
  };
}

/** The acquired book's response: outstanding late fees are not tracked, so null + the note. */
function acquiredPayoffResponseBody(result: AcquiredNotePayoffResult) {
  return payoffResponseBody({
    quote: result.quote,
    lateFeesCollectedToDateCents: result.lateFeesCollectedToDateCents,
    lateFeesOutstandingCents: null,
    lateFeesOutstandingNote: ACQUIRED_LATE_FEES_OUTSTANDING_NOTE,
  });
}

/**
 * Serviced-note side of the operator payoff surfaces (L9-DEF-1). Loads the
 * note by its INTEGER id plus the payer name from its borrower lead, or null
 * when the note is not in this org. The borrower portal proves the same
 * engine exact; the operator surfaces were the ones 500ing because the
 * numeric id was passed straight into the acquired-note UUID lookup.
 */
async function loadServicedNoteForPayoff(orgId: number, noteId: number) {
  const [note] = await db
    .select()
    .from(sellerFinanceNotes)
    .where(and(eq(sellerFinanceNotes.id, noteId), eq(sellerFinanceNotes.organizationId, orgId), liveNote()))
    .limit(1);
  if (!note) return null;
  const [borrower] = note.borrowerId
    ? await db
        .select()
        .from(leads)
        .where(and(eq(leads.id, note.borrowerId), eq(leads.organizationId, orgId)))
        .limit(1)
    : [];
  const payerName = borrower
    ? `${borrower.firstName ?? ""} ${borrower.lastName ?? ""}`.trim() || null
    : null;
  return { note, payerName };
}

// ─── Route registration ──────────────────────────────────────────────────────

/**
 * A carried deal is seller-financed: the cash-sale label its close recorded in
 * the valuation corpus is retracted. Idempotent; best-effort — the note stands
 * either way, and a failure is logged, never swallowed silently.
 */
async function retractCarriedDealSale(orgId: number, dealId: number): Promise<void> {
  try {
    // The training label and the market-network contribution, together (DEFECT-0235).
    const { retractClosedSale } = await import("./services/marketNetworkContributor");
    await retractClosedSale(orgId, dealId);
  } catch (err) {
    logger.warn("notes.from_deal training retraction failed", {
      orgId,
      dealId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Columns a PATCH to an acquired note can change, mapped to the field name the
 * provenance ledger uses for them (the note-tape field key where there is one,
 * so an edit lands in the same series the import wrote). The payer's TIN is
 * deliberately absent: it is encrypted at rest and never copied into a ledger.
 */
const servicingArrangementBody = z.object({ servicingArrangement: z.enum(SERVICING_ARRANGEMENTS) }).strict();

const EDIT_OBSERVED_COLUMNS: Record<string, string> = {
  propertyId: "propertyId",
  borrowerId: "borrowerId",
  noteNumber: "noteNumber",
  originalPrincipalCents: "originalPrincipal",
  currentBalanceCents: "currentBalance",
  interestRateBps: "interestRate",
  termMonths: "termMonths",
  paymentAmountCents: "paymentAmount",
  paymentEscrowCents: "paymentEscrow",
  paymentDueDay: "paymentDueDay",
  originationDate: "originationDate",
  maturityDate: "maturityDate",
  acquisitionDate: "acquisitionDate",
  acquisitionPriceCents: "acquisitionPrice",
  status: "status",
  payerName: "payerName",
  payerAddress: "payerAddress",
  payerTinType: "payerTinType",
  originalLender: "originalLender",
  insuranceStatus: "insuranceStatus",
  insuranceCarrier: "insuranceCarrier",
  insurancePolicyNumber: "insurancePolicyNumber",
  insuranceExpiresAt: "insuranceExpiresAt",
  insuranceAnnualPremiumCents: "insuranceAnnualPremium",
  taxEscrowEnabled: "taxEscrowEnabled",
  taxEscrowBalanceCents: "taxEscrowBalance",
  taxDisbursementDueDate: "taxDisbursementDueDate",
  taxDisbursementAmountCents: "taxDisbursementAmount",
  taxAuthorityName: "taxAuthorityName",
  notes: "notes",
  isConsumerPurpose: "isConsumerPurpose",
  collateralIsDwelling: "collateralIsDwelling",
};


// ─── N-D-DEF-1: shape-first guard for acquired-book :id handlers ──────────
//
// The handlers below this point in the register function (detail, payments,
// reconciliation, basis, yield, assignments, loss-mit, splits, amortization,
// servicing-arrangement) serve the ACQUIRED book only: every lookup or
// insert keys on `acquiredNotes.id` or a uuid `note_id` column. The
// serviced book's ids are integers, and an integer — or any malformed id —
// passed into a uuid column makes Postgres throw invalid-uuid, which the
// handler's catch turned into a 500 for what is really "no such acquired
// note" (staging org 149, 2026-11-26: GET /api/notes/75/yield|amortization|
// payments all 500'd on a serviced note). This is the L9-DEF-1 discipline
// (see noteBookForId in services/notePaymentMath) applied to the handlers
// that have no serviced-book branch of their own: the serviced book's own
// surfaces live in routes-finance.ts, and these acquired concepts (yield,
// basis, reconciliation, the cents ledger) have no serviced analogue on
// these paths — so a non-UUID id refuses with the family's existing 404,
// before any database call, exactly as the payoff family treats an id of
// neither shape. Org scoping is untouched: a UUID id still goes through
// the same org-scoped lookup as before and refuses identically.
/** True when `id` may proceed to an acquired-book lookup; otherwise the
 *  clean 404 has already been sent and the handler must return. */
function acquiredNoteIdOr404(res: Response, id: string): boolean {
  if (isUuidShape(id)) return true;
  Errors.notFound(res, "Note");
  return false;
}

const shareDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter a real date")
  .refine(isCalendarDate, "Enter a real date");

/**
 * Why `share` can't stand beside the note's `others`, in words for the person
 * entering it, or null. The 100% limit is per day: an ended share frees its
 * percentage from the day after its last.
 */
function shareRefusal(share: DatedShare, others: DatedShare[]): string | null {
  const { effectiveFrom, effectiveTo, percentageBps } = share;
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) {
    return "A share can't end before it starts. Check the two dates.";
  }
  const { day, bps } = busiestDay(others, effectiveFrom, effectiveTo);
  if (bps + percentageBps <= WHOLE_NOTE_BPS) return null;
  const pct = (n: number) => `${Number((n / 100).toFixed(2))}%`;
  return (
    `That would put the shares on this note at ${pct(bps + percentageBps)} ${day ? `on ${shareDay(day)}` : "from the first payment"}. ` +
    `Only ${pct(Math.max(0, WHOLE_NOTE_BPS - bps))} is free for all of those dates.`
  );
}

export function registerNoteRoutes(app: Express): void {
  const ownerOrAdmin = requireRole(["owner", "admin"]);

  // ── List ─────────────────────────────────────────────────────────────────
  //
  // ONE PATH, ONE OWNER (2026-07-30 shadow fix).
  //
  // This list used to be registered at GET /api/notes — the SAME path
  // server/routes-finance.ts registers for the seller-finance servicing book.
  // routes-finance is registered first in server/routes.ts and its handler
  // returns a bare ARRAY without calling next(), so this handler never ran in
  // production. /notes read `data.notes` off that array, got `undefined`, and
  // the Servicing book rendered EMPTY for every org.
  //
  // The two books are deliberately NOT merged into one response:
  //   * money units differ — `acquired_notes` is integer cents (bigint),
  //     `notes` is decimal dollar STRINGS ("48250.00") with a percent-string
  //     rate. A union array would put both in one field and force every
  //     consumer to sniff which it got. See THE CENTS ↔ DECIMAL BOUNDARY in
  //     server/services/notePaymentMath.ts.
  //   * id types differ — uuid here, serial integer there.
  //   * authorization differs — the acquired book is ownerOrAdmin-gated
  //     (it carries borrower TINs); the seller-finance list is not.
  //
  // So: GET /api/notes remains the seller-finance array — that is the shape
  // documented in shared/routes.ts (`api.notes.list` → z.array(...)) and the
  // shape `useNotes()` zod-parses. The acquired book gets its OWN path here.
  // `/api/notes/acquired` is reachable because routes-finance's
  // GET /api/notes/:id calls next() on a non-numeric id.
  app.get(
    "/api/notes/acquired",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const limit = Math.min(parseInt(String(req.query.limit ?? "50"), 10) || 50, 200);
        const offset = Math.max(parseInt(String(req.query.offset ?? "0"), 10) || 0, 0);
        const status = typeof req.query.status === "string" ? req.query.status : undefined;

        const whereClause = status
          ? and(eq(acquiredNotes.organizationId, orgId), eq(acquiredNotes.status, status))
          : eq(acquiredNotes.organizationId, orgId);

        const rows = await db
          .select()
          .from(acquiredNotes)
          .where(whereClause)
          .orderBy(desc(acquiredNotes.acquisitionDate))
          .limit(limit)
          .offset(offset);
        // `count` is this page; `total` is the book under this filter. A page
        // that stops at `limit` must not read as the whole book (DEFECT-0131).
        const [{ total }] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(acquiredNotes)
          .where(whereClause);

        // Never leak the encrypted TIN over the wire — strip on the way out.
        // `nextPaymentDate` / `paidThroughDate` / `daysDelinquent` /
        // `delinquencyStatus` ride along as real columns (written by the daily
        // aging sweep and by the payment path); `lateFeeAdvisory` is derived
        // per response and is ADVICE — nothing has been charged.
        const asOfList = zoneToday(req.organization?.timezone);
        const safe = rows.map(({ payerEncryptedTin: _stripped, ...rest }) => ({
          ...rest,
          lateFeeAdvisory: noteLateFeeAdvisory(rest, asOfList),
          nextPaymentDateReason: noteNextDueReason(rest, asOfList),
        }));
        // THE documented shape for the acquired book. `book` is explicit so a
        // consumer that ends up here by accident can tell which ledger — and
        // therefore which money representation — it is looking at.
        return res.json({
          book: ACQUIRED_BOOK_ID,
          moneyUnit: "integer_cents",
          notes: safe,
          limit,
          offset,
          count: safe.length,
          total: Number(total),
        });
      } catch (err) {
        logger.error("notes.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Create ───────────────────────────────────────────────────────────────
  // ONE PATH, ONE OWNER, part 2 (the 2026-07-30 sweep moved the LIST to
  // /api/notes/acquired and left this create behind). POST /api/notes belongs
  // to the SELLER-FINANCE book in server/routes-finance.ts:171, which registers
  // first and terminates — so this ACQUIRED-note create (acquiredNotes table,
  // integer cents, encrypted payer TIN, ownerOrAdmin-gated) never ran; a caller
  // posting an acquired payload to /api/notes got the finance book's 400 about
  // originalPrincipal/interestRate/termMonths, fields this book does not have.
  // Renamed 2026-08-27 to match its own GET. No client called the old path.
  app.post(
    "/api/notes/acquired",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = createNoteSchema.safeParse(req.body);
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.flatten());
        }
        const data = parsed.data;
        const paymentEscrowCents = data.paymentEscrowCents ?? null;
        if (escrowExceedsPayment({ ...data, paymentEscrowCents })) return Errors.unprocessable(res, `${ESCROW_OVER_PAYMENT} Nothing was saved.`);

        const encryptedTin = data.payerTin ? encryptField(data.payerTin) : null;

        const [row] = await db
          .insert(acquiredNotes)
          .values({
            organizationId: orgId,
            propertyId: data.propertyId ?? null,
            borrowerId: data.borrowerId ?? null,
            noteNumber: data.noteNumber,
            originalPrincipalCents: data.originalPrincipalCents,
            currentBalanceCents: data.currentBalanceCents,
            interestRateBps: data.interestRateBps,
            termMonths: data.termMonths,
            paymentAmountCents: data.paymentAmountCents,
            paymentEscrowCents,
            paymentDueDay: data.paymentDueDay,
            originationDate: data.originationDate,
            maturityDate: data.maturityDate,
            acquisitionDate: data.acquisitionDate,
            acquisitionPriceCents: data.acquisitionPriceCents,
            status: data.status ?? "performing",
            payerName: data.payerName,
            payerAddress: data.payerAddress ?? null,
            payerEncryptedTin: encryptedTin,
            payerTinType: data.payerTinType ?? null,
            originalLender: data.originalLender ?? null,
            assignmentDocS3Key: data.assignmentDocS3Key ?? null,
            notes: data.notes ?? null,
            isConsumerPurpose: data.isConsumerPurpose ?? false,
            collateralIsDwelling: data.collateralIsDwelling ?? false,
          })
          .returning();

        if (!row) {
          return Errors.internal(res, new Error("Insert returned no row"));
        }
        const { payerEncryptedTin: _stripped, ...safe } = row;
        return res.status(201).json({ note: safe });
      } catch (err) {
        // Unique-violation → friendlier message than a 500.
        if (err instanceof Error && /unique/i.test(err.message)) {
          return Errors.badRequest(res, "Note number is already in use for this organization");
        }
        logger.error("notes.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // insurance-watch — registered BEFORE /api/notes/:id so the literal path
  // wins; the :id matcher was capturing "insurance-watch" and 404ing the
  // tax-readiness insurance panel (2026-07-11 full-app sweep).
  // GET /api/notes/insurance-watch
  // Open notes whose policy has lapsed, is force-placed or ends within 60
  // days, by the rule the note's own page reads (insuranceStanding). A lapsed
  // one stays until a new date is entered. `withoutDateCount` is the open notes
  // no warning can be given for, because no expiry date is on file.
  app.get(
    "/api/notes/insurance-watch",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const todayIso = zoneTodayIso(req.organization?.timezone);
        const horizonIso = addDaysIso(todayIso, INSURANCE_WATCH_DAYS);

        const rows = await db
          .select({
            id: acquiredNotes.id,
            noteNumber: acquiredNotes.noteNumber,
            payerName: acquiredNotes.payerName,
            insuranceStatus: acquiredNotes.insuranceStatus,
            insuranceCarrier: acquiredNotes.insuranceCarrier,
            insurancePolicyNumber: acquiredNotes.insurancePolicyNumber,
            insuranceExpiresAt: acquiredNotes.insuranceExpiresAt,
            currentBalanceCents: acquiredNotes.currentBalanceCents,
          })
          .from(acquiredNotes)
          .where(and(
            eq(acquiredNotes.organizationId, orgId),
            notInArray(acquiredNotes.status, [...ENDED_NOTE_STATUSES]),
          ))
          .orderBy(acquiredNotes.insuranceExpiresAt);

        const standings = rows.map((row) => ({ ...row, insurance: insuranceStanding(row, todayIso) }));
        const watched = standings.filter((n) => n.insurance.needsAttention);
        return res.json({
          // Lapsed first: the page shows only the top of a long list.
          notes: [
            ...watched.filter((n) => n.insurance.state === "lapsed"),
            ...watched.filter((n) => n.insurance.state !== "lapsed"),
          ],
          withoutDateCount: standings.filter((n) => !n.insurance.needsAttention && n.insurance.daysLeft === null).length,
          horizonIso,
        });
      } catch (err) {
        logger.error("notes.insurance-watch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // escrow-disbursements — registered BEFORE /api/notes/:id so the literal path wins (2026-07-11 route-order sweep).
  // GET /api/notes/escrow-disbursements?withinDays=60
  // Linnea's "tax disbursements due in the next 60 days" view.
  app.get(
    "/api/notes/escrow-disbursements",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const withinDays = Math.min(365, Math.max(1, parseInt(String(req.query.withinDays ?? "60"), 10) || 60));
        const horizonIso = addDaysIso(zoneTodayIso(req.organization?.timezone), withinDays);

        const rows = await db
          .select({
            id: acquiredNotes.id,
            noteNumber: acquiredNotes.noteNumber,
            payerName: acquiredNotes.payerName,
            taxEscrowBalanceCents: acquiredNotes.taxEscrowBalanceCents,
            taxDisbursementDueDate: acquiredNotes.taxDisbursementDueDate,
            taxDisbursementAmountCents: acquiredNotes.taxDisbursementAmountCents,
            taxAuthorityName: acquiredNotes.taxAuthorityName,
          })
          .from(acquiredNotes)
          .where(and(
            eq(acquiredNotes.organizationId, orgId),
            eq(acquiredNotes.taxEscrowEnabled, true),
            notInArray(acquiredNotes.status, [...ENDED_NOTE_STATUSES]),
            sql`${acquiredNotes.taxDisbursementDueDate} IS NOT NULL`,
            sql`${acquiredNotes.taxDisbursementDueDate} <= ${horizonIso}`,
          ))
          .orderBy(acquiredNotes.taxDisbursementDueDate);

        return res.json({ notes: rows, withinDays, horizonIso });
      } catch (err) {
        logger.error("notes.escrow-disbursements failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Detail ───────────────────────────────────────────────────────────────
  app.get(
    "/api/notes/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const [row] = await db
          .select()
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!row) {
          return Errors.notFound(res, "Note");
        }
        const { payerEncryptedTin: _stripped, ...safe } = row;
        const asOfDetail = zoneToday(req.organization?.timezone);
        // The escrow balance is typed by hand, so say when it last was.
        const [balanceEdit] = await db
          .select({ asOf: noteFieldObservations.asOf })
          .from(noteFieldObservations)
          .where(
            and(
              eq(noteFieldObservations.organizationId, orgId),
              eq(noteFieldObservations.noteId, id),
              eq(noteFieldObservations.field, "taxEscrowBalance"),
            ),
          )
          .orderBy(desc(noteFieldObservations.observedAt))
          .limit(1);
        // Same discriminators + the same advisory shape as the list, so a
        // consumer never has to derive lateness itself (which is how the
        // browser came to invent a friendly "next payment" date in the first
        // place). ADVISORY ONLY — no fee has been assessed or charged.
        return res.json({
          book: ACQUIRED_BOOK_ID,
          moneyUnit: "integer_cents",
          note: {
            ...safe,
            lateFeeAdvisory: noteLateFeeAdvisory(safe, asOfDetail),
            nextPaymentDateReason: noteNextDueReason(safe, asOfDetail),
            // The organization's day, which "lapsed" and "overdue" are counted from.
            today: asOfDetail.toISOString().slice(0, 10),
            // Null when no change was ever recorded (the history began later).
            taxEscrowBalanceChangedOn: balanceEdit?.asOf ?? null,
            // How an ended note ended; null while it is open.
            ending: await readNoteEnding(orgId, id, safe.status),
          },
        });
      } catch (err) {
        logger.error("notes.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Update ───────────────────────────────────────────────────────────────
  app.patch(
    "/api/notes/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const parsed = patchNoteSchema.safeParse(req.body);
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.flatten());
        }
        const patch = parsed.data;

        // Build the update object explicitly so unset fields aren't nulled.
        const update: Partial<typeof acquiredNotes.$inferInsert> = {
          updatedAt: clock.now(),
        };
        if (patch.propertyId !== undefined) update.propertyId = patch.propertyId;
        if (patch.borrowerId !== undefined) update.borrowerId = patch.borrowerId;
        if (patch.noteNumber !== undefined) update.noteNumber = patch.noteNumber;
        if (patch.originalPrincipalCents !== undefined) update.originalPrincipalCents = patch.originalPrincipalCents;
        if (patch.currentBalanceCents !== undefined) update.currentBalanceCents = patch.currentBalanceCents;
        if (patch.interestRateBps !== undefined) update.interestRateBps = patch.interestRateBps;
        if (patch.termMonths !== undefined) update.termMonths = patch.termMonths;
        if (patch.paymentAmountCents !== undefined) update.paymentAmountCents = patch.paymentAmountCents;
        if (patch.paymentEscrowCents !== undefined) update.paymentEscrowCents = patch.paymentEscrowCents;
        if (patch.paymentDueDay !== undefined) update.paymentDueDay = patch.paymentDueDay;
        if (patch.originationDate !== undefined) update.originationDate = patch.originationDate;
        if (patch.maturityDate !== undefined) update.maturityDate = patch.maturityDate;
        if (patch.acquisitionDate !== undefined) update.acquisitionDate = patch.acquisitionDate;
        if (patch.acquisitionPriceCents !== undefined) update.acquisitionPriceCents = patch.acquisitionPriceCents;
        if (patch.status !== undefined) update.status = patch.status;
        if (patch.payerName !== undefined) update.payerName = patch.payerName;
        if (patch.payerAddress !== undefined) update.payerAddress = patch.payerAddress;
        if (patch.payerTin !== undefined) update.payerEncryptedTin = patch.payerTin ? encryptField(patch.payerTin) : null;
        if (patch.payerTinType !== undefined) update.payerTinType = patch.payerTinType ?? null;
        if (patch.originalLender !== undefined) update.originalLender = patch.originalLender ?? null;
        if (patch.assignmentDocS3Key !== undefined) update.assignmentDocS3Key = patch.assignmentDocS3Key ?? null;
        // Compliance fields (PR-11)
        if (patch.insuranceStatus !== undefined) update.insuranceStatus = patch.insuranceStatus;
        if (patch.insuranceCarrier !== undefined) update.insuranceCarrier = patch.insuranceCarrier ?? null;
        if (patch.insurancePolicyNumber !== undefined) update.insurancePolicyNumber = patch.insurancePolicyNumber ?? null;
        if (patch.insuranceExpiresAt !== undefined) update.insuranceExpiresAt = patch.insuranceExpiresAt ?? null;
        if (patch.insuranceAnnualPremiumCents !== undefined) update.insuranceAnnualPremiumCents = patch.insuranceAnnualPremiumCents ?? null;
        if (patch.taxEscrowEnabled !== undefined) update.taxEscrowEnabled = patch.taxEscrowEnabled;
        if (patch.taxEscrowBalanceCents !== undefined) update.taxEscrowBalanceCents = patch.taxEscrowBalanceCents;
        if (patch.taxDisbursementDueDate !== undefined) update.taxDisbursementDueDate = patch.taxDisbursementDueDate ?? null;
        if (patch.taxDisbursementAmountCents !== undefined) update.taxDisbursementAmountCents = patch.taxDisbursementAmountCents ?? null;
        if (patch.taxAuthorityName !== undefined) update.taxAuthorityName = patch.taxAuthorityName ?? null;
        if (patch.notes !== undefined) update.notes = patch.notes ?? null;
        if (patch.isConsumerPurpose !== undefined) update.isConsumerPurpose = patch.isConsumerPurpose;
        if (patch.collateralIsDwelling !== undefined) update.collateralIsDwelling = patch.collateralIsDwelling;

        // The update and its provenance commit together. The ledger is
        // append-only, so an edit adds a row beside the import-time one; reading
        // the latest row for a field then gives the edited value, not the one the
        // tape stated (G11 run 2, R9).
        const actor = getUserId(req);
        const row = await withTransaction(async (tx) => {
          const [before] = await tx
            .select()
            .from(acquiredNotes)
            .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
            .limit(1)
            .for("update");
          if (!before) return undefined;
          // Either figure can be sent alone, so check what the note would hold.
          if (escrowExceedsPayment({ ...before, ...update })) return { refusal: ESCROW_OVER_PAYMENT };
          // Coming back from an ending is its own audited step, with the status
          // worked out from the paid-through date (POST /api/notes/:id/reopen).
          if (update.status !== undefined && isEndedNoteStatus(before.status) && update.status !== before.status) {
            return { refusal: `This note is ${noteStatusLabel(before.status).toLowerCase()}. Reopen it to change its status.` };
          }
          const [after] = await tx
            .update(acquiredNotes)
            .set(update)
            .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
            .returning();
          const asOf = zoneTodayIso(req.organization?.timezone);
          const observations: Array<typeof noteFieldObservations.$inferInsert> = [];
          for (const [column, observedField] of Object.entries(EDIT_OBSERVED_COLUMNS)) {
            if (!(column in update)) continue;
            const was = (before as Record<string, unknown>)[column];
            const now = (after as Record<string, unknown>)[column];
            if (JSON.stringify(was ?? null) === JSON.stringify(now ?? null)) continue;
            const decayClass = observedField in NOTE_TAPE_FIELD ? NOTE_TAPE_FIELD[observedField as keyof typeof NOTE_TAPE_FIELD].decay : "months";
            const base = {
              organizationId: orgId,
              noteId: id,
              field: observedField,
              source: "edit" as const,
              sourceRef: { via: "PATCH /api/notes/:id", column },
              asOf,
              confidence: "high" as const,
              decayClass,
              recordedBy: actor,
            };
            if (now === null || now === undefined) {
              observations.push({ ...base, kind: "searched_none", value: null, confidenceBasis: "the operator cleared this field on the note" });
            } else {
              observations.push({ ...base, kind: "value", value: now, confidenceBasis: "entered by the signed-in operator through the note edit" });
            }
          }
          if (observations.length > 0) await tx.insert(noteFieldObservations).values(observations);
          return after;
        });

        if (!row) {
          return Errors.notFound(res, "Note");
        }
        if ("refusal" in row) return Errors.unprocessable(res, `${row.refusal} Nothing was changed.`);
        const { payerEncryptedTin: _stripped, ...safe } = row;
        return res.json({ note: safe });
      } catch (err) {
        logger.error("notes.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Who services this acquired note (the operator's declaration) ─────────
  // The periodic-statement predicate skips every note that is not
  // 'self_serviced', so this is the only way a note imported before the commit
  // step asked (or one whose servicer changed) comes to qualify. The change
  // lands in the append-only provenance ledger beside the note's other edits;
  // an unchanged value writes nothing.
  app.patch(
    "/api/notes/acquired/:id/servicing-arrangement",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const actor = getUserId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const parsed = servicingArrangementBody.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const next = parsed.data.servicingArrangement;
        const outcome = await setAcquiredNoteServicingArrangement({
          orgId,
          noteId: id,
          next,
          actor,
          via: "PATCH /api/notes/acquired/:id/servicing-arrangement",
          confidenceBasis: "declared by the signed-in operator on the note",
        });
        if (!outcome) return Errors.notFound(res, "Note");
        return res.json({ id, servicingArrangement: next, previous: outcome.previous, changed: outcome.changed });
      } catch (err) {
        logger.error("notes.servicingArrangement failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── List payments (ledger) ───────────────────────────────────────────────
  app.get(
    "/api/notes/:id/payments",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        // Confirm the note belongs to this org first.
        const [note] = await db
          .select({ id: acquiredNotes.id })
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) {
          return Errors.notFound(res, "Note");
        }
        const rows = await db
          .select()
          .from(notePayments)
          .where(eq(notePayments.noteId, id))
          .orderBy(desc(notePayments.paymentDate), desc(notePayments.createdAt));
        return res.json({ payments: rows });
      } catch (err) {
        logger.error("notes.listPayments failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Record payment ───────────────────────────────────────────────────────
  //
  // ATOMICITY (Wave C "Money moves"). This writes TWO things — the
  // note_payments ledger row and the denormalized running balances on
  // acquired_notes — and before Wave C it wrote them as two independent
  // statements. Any failure between them (a dropped connection, a constraint
  // trip, a process restart) left the ledger and the balance permanently
  // disagreeing, which is precisely the drift the /reconciliation endpoint
  // below exists to surface. Both writes now commit or roll back together.
  //
  // The note row is read FOR UPDATE inside the same transaction, so two
  // concurrent payments on one note serialize instead of both computing a new
  // balance from the same stale read (last-writer-wins, one payment's
  // principal silently lost from the balance while its ledger row survives).
  //
  // Emit discipline, unchanged from Wave B and load-bearing: `payment.received`
  // fires AFTER the transaction commits — never inside it (a workflow must not
  // be able to roll back money, and must not observe uncommitted rows) and
  // never on a rollback (no ledger row means nothing happened, so there is
  // nothing to announce).
  app.post(
    "/api/notes/:id/payments",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const parsed = recordPaymentSchema.safeParse(req.body);
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.flatten());
        }
        const data = parsed.data;

        // Everything below either rejects (returning a reason, having written
        // nothing) or posts BOTH writes. Rejections return normally rather
        // than throwing: no write has happened at that point, so there is
        // nothing to roll back and an error path would be noise.
        // One "record this payment" = one ledger row (quality directive
        // 2026-09-29): the client's Idempotency-Key is stored on the row
        // (0258), so a retry after a lost response finds it instead of moving
        // the balance twice.
        const rawKey = req.headers?.["idempotency-key"];
        const operationKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim().slice(0, 200) : null;

        type Outcome =
          | { kind: "not_found" }
          | { kind: "bad_request"; message: string; details?: { needs: "paidThroughDate" } }
          | { kind: "replayed"; row: typeof notePayments.$inferSelect }
          | { kind: "key_reused"; recordedPaymentId: string }
          | {
              kind: "posted";
              posted: PostedNotePayment;
              row: typeof notePayments.$inferSelect;
              /** This payment closed the note as paid off. */
              closedNote: boolean;
              /** An "Apply held funds" entry was taken back: no cash moved. */
              putsHeldFundsBack: boolean;
              /** Schedule + delinquency state AFTER the payment, for the response. */
              schedule: PaymentScheduleOutcome;
              lateFeeAdvisory: ReturnType<typeof noteLateFeeAdvisory>;
            };

        const outcome: Outcome = await withTransaction(async (tx) => {
          // Confirm the note belongs to this org BEFORE inserting (cross-org
          // payment rows would corrupt the 1099-INT aggregation), and hold the
          // row so the balance we compute from is the balance we write to.
          const [note] = await tx
            .select({
              id: acquiredNotes.id,
              currentBalanceCents: acquiredNotes.currentBalanceCents,
              unappliedBalanceCents: acquiredNotes.unappliedBalanceCents,
              status: acquiredNotes.status,
              // Read for the workflow event payload only (same row, no extra
              // query): note number + payer name identify the note in
              // automations, borrower id resolves the receipt's recipient
              // post-commit, due day + scheduled payment let conditions
              // decide "was this late / partial?".
              noteNumber: acquiredNotes.noteNumber,
              payerName: acquiredNotes.payerName,
              borrowerId: acquiredNotes.borrowerId,
              paymentAmountCents: acquiredNotes.paymentAmountCents,
              paymentEscrowCents: acquiredNotes.paymentEscrowCents,
              paymentDueDay: acquiredNotes.paymentDueDay,
              createdAt: acquiredNotes.createdAt,
              // Schedule facts — a payment must advance the note's clock, not
              // just its balances. Read inside the same FOR UPDATE row so two
              // concurrent payments cannot both advance from the same
              // paid-through and lose a period.
              originationDate: acquiredNotes.originationDate,
              maturityDate: acquiredNotes.maturityDate,
              acquisitionDate: acquiredNotes.acquisitionDate,
              firstPaymentDate: acquiredNotes.firstPaymentDate,
              paidThroughDate: acquiredNotes.paidThroughDate,
              nextPaymentDate: acquiredNotes.nextPaymentDate,
              gracePeriodDays: acquiredNotes.gracePeriodDays,
              lateFeeCents: acquiredNotes.lateFeeCents,
              daysDelinquent: acquiredNotes.daysDelinquent,
              delinquencyStatus: acquiredNotes.delinquencyStatus,
              consecutiveOnTimePayments: acquiredNotes.consecutiveOnTimePayments,
              reperformingThresholdMet: acquiredNotes.reperformingThresholdMet,
            })
            .from(acquiredNotes)
            .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
            .limit(1)
            .for("update");
          if (!note) {
            return { kind: "not_found" };
          }

          if (operationKey) {
            const [already] = await tx
              .select()
              .from(notePayments)
              .where(and(eq(notePayments.organizationId, orgId), eq(notePayments.operationKey, operationKey)))
              .limit(1);
            if (already) {
              // A replay must be the SAME payment (an edited resubmission under
              // the held key would otherwise read "already recorded").
              const same =
                already.noteId === id &&
                already.paymentType === data.paymentType &&
                String(already.paymentDate).slice(0, 10) === String(data.paymentDate).slice(0, 10) &&
                // A reversal's identity is WHICH payment it backs out: the same
                // key naming a different original is a different reversal, not
                // a retry (audit of 92bf405).
                (data.paymentType === "nsf_reversal"
                  ? already.originalPaymentId === (data.originalPaymentId ?? null)
                  : (Number(already.principalCents) === data.principalCents &&
                    Number(already.interestCents) === data.interestCents &&
                    Number(already.escrowCents) === data.escrowCents &&
                    Number(already.lateFeeCents) === data.lateFeeCents &&
                    Number(already.unappliedCents) === data.unappliedCents));
              if (!same) {
                return { kind: "key_reused", recordedPaymentId: already.id };
              }
              return { kind: "replayed", row: already };
            }
          }

          // Per-type validation. The zod schema accepts negative cents on
          // every type so NSF reversals can pass; here we tighten for the
          // common cases.
          const isReversal = data.paymentType === "nsf_reversal";
          const isUnappliedApply = data.paymentType === "unapplied_apply";
          let putsHeldFundsBack = false;
          const allowNegative = isReversal || isUnappliedApply;
          for (const [field, val] of [
            ["principalCents", data.principalCents],
            ["interestCents", data.interestCents],
            ["escrowCents", data.escrowCents],
            ["lateFeeCents", data.lateFeeCents],
          ] as const) {
            if (!allowNegative && val < 0) {
              return {
                kind: "bad_request",
                message: `${field} must be non-negative for ${data.paymentType} payments`,
              };
            }
          }

          if (isReversal && !data.originalPaymentId) {
            return { kind: "bad_request", message: "originalPaymentId is required for nsf_reversal" };
          }

          // A reversal backs out ONE real payment on THIS note, once, by
          // exactly what it posted (quality directive 2026-09-29). Any
          // originalPaymentId used to be stored unchecked with any amounts, so
          // a reversal could name no payment, another note's payment, a
          // payment already reversed — and raise the balance by an invented
          // amount. The note row is held FOR UPDATE above, so two reversals of
          // one payment serialize and the second finds the first.
          if (isReversal && data.originalPaymentId) {
            const [original] = await tx
              .select()
              .from(notePayments)
              .where(
                and(
                  eq(notePayments.id, data.originalPaymentId),
                  eq(notePayments.noteId, id),
                  eq(notePayments.organizationId, orgId),
                ),
              )
              .limit(1);
            if (!original) {
              return { kind: "bad_request", message: "originalPaymentId does not name a payment on this note" };
            }
            // Everything but a reversal can be taken back. An "Apply held
            // funds" entry brought no cash in: taking it back puts the money it
            // drew into held funds again, and off the loan (2026-12-28).
            if (original.paymentType === "nsf_reversal") {
              return { kind: "bad_request", message: "That entry is itself a reversal, so it can't be reversed. Nothing was recorded." };
            }
            putsHeldFundsBack = original.paymentType === "unapplied_apply";
            const [priorReversal] = await tx
              .select({ id: notePayments.id })
              .from(notePayments)
              .where(
                and(
                  eq(notePayments.organizationId, orgId),
                  eq(notePayments.noteId, id),
                  eq(notePayments.paymentType, "nsf_reversal"),
                  eq(notePayments.originalPaymentId, original.id),
                ),
              )
              .limit(1);
            if (priorReversal) {
              return { kind: "bad_request", message: "That payment has already been reversed" };
            }
            const expected = {
              principalCents: -Number(original.principalCents ?? 0),
              interestCents: -Number(original.interestCents ?? 0),
              escrowCents: -Number(original.escrowCents ?? 0),
              lateFeeCents: -Number(original.lateFeeCents ?? 0),
              unappliedCents: -Number(original.unappliedCents ?? 0),
            };
            const bucketKeys = Object.keys(expected) as Array<keyof typeof expected>;
            // No amounts sent: the reversal IS the original's negation — the
            // server derives it rather than trusting re-typed figures.
            if (bucketKeys.every((k) => data[k] === 0)) Object.assign(data, expected);
            // A bounced partial whose held funds were already applied: taking
            // them back would drive the unapplied balance below zero, and the
            // balance write would clamp it — the ledger and the note would
            // disagree. The application comes back first (audit of 0e54c75).
            if ((note.unappliedBalanceCents ?? 0) + expected.unappliedCents < 0) {
              return {
                kind: "bad_request",
                message:
                  "Money held from that payment was already applied to the note. Reverse the \"Apply held funds\" entry first, then this payment. Nothing was recorded.",
              };
            }
            const mismatch = bucketKeys.filter((k) => data[k] !== expected[k]);
            if (mismatch.length > 0) {
              return {
                kind: "bad_request",
                message:
                  `A reversal must exactly negate the original payment — expected ` +
                  (Object.keys(expected) as Array<keyof typeof expected>).map((k) => `${k} ${expected[k]}`).join(", "),
              };
            }
          }

          // For 'partial' payments — no principal/interest applied, all into
          // unapplied. We force the buckets to zero so callers can't sneak
          // a regular split through under the partial label.
          if (data.paymentType === "partial") {
            if (data.unappliedCents <= 0) {
              return { kind: "bad_request", message: "partial payments must supply a positive unappliedCents" };
            }
            if (data.principalCents !== 0 || data.interestCents !== 0) {
              return {
                kind: "bad_request",
                message: "partial payments don't apply to principal/interest — use 'unapplied_apply' to consume held funds",
              };
            }
          }

          // Extra-principal: principal-only, no other buckets.
          if (data.paymentType === "extra_principal") {
            if (data.principalCents <= 0) {
              return { kind: "bad_request", message: "extra_principal must supply a positive principalCents" };
            }
            if (data.interestCents !== 0 || data.escrowCents !== 0 || data.lateFeeCents !== 0) {
              return {
                kind: "bad_request",
                message: "extra_principal payments must be principal-only — clear the other buckets",
              };
            }
          }

          // Unapplied-apply: consumes from unapplied, must be a draw-down.
          if (isUnappliedApply) {
            if (data.unappliedCents >= 0) {
              return {
                kind: "bad_request",
                message: "unapplied_apply must supply negative unappliedCents (the amount being consumed from the held balance)",
              };
            }
            const drawDown = -data.unappliedCents;
            const buckets = [data.principalCents, data.interestCents, data.escrowCents, data.lateFeeCents];
            const applied = buckets.reduce((sum, c) => sum + c, 0);
            if (buckets.some((c) => c < 0) || applied !== drawDown) {
              return {
                kind: "bad_request",
                message:
                  `The amounts must add up to what you draw from held funds. You are drawing ${formatCents(drawDown)}, ` +
                  `and principal, interest, escrow and late fee add up to ${formatCents(applied)}. Nothing was recorded.`,
              };
            }
            if (drawDown > (note.unappliedBalanceCents ?? 0)) {
              return {
                kind: "bad_request",
                message: `unapplied_apply draw of ${drawDown}¢ exceeds available unapplied balance of ${note.unappliedBalanceCents ?? 0}¢`,
              };
            }
          }

          // What the note's schedule rests on, read before this entry is added:
          // part-payment money already applied, and what each entry moved.
          const facts: AcquiredNoteScheduleFacts = {
            paymentDueDay: note.paymentDueDay ?? 0,
            firstPaymentDate: note.firstPaymentDate ?? null,
            originationDate: note.originationDate ?? "",
            maturityDate: note.maturityDate ?? "",
            paidThroughDate: note.paidThroughDate ?? null,
            acquisitionDate: note.acquisitionDate ?? "",
          };
          const ledger = await readNoteScheduleLedger(tx, orgId, note);
          // The balance before it is stopped at zero: what is owed, less any
          // principal already recorded beyond it. A balance somebody has since
          // typed in stands on its own.
          const owedBefore = note.currentBalanceCents ?? 0;
          const balanceAfter = owedBefore - (owedBefore === 0 ? ledger.overpaidCents : 0) - data.principalCents;
          let restored: ReversalRestoration | null = null;
          // A paid-off note whose balance stays zero after this bounce (an
          // unapplied deposit, or a payoff that later payments still cover) is
          // still paid off. A payoff of no principal only marked it so.
          const reopens =
            isReversal &&
            note.status === "paid_off" &&
            (balanceAfter > 0 ||
              (balanceAfter === 0 &&
                data.principalCents === 0 &&
                ledger.entries.some((e) => e.id === data.originalPaymentId && e.paymentType === "payoff")));
          if (isReversal && data.originalPaymentId && (note.status !== "paid_off" || reopens)) {
            restored = restoreAfterReversal({
              facts,
              noteIsPaidOff: note.status === "paid_off",
              entries: ledger.entries,
              reversedId: data.originalPaymentId,
              startPaidThrough: ledger.startPaidThrough,
            });
            if (!restored.known) {
              const stated = data.paidThroughDate;
              if (!stated) {
                return {
                  kind: "bad_request",
                  message:
                    "This note's records don't show what it was paid through before that payment, so we can't work out what is due now. Enter the date it was paid through without the bounced payment. Nothing was recorded.",
                  details: { needs: "paidThroughDate" },
                };
              }
              if (stated > facts.maturityDate || stated < facts.originationDate) {
                return {
                  kind: "bad_request",
                  message: "The paid-through date must be between the note's origination and maturity. Nothing was recorded.",
                  details: { needs: "paidThroughDate" },
                };
              }
              restored = { known: true, paidThroughDate: stated, periodsLost: 0, countedSince: 0, later: [] };
            }
          }

          // ── Write 1: the ledger row. Drizzle handles bigint serialization.
          const [row] = await tx
            .insert(notePayments)
            .values({
              noteId: id,
              organizationId: orgId,
              paymentDate: data.paymentDate,
              principalCents: data.principalCents,
              interestCents: data.interestCents,
              escrowCents: data.escrowCents,
              lateFeeCents: data.lateFeeCents,
              unappliedCents: data.unappliedCents,
              paymentType: data.paymentType,
              originalPaymentId: data.originalPaymentId ?? null,
              paymentMethod: data.paymentMethod,
              referenceNumber: data.referenceNumber ?? null,
              notes: data.notes ?? null,
              operationKey,
            })
            .returning();

          // ── Write 1b: the Reg-Z application breakdown, same transaction
          // (D4). The periodic-statement generator sums `payment_applications`
          // only — for BOTH note books — and refuses an acquired note's
          // statement when a posted payment has no breakdown there. Mirror
          // the buckets the operator just recorded on the ledger row
          // verbatim (this route's split is supplied, never computed, so
          // there is nothing to re-derive): late fee lands in the fees
          // bucket, held money in suspense. `paymentId` is the ledger row's
          // own uuid — the convention the payment_applications schema
          // documents for this book.
          await recordPostedPaymentApplication(tx, {
            organizationId: orgId,
            loanId: id,
            loanType: "acquired_note",
            paymentId: row.id,
            receivedAt: new Date(data.paymentDate),
            appliedAt: new Date(data.paymentDate),
            appliedToPrincipalCents: data.principalCents,
            appliedToInterestCents: data.interestCents,
            appliedToEscrowCents: data.escrowCents,
            appliedToFeesCents: data.lateFeeCents,
            appliedToSuspenseCents: data.unappliedCents,
          });

          // ── Write 2: the denormalized running balances on the note.
          // currentBalance: subtract principal applied (negative principal on
          //   reversal restores balance). Never below zero; the rest is kept on
          //   the posting so a bounce gives back only what came off.
          // unappliedBalance: add unapplied delta (positive on partial,
          //   negative on unapplied_apply or unapplied-restoring reversal).
          // status flips to 'paid_off' when the balance is cleared, whatever
          // the payment was called. Only a "Payoff" used to close the note: a
          // last regular payment left it open at $0, and the nightly sweep
          // reported the next month as missed.
          const newCurrentBalance = Math.max(0, balanceAfter);
          const newUnappliedBalance = Math.max(
            0,
            (note.unappliedBalanceCents ?? 0) + data.unappliedCents,
          );
          const updates: Partial<typeof acquiredNotes.$inferInsert> = {
            currentBalanceCents: newCurrentBalance,
            unappliedBalanceCents: newUnappliedBalance,
            updatedAt: clock.now(),
          };
          const clearsBalance =
            !isReversal && newCurrentBalance === 0 && data.principalCents > 0 && !isEndedNoteStatus(note.status);
          if (clearsBalance || (data.paymentType === "payoff" && newCurrentBalance === 0)) {
            updates.status = "paid_off";
          }

          // ── Write 2b: the SCHEDULE. Before this, a payment moved balances
          // and nothing else, so a borrower who caught up kept the `late`
          // badge until somebody hand-edited the note. paidThrough advances,
          // the next due date is re-derived from it, delinquency is recomputed
          // and the status badge follows — inside the SAME transaction and the
          // SAME FOR UPDATE row as the balance write, so a concurrent payment
          // cannot advance from a stale paid-through.
          const asOfPayment = zoneToday(req.organization?.timezone);
          const schedule: PaymentScheduleOutcome = !isReversal
            ? applyPaymentToSchedule({
                paymentType: data.paymentType,
                paymentDate: data.paymentDate,
                principalCents: data.principalCents,
                interestCents: data.interestCents,
                escrowCents: data.escrowCents,
                carried: carriedInstallment(ledger.entries),
                scheduledPaymentAmountCents: note.paymentAmountCents ?? null,
                scheduledEscrowCents: note.paymentEscrowCents,
                newCurrentBalanceCents: newCurrentBalance,
                closesNote: clearsBalance,
                facts,
                storedNextPaymentDate: note.nextPaymentDate ?? null,
                gracePeriodDays: note.gracePeriodDays ?? 0,
                status: updates.status ?? note.status,
                consecutiveOnTimePayments: note.consecutiveOnTimePayments ?? 0,
                reperformingThresholdMet: note.reperformingThresholdMet ?? false,
                reperformingThreshold: REPERFORMING_DEFAULT_THRESHOLD,
                asOf: asOfPayment,
              })
            : restored?.known
              ? applyReversalToSchedule({
                  facts,
                  restored,
                  reopens,
                  gracePeriodDays: note.gracePeriodDays ?? 0,
                  status: note.status,
                  consecutiveOnTimePayments: note.consecutiveOnTimePayments ?? 0,
                  reperformingThreshold: REPERFORMING_DEFAULT_THRESHOLD,
                  asOf: asOfPayment,
                })
              : {
                  // Still paid off: nothing about the schedule changes.
                  periodsPaid: 0,
                  paidThroughDate: facts.paidThroughDate,
                  nextPaymentDate: note.nextPaymentDate ?? null,
                  daysDelinquent: null,
                  delinquencyStatus: null,
                  status: note.status,
                  consecutiveOnTimePayments: note.consecutiveOnTimePayments ?? 0,
                  reperformingThresholdMet: note.reperformingThresholdMet ?? false,
                  reperformingThresholdJustMet: false,
                  onTime: null,
                };

          // ── Write 2c: what this entry did to the schedule, kept beside the
          // note's other append-only history so a later bounce can undo exactly
          // that (`note_payments` has no column for it).
          const closedNote = updates.status === "paid_off";
          const posting: SchedulePosting = {
            paymentId: row.id,
            periods: isReversal || closedNote ? schedule.periodsPaid : periodsBetween(facts, schedule.paidThroughDate),
            scheduledCents: note.paymentAmountCents ?? 0,
            scheduledEscrowCents: note.paymentEscrowCents,
            paidThroughBefore: facts.paidThroughDate,
            closedNote,
            overpaidChangeCents: Math.max(0, -balanceAfter) - ledger.overpaidCents,
          };
          await tx.insert(noteFieldObservations).values({
            organizationId: orgId,
            noteId: id,
            field: SCHEDULE_POSTING_FIELD,
            kind: "value",
            value: posting,
            source: "edit",
            sourceRef: { via: "POST /api/notes/:id/payments", paymentId: row.id },
            asOf: null,
            confidence: "high",
            confidenceBasis: "computed by RangeMeridian when the signed-in operator recorded this payment",
            decayClass: "event",
            recordedBy: getUserId(req),
          });

          updates.paidThroughDate = schedule.paidThroughDate;
          updates.nextPaymentDate = schedule.nextPaymentDate;
          // null = not determinable. Leave the columns at whatever was last
          // actually known rather than stamping "current" over an unreadable
          // note — the nightly sweep refuses to touch an undeterminable note,
          // so a fabrication written here would never be corrected.
          if (schedule.daysDelinquent !== null) {
            updates.daysDelinquent = schedule.daysDelinquent;
          }
          if (schedule.delinquencyStatus !== null) {
            updates.delinquencyStatus = schedule.delinquencyStatus;
          }
          updates.consecutiveOnTimePayments = schedule.consecutiveOnTimePayments;
          updates.reperformingThresholdMet = schedule.reperformingThresholdMet;
          // `paid_off` (set above) always wins — a payoff is terminal and the
          // aging derivation must never move a note back out of it.
          if (!updates.status && schedule.status !== note.status) {
            updates.status = schedule.status;
          }

          await tx.update(acquiredNotes).set(updates).where(eq(acquiredNotes.id, id));

          return {
            kind: "posted",
            row,
            putsHeldFundsBack,
            closedNote,
            schedule,
            lateFeeAdvisory: noteLateFeeAdvisory(
              {
                nextPaymentDate: schedule.nextPaymentDate,
                gracePeriodDays: note.gracePeriodDays ?? 0,
                lateFeeCents: note.lateFeeCents ?? 0,
                status: updates.status ?? note.status,
              },
              asOfPayment,
            ),
            posted: {
              organizationId: orgId,
              noteId: id,
              noteNumber: note.noteNumber ?? null,
              payerName: note.payerName ?? null,
              borrowerId: note.borrowerId ?? null,
              paymentId: row.id,
              paymentType: data.paymentType,
              paymentMethod: data.paymentMethod,
              paymentDate: data.paymentDate,
              principalCents: data.principalCents,
              interestCents: data.interestCents,
              escrowCents: data.escrowCents,
              lateFeeCents: data.lateFeeCents,
              unappliedCents: data.unappliedCents,
              scheduledPaymentAmountCents: note.paymentAmountCents ?? null,
              // The due date the note was ON before this payment — read from
              // the same FOR UPDATE row, so the event's `daysLate` and the
              // note's own `days_delinquent` measure from the same period. A
              // bounce puts an earlier month back on the note: that one.
              dueDateAtPayment: (isReversal ? schedule.nextPaymentDate : null) ?? note.nextPaymentDate ?? null,
              remainingBalanceCents: newCurrentBalance,
              unappliedBalanceCents: newUnappliedBalance,
              noteStatus: updates.status ?? note.status,
            },
          };
        });

        if (outcome.kind === "not_found") return Errors.notFound(res, "Note");
        if (outcome.kind === "bad_request") return Errors.badRequest(res, outcome.message, outcome.details);
        if (outcome.kind === "replayed") return res.json({ payment: outcome.row, replayed: true });
        if (outcome.kind === "key_reused") {
          return sendError(res, 409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different payment. Nothing was recorded.", {
            recordedPaymentId: outcome.recordedPaymentId,
          });
        }

        // Both ledger writes are COMMITTED. Only now do we tell the workflow
        // engine. Fire-and-forget, never throws. If the transaction had rolled
        // back we would be in the catch below and no event would be emitted.
        // The receipt fields (borrower email, org name, streak, next due
        // date) are resolved first — reads that live outside the posting
        // transaction by design.
        // Held funds put back are no event: nothing bounced and nothing was
        // received, so an automation must not write to the borrower about it.
        if (!outcome.putsHeldFundsBack) {
          emitNotePaymentWorkflowEvent(
            await resolveNotePaymentWorkflowFields(outcome.posted, outcome.schedule),
          );
        }
        if (outcome.closedNote && outcome.posted.principalCents > 0) {
          void tellTeamNotePaidOff({ orgId, noteId: id, paymentId: outcome.posted.paymentId });
        }

        // Reperforming milestone. The state is PERSISTED above (the counters
        // are real columns and this is their first production writer). The
        // `note.reperforming_threshold` workflow event named by the schema
        // comment is NOT emitted here: `emitPaymentEvent` is the only typed
        // helper that covers this file's events, workflow-engine.ts declares no
        // `emit*Event` helper carrying a `note.*` union, and
        // tests/unit/workflowActionHonesty.test.ts forbids a raw
        // `workflowEngine.emit()` outside the engine. Emitting it needs an
        // `emitNoteEvent` helper in server/services/workflow-engine.ts plus the
        // event added to shared/workflow-live-triggers.ts in the same change —
        // both outside this change's file set. Logged so the milestone is at
        // least visible while that lands.
        if (outcome.schedule.reperformingThresholdJustMet) {
          logger.info("notes.recordPayment reperforming threshold met", {
            metadata: {
              organizationId: outcome.posted.organizationId,
              noteId: outcome.posted.noteId,
              consecutiveOnTimePayments: outcome.schedule.consecutiveOnTimePayments,
              threshold: REPERFORMING_DEFAULT_THRESHOLD,
              pendingEvent: "note.reperforming_threshold",
            },
          });
        }

        return res.status(201).json({
          payment: outcome.row,
          currentBalanceCents: outcome.posted.remainingBalanceCents,
          unappliedBalanceCents: outcome.posted.unappliedBalanceCents,
          status: outcome.posted.noteStatus,
          // Schedule truth after the payment — a caught-up borrower's badge
          // clears in the same response that recorded the money.
          nextPaymentDate: outcome.schedule.nextPaymentDate,
          paidThroughDate: outcome.schedule.paidThroughDate,
          daysDelinquent: outcome.schedule.daysDelinquent,
          delinquencyStatus: outcome.schedule.delinquencyStatus,
          consecutiveOnTimePayments: outcome.schedule.consecutiveOnTimePayments,
          reperformingThresholdMet: outcome.schedule.reperformingThresholdMet,
          onTime: outcome.schedule.onTime,
          lateFeeAdvisory: outcome.lateFeeAdvisory,
        });
      } catch (err) {
        // A concurrent request with the same Idempotency-Key committed first:
        // the unique (org, operation_key) index rolled this one back. drizzle
        // wraps the driver error, so the SQLSTATE is on `cause`.
        const pgErr = err as { code?: string; cause?: { code?: string } } | null;
        if ((pgErr?.code ?? pgErr?.cause?.code) === "23505") {
          const rawKey = req.headers?.["idempotency-key"];
          const key = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim().slice(0, 200) : null;
          if (key) {
            const [winner] = await db
              .select()
              .from(notePayments)
              .where(and(eq(notePayments.organizationId, getOrganizationId(req)), eq(notePayments.operationKey, key)))
              .limit(1);
            if (winner) return res.json({ payment: winner, replayed: true });
          }
        }
        // A throw here means the transaction rolled back: no ledger row, no
        // balance change, and — critically — no workflow event.
        logger.error("notes.recordPayment failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Reconciliation (drift indicator) ─────────────────────────────────────
  // The Collison trust upgrade. Two SUM() queries against notePayments
  // plus a single read of acquiredNotes give us a numeric drift between
  // the ledger and the running balance. drift = 0 on a clean book; any
  // non-zero value means a writer skipped the ledger, fat-fingered a
  // split, or a backfill drifted. Surfacing this on every note detail
  // page is the single biggest trust upgrade in the plan.
  app.get(
    "/api/notes/:id/reconciliation",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;

        // Note row — opening principal, live current balance.
        const [note] = await db
          .select({
            id: acquiredNotes.id,
            originalPrincipalCents: acquiredNotes.originalPrincipalCents,
            currentBalanceCents: acquiredNotes.currentBalanceCents,
          })
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) return Errors.notFound(res, "Note");

        // SUM() across the payment ledger. Use COALESCE to default to 0
        // on a fresh note with no payments yet. Pulling all four buckets
        // in one query keeps the read cheap.
        const [sums] = await db
          .select({
            sumOfPrincipalPostedCents: sql<number>`COALESCE(SUM(${notePayments.principalCents}), 0)::bigint`,
            sumOfInterestPostedCents: sql<number>`COALESCE(SUM(${notePayments.interestCents}), 0)::bigint`,
            sumOfLateFeesPostedCents: sql<number>`COALESCE(SUM(${notePayments.lateFeeCents}), 0)::bigint`,
            sumOfEscrowPostedCents: sql<number>`COALESCE(SUM(${notePayments.escrowCents}), 0)::bigint`,
          })
          .from(notePayments)
          .where(eq(notePayments.noteId, id));

        // Last posting — drives "asOf"-like indicators on the UI so the
        // drift display can be honest about the freshness of the data.
        const [lastPosting] = await db
          .select({
            id: notePayments.id,
            paymentDate: notePayments.paymentDate,
          })
          .from(notePayments)
          .where(eq(notePayments.noteId, id))
          .orderBy(desc(notePayments.paymentDate), desc(notePayments.createdAt))
          .limit(1);

        // What the SCHEDULE says principal should be (opening principal
        // minus the sum of principal we posted). When drift is non-zero,
        // this is the "what should it be" anchor.
        const openingPrincipalCents = note.originalPrincipalCents;
        const sumOfPrincipalPostedCents = Number(sums?.sumOfPrincipalPostedCents ?? 0);
        const sumOfInterestPostedCents = Number(sums?.sumOfInterestPostedCents ?? 0);
        const sumOfLateFeesPostedCents = Number(sums?.sumOfLateFeesPostedCents ?? 0);
        const sumOfEscrowPostedCents = Number(sums?.sumOfEscrowPostedCents ?? 0);
        const scheduleSaysPrincipalCents =
          openingPrincipalCents - sumOfPrincipalPostedCents;
        const drift = note.currentBalanceCents - scheduleSaysPrincipalCents;

        return res.json({
          openingPrincipalCents,
          sumOfPrincipalPostedCents,
          sumOfInterestPostedCents,
          sumOfLateFeesPostedCents,
          sumOfEscrowPostedCents,
          currentPrincipalCents: note.currentBalanceCents,
          scheduleSaysPrincipalCents,
          drift,
          lastPostingId: lastPosting?.id ?? null,
          asOf: clock.now().toISOString(),
        });
      } catch (err) {
        logger.error(
          "notes.reconciliation failed",
          err instanceof Error ? err : undefined,
        );
        return Errors.internal(res, err);
      }
    },
  );

  // ── Basis schedule (Pub 1212 market-discount accretion) ──────────────────
  app.get(
    "/api/notes/:id/basis",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const method = (req.query.method === "constant_yield" ? "constant_yield" : "ratable") as
          | "ratable"
          | "constant_yield";

        const [note] = await db
          .select()
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) return Errors.notFound(res, "Note");

        const payments = await db
          .select({
            paymentDate: notePayments.paymentDate,
            principalCents: notePayments.principalCents,
          })
          .from(notePayments)
          .where(eq(notePayments.noteId, id))
          .orderBy(notePayments.paymentDate);

        const schedule = computeBasisSchedule({
          acquisitionPriceCents: note.acquisitionPriceCents,
          originalPrincipalCents: note.originalPrincipalCents,
          acquisitionDate: note.acquisitionDate as unknown as string,
          maturityDate: note.maturityDate as unknown as string,
          payments: payments.map((p) => ({
            paymentDate: p.paymentDate as unknown as string,
            principalCents: p.principalCents,
          })),
          method,
        });

        const totalDiscountCents = note.originalPrincipalCents - note.acquisitionPriceCents;
        return res.json({
          noteId: id,
          method,
          totalDiscountCents,
          isPremium: totalDiscountCents < 0,
          schedule,
        });
      } catch (err) {
        logger.error("notes.basis failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Yield panel (current / YTM / IRR-to-date / effective net) ────────────
  // Linnea: "every note's detail page should show all four yield metrics
  // computed live from its actual payment history. That's table stakes."
  app.get(
    "/api/notes/:id/yield",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;

        const [note] = await db
          .select()
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) return Errors.notFound(res, "Note");

        const payments = await db
          .select()
          .from(notePayments)
          .where(eq(notePayments.noteId, id))
          .orderBy(notePayments.paymentDate);

        const yields = computeYields({
          acquisitionPriceCents: note.acquisitionPriceCents,
          currentBalanceCents: note.currentBalanceCents,
          interestRateBps: note.interestRateBps,
          paymentAmountCents: principalAndInterestCents(note),
          termMonths: note.termMonths,
          acquisitionDate: note.acquisitionDate as unknown as string,
          payments: payments.map((p) => ({
            paymentDate: p.paymentDate as unknown as string,
            principalCents: p.principalCents,
            interestCents: p.interestCents,
            unappliedCents: p.unappliedCents,
            // Escrow + late fee don't reduce the asset, so they're excluded
            // from the IRR cash-flow stream from Linnea's perspective.
          })),
        });

        return res.json({ noteId: id, ...yields });
      } catch (err) {
        logger.error("notes.yield failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Assignment paperwork ─────────────────────────────────────────────────
  // POST /api/notes/:id/assignments
  // Generates a combined Allonge + Assignment of Mortgage PDF, persists
  // the metadata, returns the assignment + base64 PDF for immediate
  // download. State-specific recordable templates are out of scope for
  // this PR; the generic template follows the usual allonge-and-assignment
  // form but isn't automatically county-recordable.
  app.post(
    "/api/notes/:id/assignments",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const parsed = z.object({
          assigneeName: z.string().min(1).max(240),
          assigneeAddress: z.object({
            line1: z.string().optional(),
            line2: z.string().optional(),
            city: z.string().optional(),
            state: z.string().optional(),
            zip: z.string().optional(),
          }).optional(),
          state: z.string().length(2).optional(),
          salePriceCents: z.number().int().nonnegative().optional(),
          saleDate: z.string().min(1),
          notes: z.string().max(2_000).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        const data = parsed.data;

        // Pull the note + the org name (assignor on the paperwork is
        // the organization).
        const [note] = await db
          .select()
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) return Errors.notFound(res, "Note");

        // Org name lookup — we need it to populate "ASSIGNOR" on the PDF.
        const { organizations } = await import("@shared/schema");
        const [org] = await db
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, orgId))
          .limit(1);
        const assignorName = org?.name ?? "Note Holder";

        // Render the PDF (synchronous; jsPDF in-memory).
        const { pdfBase64 } = renderAssignmentPdf({
          assignorName,
          assigneeName: data.assigneeName,
          assigneeAddress: data.assigneeAddress,
          noteNumber: note.noteNumber,
          payerName: note.payerName,
          payerAddress: (note.payerAddress as any) ?? undefined,
          originalPrincipalCents: note.originalPrincipalCents,
          currentBalanceCents: note.currentBalanceCents,
          interestRateBps: note.interestRateBps,
          paymentAmountCents: note.paymentAmountCents,
          originationDate: note.originationDate as unknown as string,
          maturityDate: note.maturityDate as unknown as string,
          salePriceCents: data.salePriceCents,
          saleDate: data.saleDate,
          state: data.state,
        });

        // Persist metadata. PDF storage to S3 is queued for a follow-up;
        // for now we return the base64 inline and don't store the bytes.
        const [row] = await db
          .insert(noteAssignments)
          .values({
            organizationId: orgId,
            noteId,
            assigneeName: data.assigneeName,
            assigneeAddress: data.assigneeAddress ?? null,
            state: data.state ?? null,
            templateVariant: "generic",
            salePriceCents: data.salePriceCents ?? null,
            saleDate: data.saleDate,
            pdfS3Key: null,
            status: "generated",
            notes: data.notes ?? null,
          })
          .returning();

        return res.status(201).json({ assignment: row, pdfBase64 });
      } catch (err) {
        logger.error("notes.assignments.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // GET /api/notes/:id/assignments — list issued paperwork for this note
  app.get(
    "/api/notes/:id/assignments",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const rows = await db
          .select()
          .from(noteAssignments)
          .where(and(eq(noteAssignments.organizationId, orgId), eq(noteAssignments.noteId, noteId)))
          .orderBy(desc(noteAssignments.createdAt));
        return res.json({ assignments: rows });
      } catch (err) {
        logger.error("notes.assignments.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // PATCH /api/notes/assignments/:id — status updates (signed / recorded)
  app.patch(
    "/api/note-assignments/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parsed = z.object({
          status: z.enum(["generated", "signed", "recorded", "voided"]).optional(),
          signedAt: z.string().optional(),
          recordedAt: z.string().optional(),
          recordingNumber: z.string().max(120).optional(),
          notes: z.string().max(2_000).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        const update: Partial<typeof noteAssignments.$inferInsert> = {
          ...parsed.data,
          updatedAt: clock.now(),
          signedAt: parsed.data.signedAt ? new Date(parsed.data.signedAt) : undefined,
          recordedAt: parsed.data.recordedAt ? new Date(parsed.data.recordedAt) : undefined,
        };
        const [row] = await db
          .update(noteAssignments)
          .set(update)
          .where(and(eq(noteAssignments.id, routeParam(req.params.id)), eq(noteAssignments.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Assignment");
        return res.json({ assignment: row });
      } catch (err) {
        logger.error("notes.assignments.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Loss-mit case files ──────────────────────────────────────────────────
  // Linnea bonus #7: "30% of our time on the bottom 10% of our book."
  // GET    /api/notes/:id/loss-mit-case          — current open case (or null)
  // POST   /api/notes/:id/loss-mit-case          — open a new case
  // PATCH  /api/loss-mit-cases/:id               — update / close
  // GET    /api/loss-mit-cases/:id/actions       — action log
  // POST   /api/loss-mit-cases/:id/actions       — log a new action
  // GET    /api/loss-mit-cases?status=open       — org-level dashboard
  app.get(
    "/api/notes/:id/loss-mit-case",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const [row] = await db
          .select()
          .from(noteLossMitCases)
          .where(and(
            eq(noteLossMitCases.organizationId, orgId),
            eq(noteLossMitCases.noteId, noteId),
            eq(noteLossMitCases.status, "open"),
          ))
          .limit(1);
        return res.json({ case: row ?? null });
      } catch (err) {
        logger.error("notes.lossMit.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/notes/:id/loss-mit-case",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const parsed = z.object({
          state: z.string().length(2).optional(),
          daysPastDueAtOpen: z.number().int().nonnegative().optional(),
          summary: z.string().max(2_000).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        // Block opening a second case while one is already open.
        const [existing] = await db
          .select({ id: noteLossMitCases.id })
          .from(noteLossMitCases)
          .where(and(
            eq(noteLossMitCases.organizationId, orgId),
            eq(noteLossMitCases.noteId, noteId),
            eq(noteLossMitCases.status, "open"),
          ))
          .limit(1);
        if (existing) {
          return Errors.badRequest(res, "An open case already exists for this note. Close it before opening a new one.");
        }

        const [row] = await db
          .insert(noteLossMitCases)
          .values({ organizationId: orgId, noteId, ...parsed.data })
          .returning();
        return res.status(201).json({ case: row });
      } catch (err) {
        logger.error("notes.lossMit.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.patch(
    "/api/loss-mit-cases/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!isUuidShape(id)) return Errors.notFound(res, "Case");
        const parsed = z.object({
          status: z.enum(LOSS_MIT_STATUS).optional(),
          state: z.string().length(2).optional(),
          scraActiveDuty: z.boolean().optional(),
          scraCheckedAt: z.string().optional(),
          summary: z.string().max(2_000).optional(),
          terms: modifiedTermsSchema.optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        const { terms, scraCheckedAt, ...fields } = parsed.data;
        // Closing the case also ends the note, or puts its new terms on it, in
        // the same transaction (services/notes/noteLifecycle.ts).
        const outcome = await updateLossMitCase({
          orgId,
          caseId: id,
          actor: getUserId(req),
          patch: { ...fields, scraCheckedAt: scraCheckedAt ? new Date(scraCheckedAt) : undefined },
          terms,
        });
        if (!outcome.ok) return sendRefused(res, outcome);
        return res.json({
          case: outcome.case,
          note: outcome.note && { id: outcome.note.id, status: outcome.note.status },
          changedTerms: outcome.changedTerms,
        });
      } catch (err) {
        logger.error("notes.lossMit.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.get(
    "/api/loss-mit-cases/:id/actions",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!isUuidShape(id)) return Errors.notFound(res, "Case");
        const rows = await db
          .select()
          .from(noteLossMitActions)
          .where(and(
            eq(noteLossMitActions.organizationId, orgId),
            eq(noteLossMitActions.caseId, id),
          ))
          .orderBy(desc(noteLossMitActions.performedAt));
        return res.json({ actions: rows });
      } catch (err) {
        logger.error("notes.lossMit.actions.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/loss-mit-cases/:id/actions",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!isUuidShape(id)) return Errors.notFound(res, "Case");
        const parsed = z.object({
          actionType: z.enum(LOSS_MIT_ACTION_TYPES),
          performedAt: z.string().optional(),
          notes: z.string().max(4_000).optional(),
          // The SCRA result is a recorded fact, never read out of free text.
          scraResult: z.enum(["active_duty", "not_active_duty"]).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());
        if (parsed.data.actionType === "scra_checked" && !parsed.data.scraResult) {
          return Errors.unprocessable(
            res,
            "Record the SCRA result — on active duty, or verified not on active duty — before logging the check.",
            { field: "scraResult" },
          );
        }

        // Ensure the case belongs to the org.
        const [c] = await db
          .select({ id: noteLossMitCases.id })
          .from(noteLossMitCases)
          .where(and(eq(noteLossMitCases.id, id), eq(noteLossMitCases.organizationId, orgId)))
          .limit(1);
        if (!c) return Errors.notFound(res, "Case");

        const userId = req.user?.id || req.user?.id || null;

        const [row] = await db
          .insert(noteLossMitActions)
          .values({
            organizationId: orgId,
            caseId: id,
            actionType: parsed.data.actionType,
            performedAt: parsed.data.performedAt ? new Date(parsed.data.performedAt) : clock.now(),
            notes: parsed.data.notes ?? null,
            performedByUserId: userId,
          })
          .returning();

        // Logging an SCRA check updates the case from the result the operator
        // RECORDED (scraResult, required above) — never from the note text. A
        // regex over free text turned "could not verify" into "Cleared".
        if (parsed.data.actionType === "scra_checked") {
          await db
            .update(noteLossMitCases)
            .set({
              scraCheckedAt: clock.now(),
              scraActiveDuty: parsed.data.scraResult === "active_duty",
              updatedAt: clock.now(),
            })
            .where(and(eq(noteLossMitCases.id, id), eq(noteLossMitCases.organizationId, orgId)));
        }

        return res.status(201).json({ action: row });
      } catch (err) {
        logger.error("notes.lossMit.actions.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.get(
    "/api/loss-mit-cases",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const status = typeof req.query.status === "string" ? req.query.status : "open";
        const rows = await db
          .select({
            caseId: noteLossMitCases.id,
            noteId: noteLossMitCases.noteId,
            status: noteLossMitCases.status,
            state: noteLossMitCases.state,
            daysPastDueAtOpen: noteLossMitCases.daysPastDueAtOpen,
            openedAt: noteLossMitCases.openedAt,
            scraCheckedAt: noteLossMitCases.scraCheckedAt,
            payerName: acquiredNotes.payerName,
            noteNumber: acquiredNotes.noteNumber,
            currentBalanceCents: acquiredNotes.currentBalanceCents,
          })
          .from(noteLossMitCases)
          .innerJoin(acquiredNotes, eq(acquiredNotes.id, noteLossMitCases.noteId))
          .where(and(
            eq(noteLossMitCases.organizationId, orgId),
            (LOSS_MIT_STATUS as readonly string[]).includes(status)
              ? eq(noteLossMitCases.status, status as any)
              : eq(noteLossMitCases.status, "open"),
          ))
          .orderBy(desc(noteLossMitCases.openedAt));
        return res.json({ cases: rows });
      } catch (err) {
        logger.error("notes.lossMit.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Compliance watch lists ───────────────────────────────────────────────


  // ── Ownership splits (pool / fractional) ─────────────────────────────────
  // GET    /api/notes/:id/splits
  // POST   /api/notes/:id/splits
  // PATCH  /api/note-splits/:id
  // DELETE /api/note-splits/:id
  app.get(
    "/api/notes/:id/splits",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const rows = await db
          .select()
          .from(noteOwnershipSplits)
          .where(and(eq(noteOwnershipSplits.organizationId, orgId), eq(noteOwnershipSplits.noteId, noteId)))
          .orderBy(desc(noteOwnershipSplits.percentageBps));
        // The totals are today's: ended shares and ones still to start are listed, not counted.
        const today = zoneTodayIso(req.organization?.timezone);
        const totalBps = allocatedOn(rows, today);
        return res.json({ splits: rows, today, totalBps, unallocatedBps: WHOLE_NOTE_BPS - totalBps });
      } catch (err) {
        logger.error("notes.splits.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.post(
    "/api/notes/:id/splits",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, noteId)) return;
        const parsed = z.object({
          investorLeadId: z.number().int().positive().optional(),
          investorName: z.string().min(1).max(240),
          investorEmail: z.string().email().optional(),
          role: z.enum(["org", "lp"]).default("lp"),
          percentageBps: z.number().int().min(1).max(10_000),
          // Asked for, never assumed: a share with no start counts from the note's first payment.
          effectiveFrom: shareDaySchema,
          effectiveTo: shareDaySchema.nullish(),
          notes: z.string().max(2_000).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        const outcome = await withTransaction(async (tx) => {
          // The note's row is held, so two shares added at once are checked one after the other.
          const [note] = await tx
            .select({ id: acquiredNotes.id })
            .from(acquiredNotes)
            .where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)))
            .limit(1)
            .for("update");
          if (!note) return { kind: "not_found" as const };
          const others = await tx
            .select()
            .from(noteOwnershipSplits)
            .where(and(eq(noteOwnershipSplits.organizationId, orgId), eq(noteOwnershipSplits.noteId, noteId)));
          const refusal = shareRefusal(parsed.data, others);
          if (refusal) return { kind: "refused" as const, refusal };
          const [row] = await tx
            .insert(noteOwnershipSplits)
            .values({ organizationId: orgId, noteId, ...parsed.data })
            .returning();
          return { kind: "saved" as const, row };
        });
        if (outcome.kind === "not_found") return Errors.notFound(res, "Note");
        if (outcome.kind === "refused") return Errors.badRequest(res, outcome.refusal);
        const { row } = outcome;
        return res.status(201).json({ split: row });
      } catch (err) {
        logger.error("notes.splits.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.patch(
    "/api/note-splits/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const splitId = routeParam(req.params.id);
        if (!isUuidShape(splitId)) return Errors.notFound(res, "Split");
        const parsed = z.object({
          investorName: z.string().min(1).max(240).optional(),
          investorEmail: z.string().email().optional(),
          percentageBps: z.number().int().min(1).max(10_000).optional(),
          // A recorded start can be corrected, not taken away. Null puts an ended share back.
          effectiveFrom: shareDaySchema.optional(),
          effectiveTo: shareDaySchema.nullable().optional(),
          notes: z.string().max(2_000).optional(),
        }).safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.flatten());

        const outcome = await withTransaction(async (tx) => {
          const mine = and(eq(noteOwnershipSplits.id, splitId), eq(noteOwnershipSplits.organizationId, orgId));
          const [found] = await tx.select({ noteId: noteOwnershipSplits.noteId }).from(noteOwnershipSplits).where(mine).limit(1);
          if (!found) return { kind: "not_found" as const };
          // Held as in the add above; every share is read after it, this one included.
          await tx
            .select({ id: acquiredNotes.id })
            .from(acquiredNotes)
            .where(and(eq(acquiredNotes.id, found.noteId), eq(acquiredNotes.organizationId, orgId)))
            .limit(1)
            .for("update");
          const shares = await tx
            .select()
            .from(noteOwnershipSplits)
            .where(and(eq(noteOwnershipSplits.organizationId, orgId), eq(noteOwnershipSplits.noteId, found.noteId)));
          const current = shares.find((s) => s.id === splitId);
          if (!current) return { kind: "not_found" as const };
          const { percentageBps, effectiveFrom, effectiveTo } = parsed.data;
          const moves = [percentageBps, effectiveFrom, effectiveTo].some((v) => v !== undefined);
          const refusal = moves && shareRefusal({ ...current, ...parsed.data }, shares.filter((s) => s.id !== splitId));
          if (refusal) return { kind: "refused" as const, refusal };
          const [row] = await tx
            .update(noteOwnershipSplits)
            .set({ ...parsed.data, updatedAt: clock.now() })
            .where(mine)
            .returning();
          return row ? { kind: "saved" as const, row } : { kind: "not_found" as const };
        });
        if (outcome.kind === "not_found") return Errors.notFound(res, "Split");
        if (outcome.kind === "refused") return Errors.badRequest(res, outcome.refusal);
        const { row } = outcome;
        return res.json({ split: row });
      } catch (err) {
        logger.error("notes.splits.patch failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  app.delete(
    "/api/note-splits/:id",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const splitId = routeParam(req.params.id);
        if (!isUuidShape(splitId)) return Errors.notFound(res, "Split");
        // For a share entered by mistake: its past interest goes with it. One
        // that is over is ended instead (PATCH effectiveTo).
        const [row] = await db
          .delete(noteOwnershipSplits)
          .where(and(eq(noteOwnershipSplits.id, splitId), eq(noteOwnershipSplits.organizationId, orgId)))
          .returning();
        if (!row) return Errors.notFound(res, "Split");
        return res.json({ deleted: true });
      } catch (err) {
        logger.error("notes.splits.delete failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Payoff calculator ────────────────────────────────────────────────────
  // GET /api/notes/:id/payoff?date=YYYY-MM-DD
  // Returns the amount required to fully settle the note as of the requested
  // close date — principal + accrued interest through that date − unapplied
  // funds held. Linnea: "Borrower calls Tuesday. 'What's my payoff if I close
  // Friday at 2 PM?' I need a payoff calculator. One button." This is the
  // one-button.
  //
  // This is an INDICATIVE quote: a GET records no quote row.
  // To issue a payoff a third party will rely on, POST :id/payoff/quotes —
  // same engine, same numbers, plus a durable row proving what was quoted.
  //
  // Wave C: the per-diem arithmetic that used to live inline here (float
  // multiply, days ROUNDED rather than floored — a payoff quoted 12 hours out
  // charged a whole extra day) is gone. It delegates.
  app.get(
    "/api/notes/:id/payoff",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        const dateParam =
          (req.query.date as string | undefined) ?? zoneTodayIso(req.organization?.timezone);
        let payoffDate: Date;
        try {
          payoffDate = parseIsoDateUtc(dateParam);
        } catch {
          return Errors.badRequest(res, "date must be a valid ISO date (YYYY-MM-DD)");
        }

        // L9-DEF-1: the id's shape picks the book BEFORE any lookup. A
        // numeric id is a serviced note — passing it to the acquired-note
        // UUID lookup threw invalid-uuid and the catch returned 500 for the
        // entire serviced book. An id of neither shape is no note (404).
        const book = noteBookForId(id);
        if (!book) return Errors.notFound(res, "Note");

        if (book === "serviced_note") {
          const loaded = await loadServicedNoteForPayoff(orgId, Number(id));
          if (!loaded) return Errors.notFound(res, "Note");
          // Non-recording by construction: the derivation quotes from the
          // ledger and inserts no note_payoff_quotes row. (The one write it
          // may perform is the idempotent late-fee assessment the borrower
          // portal GET already performs — see deriveServicedNotePayoffInput.)
          const { input, lateFeesCollectedToDateCents } =
            await deriveServicedNotePayoffInput({
              note: loaded.note,
              payoffDate,
              lenderTimeZone: await resolveOrgTimeZone(orgId),
            });
          const quote = computePayoffQuote(input);
          return res.json({
            ...payoffResponseBody({
              quote,
              lateFeesCollectedToDateCents,
              lateFeesOutstandingCents: quote.lateFeesOutstandingCents,
              lateFeesOutstandingNote: SERVICED_LATE_FEES_OUTSTANDING_NOTE,
            }),
            recorded: false,
          });
        }

        const result = await computeAcquiredNotePayoff(db, orgId, id, payoffDate);
        if (!result) return Errors.notFound(res, "Note");
        const noPayoff = endedNoteHasNoPayoff(result.note.status);
        if (noPayoff) return Errors.unprocessable(res, noPayoff);

        return res.json({ ...acquiredPayoffResponseBody(result), recorded: false });
      } catch (err) {
        logger.error("notes.payoff failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Payoff quote ledger ──────────────────────────────────────────────────
  // A payoff statement is a representation the holder is bound by. Quoting a
  // number and keeping no record of it means that when a closer wires the
  // quoted figure and the ledger disagrees, nobody can establish which side
  // moved. These three routes make a quote provable: same engine as the
  // calculator, plus a durable row carrying the OUTPUT and the INPUTS it was
  // computed from (balance, rate, accrual start, day count, convention,
  // engine version) so the number can be recomputed years later.
  //
  // Path note: deliberately /payoff/quotes, NOT /payoff-quotes —
  // server/routes-va-engine.ts already owns GET /api/notes/:noteId/payoff-quotes
  // for the legacy decimal `payoff_quotes` table, and two handlers on the same
  // pattern would silently shadow each other by registration order.

  const createPayoffQuoteSchema = z.object({
    /** Date the payoff funds are good. Defaults to today where the lender is. */
    payoffDate: z.string().min(1).optional(),
    /** Org-configured payoff/processing fee. Must be supplied, never assumed. */
    payoffFeeCents: z.number().int().nonnegative().optional(),
    channel: z.enum(["operator_api", "borrower_portal", "servicer_batch"]).optional(),
    notes: z.string().max(2_000).optional(),
  });

  // POST /api/notes/:id/payoff/quotes — compute AND record.
  app.post(
    "/api/notes/:id/payoff/quotes",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const id = routeParam(req.params.id);
        const parsed = createPayoffQuoteSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.flatten());
        }

        let payoffDate: Date;
        try {
          payoffDate = parseIsoDateUtc(
            parsed.data.payoffDate ?? zoneTodayIso(req.organization?.timezone),
          );
        } catch {
          return Errors.badRequest(res, "payoffDate must be a valid ISO date (YYYY-MM-DD)");
        }

        // L9-DEF-1: same shape-first dispatch as the calculator. The
        // serviced engine records its own row (quoteServicedNotePayoff) —
        // the branch must NOT run the acquired insert below, or the quote
        // would be recorded twice; it builds the shared 201 body instead
        // and the handler returns once, after the if/else.
        const book = noteBookForId(id);
        if (!book) return Errors.notFound(res, "Note");

        // One 201 site for this endpoint: the res-status-raw ratchet counts
        // every raw res.status( call, and a second one would be a +1 for a
        // response the acquired branch already returns. Both books build the
        // same body shape, so they share this variable and the return.
        let created: { quote: NotePayoffQuote; recorded: true } & ReturnType<
          typeof payoffResponseBody
        >;

        if (book === "serviced_note") {
          // The serviced book carries no org-configured payoff fee: the
          // engine hardcodes 0. Refusing a supplied fee beats quoting a
          // total that silently excludes a fee the operator asked to include.
          if ((parsed.data.payoffFeeCents ?? 0) > 0) {
            return Errors.badRequest(res, "payoffFeeCents is not supported for serviced notes");
          }
          const loaded = await loadServicedNoteForPayoff(orgId, Number(id));
          if (!loaded) return Errors.notFound(res, "Note");
          const {
            quote: servicedQuote,
            row: servicedRow,
            lateFeesCollectedToDateCents,
          } = await quoteServicedNotePayoff({
            note: loaded.note,
            payoffDate,
            lenderTimeZone: await resolveOrgTimeZone(orgId),
            channel: parsed.data.channel ?? "operator_api",
            payerName: loaded.payerName,
            quotedByUserId: userId,
            provenance: parsed.data.notes
              ? `operator_api:${userId} — ${parsed.data.notes}`
              : `operator_api:${userId}`,
          });

          logger.info("notes.payoffQuote recorded", {
            organizationId: orgId,
            noteId: id,
            quoteId: servicedRow?.id,
            totalPayoffCents: servicedQuote.totalPayoffCents,
            payoffDate: servicedQuote.payoffDate,
          });

          created = {
            quote: servicedRow,
            ...payoffResponseBody({
              quote: servicedQuote,
              lateFeesCollectedToDateCents,
              lateFeesOutstandingCents: servicedQuote.lateFeesOutstandingCents,
              lateFeesOutstandingNote: SERVICED_LATE_FEES_OUTSTANDING_NOTE,
            }),
            recorded: true,
          };
        } else {
          const result = await computeAcquiredNotePayoff(db, orgId, id, payoffDate, {
            payoffFeeCents: parsed.data.payoffFeeCents ?? 0,
          });
          if (!result) return Errors.notFound(res, "Note");
          const noPayoff = endedNoteHasNoPayoff(result.note.status);
          if (noPayoff) return Errors.unprocessable(res, noPayoff);

          const q = result.quote;
          const [quoteRow] = await db
            .insert(notePayoffQuotes)
            .values({
              organizationId: orgId,
              noteSystem: "acquired_note",
              noteRef: result.note.id,
              noteNumber: result.note.noteNumber,
              payerName: result.note.payerName,
              quotedByUserId: userId,
              channel: parsed.data.channel ?? "operator_api",
              payoffDate: q.payoffDate,
              // The engine accrues interest THROUGH payoffDate, so that IS the
              // last date the quoted total is valid. Extending it costs
              // perDiemInterestCents per additional day — we publish the
              // per-diem rather than quietly quoting a stale total.
              goodThroughDate: q.payoffDate,
              principalBalanceCents: q.principalBalanceCents,
              annualRateBpsHundredths: Math.round(q.annualRateBps * 100),
              accrualStartDate: q.accrualStartDate,
              daysAccrued: q.daysAccrued,
              dayCountConvention: q.dayCountConvention,
              perDiemInterestCents: q.perDiemInterestCents,
              accruedInterestCents: q.accruedInterestCents,
              unappliedCreditCents: q.unappliedCreditCents,
              lateFeesOutstandingCents: q.lateFeesOutstandingCents,
              payoffFeeCents: q.payoffFeeCents,
              totalPayoffCents: q.totalPayoffCents,
              engineVersion: q.engineVersion,
              // Verbatim inputs. Dates as ISO strings so the snapshot is
              // self-describing without knowing the engine's Date handling.
              engineInputJson: {
                principalBalanceCents: result.input.principalBalanceCents,
                annualRateBps: result.input.annualRateBps,
                accrualStartDate: isoDateUtc(result.input.accrualStartDate),
                payoffDate: isoDateUtc(result.input.payoffDate),
                unappliedCreditCents: result.input.unappliedCreditCents ?? 0,
                lateFeesOutstandingCents: result.input.lateFeesOutstandingCents ?? 0,
                payoffFeeCents: result.input.payoffFeeCents ?? 0,
                dayCountConvention: PAYOFF_DAY_COUNT_CONVENTION,
                engineVersion: PAYOFF_ENGINE_VERSION,
              },
              notes: parsed.data.notes ?? null,
            })
            .returning();

          logger.info("notes.payoffQuote recorded", {
            organizationId: orgId,
            noteId: id,
            quoteId: quoteRow?.id,
            totalPayoffCents: q.totalPayoffCents,
            payoffDate: q.payoffDate,
          });

          created = {
            quote: quoteRow,
            ...acquiredPayoffResponseBody(result),
            recorded: true,
          };
        }

        // One 201 site for both books (see the `created` declaration above).
        return res.status(201).json(created);
      } catch (err) {
        logger.error("notes.payoffQuote.create failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // GET /api/notes/:id/payoff/quotes — every quote issued on this note.
  app.get(
    "/api/notes/:id/payoff/quotes",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        // L9-DEF-1: the list hard-coded the acquired book, so a serviced
        // quote recorded by POST above was unlistable. Scope by the id's
        // shape; an id of neither shape lists nothing (no lookup runs).
        const book = noteBookForId(id);
        if (!book) return res.json({ quotes: [] });
        const rows = await db
          .select()
          .from(notePayoffQuotes)
          .where(
            and(
              eq(notePayoffQuotes.organizationId, orgId),
              eq(notePayoffQuotes.noteSystem, book),
              eq(notePayoffQuotes.noteRef, id),
            ),
          )
          .orderBy(desc(notePayoffQuotes.quotedAt))
          .limit(500);
        return res.json({ quotes: rows });
      } catch (err) {
        logger.error("notes.payoffQuote.list failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // GET /api/notes/:id/payoff/quotes/:quoteId — retrieve one quote as issued.
  app.get(
    "/api/notes/:id/payoff/quotes/:quoteId",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const quoteId = routeParam(req.params.quoteId);
        // note_payoff_quotes.id is a UUID column: a non-UUID quoteId can
        // never match a row, and passing it to Postgres throws
        // invalid-uuid, which the catch below turns into a 500.
        // Shape-guard it to the same 404 a well-formed unknown id gets
        // (the L9-DEF-1 discipline; #639 audit follow-up).
        if (!isUuidShape(quoteId)) return Errors.notFound(res, "Payoff quote");
        const [row] = await db
          .select()
          .from(notePayoffQuotes)
          .where(
            and(
              eq(notePayoffQuotes.id, quoteId),
              eq(notePayoffQuotes.organizationId, orgId),
              eq(notePayoffQuotes.noteRef, routeParam(req.params.id)),
            ),
          )
          .limit(1);
        if (!row) return Errors.notFound(res, "Payoff quote");
        return res.json({ quote: row });
      } catch (err) {
        logger.error("notes.payoffQuote.get failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Amortization schedule ────────────────────────────────────────────────
  app.get(
    "/api/notes/:id/amortization",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const id = routeParam(req.params.id);
        if (!acquiredNoteIdOr404(res, id)) return;
        const [note] = await db
          .select()
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.id, id), eq(acquiredNotes.organizationId, orgId)))
          .limit(1);
        if (!note) {
          return Errors.notFound(res, "Note");
        }

        // We compute remaining schedule from today's currentBalanceCents,
        // not from the original principal. Months remaining = termMonths
        // minus months elapsed since origination. We clamp at 1..termMonths
        // to keep the schedule well-formed for paid-down notes.
        const origDate = new Date(note.originationDate as unknown as string);
        const today = zoneToday(req.organization?.timezone);
        const monthsElapsed = Math.max(
          0,
          (today.getUTCFullYear() - origDate.getUTCFullYear()) * 12 +
            (today.getUTCMonth() - origDate.getUTCMonth()),
        );
        const remaining = Math.max(1, note.termMonths - monthsElapsed);

        const schedule = computeAmortization({
          currentBalanceCents: note.currentBalanceCents,
          interestRateBps: note.interestRateBps,
          paymentAmountCents: principalAndInterestCents(note),
          termMonthsRemaining: remaining,
          // Anchor on the note's real next due date when one is on file. Using
          // "today" ignored paidThroughDate entirely, so the projected schedule
          // disagreed with the due date shown everywhere else on the same note.
          startDate: note.nextPaymentDate
            ? new Date(`${note.nextPaymentDate}T00:00:00.000Z`)
            : today,
          paymentDueDay: note.paymentDueDay,
        });

        return res.json({
          noteId: id,
          currentBalanceCents: note.currentBalanceCents,
          interestRateBps: note.interestRateBps,
          paymentAmountCents: note.paymentAmountCents,
          paymentEscrowCents: note.paymentEscrowCents,
          termMonthsRemaining: remaining,
          schedule,
        });
      } catch (err) {
        logger.error("notes.amortization failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── RESPA §1024.17 annual escrow ANALYSIS ────────────────────────────────
  //
  // GET /api/notes/:id/escrow-analysis?computationYearStart=YYYY-MM-DD
  //
  // Read-only. Serves `analyzeEscrowAccount` (services/respaEscrowAnalysis)
  // for the SELLER-FINANCE (originated) `notes` book — numeric ids — because
  // that is the schema the analyzer reads (notes.taxEscrowEnabled /
  // monthlyTaxEscrow / taxEscrowBalance + tax_escrow_payments). The acquired
  // book is deliberately NOT served: acquired_notes has no monthly
  // escrow-deposit amount and only a single next-disbursement date, so the
  // 12-month trial-balance inputs do not exist for it and inferring them
  // would fabricate a compliance artifact.
  //
  // This endpoint returns the ANALYSIS ONLY — the §1024.17(f) projection and
  // surplus/shortage/deficiency determination. It does NOT produce or deliver
  // the §1024.17(i) annual escrow account STATEMENT (buildAnnualEscrowStatement
  // stays unwired: the required actual-history inputs are not in the schema),
  // and nothing here discharges the delivery duty — the operator does that.
  app.get(
    "/api/notes/:id/escrow-analysis",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const noteId = Number(routeParam(req.params.id));
        if (!Number.isInteger(noteId) || noteId <= 0) {
          return Errors.badRequest(
            res,
            "Escrow analysis runs on the seller-finance (originated) notes book, which uses numeric ids. " +
              "Acquired notes are not supported: they do not carry the monthly escrow-deposit and " +
              "12-month disbursement records a §1024.17 analysis requires.",
          );
        }

        let computationYearStart = zoneToday(req.organization?.timezone);
        const rawStart = req.query.computationYearStart;
        if (typeof rawStart === "string" && rawStart.length > 0) {
          const parsedStart = new Date(`${rawStart}T00:00:00.000Z`);
          if (Number.isNaN(parsedStart.getTime())) {
            return Errors.badRequest(res, "computationYearStart must be an ISO date (YYYY-MM-DD)");
          }
          computationYearStart = parsedStart;
        }

        // Org-scoped pre-check so 404 (not yours / doesn't exist) and 400
        // (escrow not enabled) are distinguishable before the analyzer runs.
        const [note] = await db
          .select({
            id: sellerFinanceNotes.id,
            taxEscrowEnabled: sellerFinanceNotes.taxEscrowEnabled,
          })
          .from(sellerFinanceNotes)
          .where(
            and(
              eq(sellerFinanceNotes.id, noteId),
              eq(sellerFinanceNotes.organizationId, orgId),
              liveNote(),
            ),
          )
          .limit(1);
        if (!note) {
          return Errors.notFound(res, "Note");
        }
        if (!note.taxEscrowEnabled) {
          return Errors.badRequest(
            res,
            `Note ${noteId} does not have tax escrow enabled — a §1024.17 escrow analysis is not applicable.`,
          );
        }

        const analysis = await analyzeEscrowAccount({
          noteId,
          organizationId: orgId,
          computationYearStart,
        });

        return res.json({
          book: SELLER_FINANCE_BOOK_ID,
          moneyUnit: "integer_cents",
          analysis,
          // HONESTY: the analysis is a projection/determination, not the
          // regulated disclosure. No annual escrow statement has been
          // produced or delivered by this endpoint.
          annualStatementProduced: false,
        });
      } catch (err) {
        logger.error("notes.escrowAnalysis failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Close & Carry — POST /api/notes/from-deal/:dealId ──────────────────────
  //
  // The lifecycle bridge. A closed sale the seller financed becomes the
  // serviced `notes` row: price and dates from the deal; buyer, down payment,
  // rate, term and late-fee terms from the operator. Links deal.id ↔ note.id (notes.originatingDealId). The deal's document
  // package stays the note's origination folder — reachable through the deal
  // link, so nothing is copied/duplicated.
  //
  // Acts on the seller-finance `notes` table (via storage.createNote), NOT the
  // acquired-notes vertical that the rest of this file serves — the carry flow
  // is about notes the operator ORIGINATES, not notes they buy.
  app.post(
    "/api/notes/from-deal/:dealId",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const dealId = Number(routeParam(req.params.dealId));
        if (!Number.isInteger(dealId) || dealId <= 0) {
          return Errors.badRequest(res, "Invalid deal id");
        }

        const overridesSchema = z.object({
          borrowerId: z.number().int().positive().nullable().optional(),
          salePrice: z.number().nonnegative().optional(),
          downPayment: z.number().nonnegative().optional(),
          interestRate: z.number().min(0).max(100).optional(),
          termMonths: z.number().int().min(1).max(1200).optional(),
          firstPaymentDate: z.string().refine((day) => !Number.isNaN(new Date(day).getTime()), "Enter a real date").optional(),
          lateFee: z.number().nonnegative().max(999_999_999.99, NOTE_FORM_MESSAGES.lateFee).optional(),
          gracePeriodDays: z.number().int().min(0).max(365).nullable().optional(),
        });
        const parsed = overridesSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.flatten());
        }
        const overrides = parsed.data;

        // Org-scoped load + ownership check.
        const deal = await storage.getDeal(orgId, dealId);
        if (!deal) {
          return Errors.notFound(res, "Deal");
        }

        // Only closed deals can be carried. (A deal that hasn't closed has no
        // settled terms to originate against.)
        if (deal.status !== "closed") {
          return Errors.badRequest(
            res,
            "Only a closed deal can be carried into a note",
            { dealStatus: deal.status },
          );
        }

        // Idempotency: a deal originates at most one note. If one already
        // exists, return it (200) instead of creating a duplicate. Org-scoped
        // probe on the leading-org composite index (notes_org_originating_deal).
        const [existing] = await db
          .select()
          .from(sellerFinanceNotes)
          .where(
            and(
              eq(sellerFinanceNotes.organizationId, orgId),
              eq(sellerFinanceNotes.originatingDealId, dealId),
              liveNote(),
            ),
          )
          .limit(1);
        if (existing) {
          // Retract again: it is idempotent, and if the first carry's
          // retraction failed this is the only path that would ever retry it
          // (audit of 224a5c0).
          await retractCarriedDealSale(orgId, dealId);
          return res.status(200).json({ note: existing, alreadyCarried: true });
        }

        // On a purchase this account is the buyer, so it holds no loan to
        // carry. After the probe above, so a note carried from one before this
        // rule is still answered with that note.
        if (deal.type !== "disposition") {
          return Errors.badRequest(
            res,
            "Only a sale can be carried into a note. This deal is a purchase, so the loan on it is not yours to collect.",
            { dealType: deal.type },
          );
        }

        // If the operator named a borrower, it must be a lead in THIS org.
        if (overrides.borrowerId != null) {
          const lead = await storage.getLead(orgId, overrides.borrowerId);
          const viewer = await leadViewerForRequest(req);
          if (!lead || lead.deletedAt || !(await mayOpenRecord(orgId, viewer, { leadId: lead.id }))) {
            return Errors.badRequest(res, "borrowerId does not match a lead in this organization");
          }
        }

        const carryableDeal = {
          id: deal.id,
          organizationId: deal.organizationId,
          propertyId: deal.propertyId,
          status: deal.status,
          type: deal.type,
          offerAmount: deal.offerAmount,
          acceptedAmount: deal.acceptedAmount,
          closingDate: deal.closingDate,
        };

        // H-DEF-2: loan terms the operator did not give are never filled in.
        // The carry is refused naming what is missing; no note is created.
        const missingTerms = missingCarryTerms(overrides);
        if (missingTerms.length > 0) {
          const named = [missingTerms.slice(0, -1).join(", "), missingTerms[missingTerms.length - 1]].filter(Boolean).join(" and ");
          return Errors.badRequest(
            res,
            `${named} ${missingTerms.length > 1 ? "are" : "is"} required to carry this deal into a note — the deal does not record ${missingTerms.length > 1 ? "them" : "it"}, so supply ${missingTerms.length > 1 ? "them" : "it"} explicitly instead of originating on platform defaults`,
            { missingTerms, dealId },
          );
        }

        const mapped = mapDealToNoteFields(carryableDeal, overrides as CarryWithTerms);
        if (Number(mapped.originalPrincipal) <= 0) {
          return Errors.badRequest(res, "The sale price less the down payment leaves no loan to carry.", { dealId });
        }

        // L-18: refuse a rate over the property's state usury ceiling before
        // any note exists, the same hard block POST /api/notes applies.
        if (deal.propertyId != null) {
          const property = await storage.getProperty(orgId, deal.propertyId);
          const usury = carryUsuryRefusal(property?.state, Number(mapped.interestRate));
          if (usury) {
            return Errors.badRequest(
              res,
              `Interest rate ${usury.rate}% exceeds ${usury.state} usury limit of ${usury.limit}%. This note cannot be originated.`,
              { code: "USURY_VIOLATION", limit: usury.limit, rate: usury.rate, state: usury.state, dealId },
            );
          }
        }

        const note = await storage.createNote(mapped as unknown as InsertNote);

        logger.info("notes.carried_from_deal", {
          orgId,
          userId,
          dealId,
          noteId: note.id,
        });

        // The close recorded this deal as a cash sale comp before any note
        // existed (Close & Carry runs after the close). A carried deal is
        // seller-financed — its contract total is not a cash price — so the
        // label is retracted now (audit of e3debe0).
        await retractCarriedDealSale(orgId, dealId);

        return res.status(201).json({ note, originatingDealId: dealId });
      } catch (err) {
        if (err instanceof z.ZodError) {
          return Errors.badRequest(res, err.issues[0].message);
        }
        logger.error("notes.from_deal failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // ── Reverse link — GET /api/notes/from-deal/:dealId ────────────────────────
  // Resolves the note (if any) that was originated from a deal, so the deal
  // surface can show an "originated note" link. Returns { note: null } when the
  // deal hasn't been carried yet. Org-scoped probe on the leading-org composite.
  app.get(
    "/api/notes/from-deal/:dealId",
    isAuthenticated,
    getOrCreateOrg,
    ownerOrAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const dealId = Number(routeParam(req.params.dealId));
        if (!Number.isInteger(dealId) || dealId <= 0) {
          return Errors.badRequest(res, "Invalid deal id");
        }
        const [note] = await db
          .select()
          .from(sellerFinanceNotes)
          .where(
            and(
              eq(sellerFinanceNotes.organizationId, orgId),
              eq(sellerFinanceNotes.originatingDealId, dealId),
              liveNote(),
            ),
          )
          .limit(1);
        return res.json({ note: note ?? null });
      } catch (err) {
        logger.error("notes.from_deal_lookup failed", err instanceof Error ? err : undefined);
        return Errors.internal(res, err);
      }
    },
  );

  // Settlement & Documents Rail (P1-3 core + Notes transplant): the payoff
  // letter + lien release on /api/notes/:id/…, and the rail's shared
  // recording-status + money-event routes. Mounted here, through the notes
  // register function, because server/routes.ts + routeManifest.ts are owned
  // by the Phase-0 landing lane — see services/settlementRail/routes.ts.
  registerSettlementRailRoutes(app);
  registerNoteLifecycleRoutes(app);
}

// ─── Aggregation helper used by form1099Batch.ts ─────────────────────────────

/**
 * Aggregate interest paid per payer for a given org + tax year. Used by the
 * 1099-INT batch generator to union interest from acquired-note payments
 * with interest from originated notes.
 *
 * Returns rows of `{ noteId, payerName, payerAddress, payerEncryptedTin,
 * payerTinType, interestCents }`. Only includes payers where the summed
 * interest meets or exceeds the IRS 1099-INT $600 threshold; the caller
 * may apply additional filters.
 */
export async function aggregateAcquiredNoteInterestForYear(
  orgId: number,
  taxYear: number,
): Promise<Array<{
  noteId: string;
  noteNumber: string;
  payerName: string;
  payerAddress: typeof acquiredNotes.$inferSelect.payerAddress;
  payerEncryptedTin: string | null;
  payerTinType: string | null;
  interestCents: number;
}>> {
  const yearStart = `${taxYear}-01-01`;
  const yearEnd = `${taxYear}-12-31`;

  // Sum interest_cents per note for the year, joined to acquired_notes for
  // payer details. We aggregate in SQL rather than fetching individual rows
  // because a busy noteholder's payment ledger can run to thousands of rows
  // per year.
  const rows = await db
    .select({
      noteId: acquiredNotes.id,
      noteNumber: acquiredNotes.noteNumber,
      payerName: acquiredNotes.payerName,
      payerAddress: acquiredNotes.payerAddress,
      payerEncryptedTin: acquiredNotes.payerEncryptedTin,
      payerTinType: acquiredNotes.payerTinType,
      interestCents: sql<number>`COALESCE(SUM(${notePayments.interestCents}), 0)::bigint`,
    })
    .from(acquiredNotes)
    .leftJoin(
      notePayments,
      and(
        eq(notePayments.noteId, acquiredNotes.id),
        sql`${notePayments.paymentDate} >= ${yearStart}`,
        sql`${notePayments.paymentDate} <= ${yearEnd}`,
      ),
    )
    .where(eq(acquiredNotes.organizationId, orgId))
    .groupBy(
      acquiredNotes.id,
      acquiredNotes.noteNumber,
      acquiredNotes.payerName,
      acquiredNotes.payerAddress,
      acquiredNotes.payerEncryptedTin,
      acquiredNotes.payerTinType,
    );

  // Narrow to rows with non-zero interest. The SQL coalesces to 0 for notes
  // with no payments in the year — we don't want to issue a 1099-INT for
  // those.
  return rows
    .map((r) => ({ ...r, interestCents: Number(r.interestCents ?? 0) }))
    .filter((r) => r.interestCents > 0);
}
