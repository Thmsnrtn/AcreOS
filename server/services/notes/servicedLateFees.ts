/**
 * Late fees on SERVICED notes (the `notes` book) — assessed, owed, collected
 * (founder ruling 2026-09-29 #6, DEFECT-0099).
 *
 * Before this there was no record of a fee OWED. Each posting path computed a
 * fee from days late at payment time and wrote it to
 * `payments.late_fee_amount` as COLLECTED — while every cent of the payment
 * went to principal and interest (`splitPaymentCents` splits the whole
 * amount). The ledger said fees were collected that no money paid; payoff
 * quotes and statements had to say "late fees are not tracked".
 *
 * Now:
 *  - ASSESSED: a fee is recorded in `late_fee_assessments` (loan_type 'note')
 *    when grace passes on a missed installment — by the daily assessment job,
 *    or by a posting that arrives after grace, whichever sees it first. One
 *    row per installment (the table's unique key), decided by the existing
 *    §1026.36(c)(2) non-pyramiding rule `shouldAssessLateFee`: an installment
 *    paid in full within grace never carries a fee, whatever came before.
 *  - COLLECTED: `payments.late_fee_amount` is what a payment actually paid
 *    toward fees. A payment first covers the scheduled installment; only the
 *    part ABOVE the installment pays outstanding fees (`feeFromExcessCents`),
 *    and the rest reduces principal. A payment is never short an installment
 *    because a fee took part of it — that is pyramiding.
 *  - OWED: assessed (status 'assessed') minus collected. Payoff quotes and
 *    periodic statements include it.
 *
 * When the note states no grace period there is no fee (an invented term is
 * money taken under a clause the note does not contain), and when the
 * lender's servicing wind-down is over AcreOS assesses nothing (ruling #3).
 */
import { and, asc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { lateFeeAssessments } from "@shared/schema/reg-z";
import { achDebitAttempts } from "@shared/schema/ach-autopay";
import { notes, payments, type Note } from "@shared/schema";
import { noteGracePeriodDays } from "@shared/notes/delinquency";
import { EXTRA_PRINCIPAL_LIKE } from "@shared/notes/handRecordedPayment";
import { db, type PrimaryDb } from "../../db";
import { logger } from "../../utils/logger";
import { shouldAssessLateFee } from "../lateFees";
import { decimalDollarsToCents } from "../notePaymentMath";
import { addMonths } from "../../utils/dateUtils";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { lenderServicingPhase, orgsStillServiced } from "../borrower/servicingPhase";
import { clock } from "../../utils/clock";
import { liveNote } from "../../storage/liveNotes";

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const utcDayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
/**
 * An autopay debit that is still settling has not missed anything — and
 * while one is, the processor is paying the installment, so nobody may record
 * it again by hand (DEFECT-0265). The one list: the ACH reconciliation sweep
 * and POST /api/payments read it from here.
 */
export const ACH_IN_FLIGHT_STATUSES: string[] = ["created", "submitted", "processing"];
/** Notes the daily sweep evaluates: servicing, not accelerated or closed. */
const SWEPT_NOTE_STATUSES = ["active", "late", "delinquent"];
/**
 * The sweep's status rule at every caller: an accelerated (defaulted),
 * paid-off or foreclosed note accrues no monthly late fee. A caller that does
 * not know the status is not second-guessed.
 */
const statusAccruesFees = (status: string | null | undefined) =>
  status == null || SWEPT_NOTE_STATUSES.includes(status);
const SWEEP_LIMIT = 5000;

/** Extra principal pays no installment, so it is never counted toward one. */
export const paidTowardInstallments = () =>
  sql`COALESCE(${payments.transactionId}, '') NOT LIKE ${EXTRA_PRINCIPAL_LIKE}`;

export type ServicedNoteForFees = Pick<
  Note,
  "id" | "organizationId" | "nextPaymentDate" | "gracePeriodDays" | "lateFee" | "monthlyPayment"
>;

export interface AssessmentOutcome {
  assessed: boolean;
  alreadyExisted: boolean;
  feeCents: number;
  reason: string;
}

type InstallmentVerdict =
  | { kind: "none"; reason: string }
  | { kind: "fee"; dueDate: Date; feeCents: number; justification: string };

/**
 * Would the note's CURRENT installment (its next payment date) carry a fee as
 * of `at`? Grace passed, not paid in full, and no autopay debit initiated
 * within grace still settling. Reads only; never writes.
 */
async function evaluateCurrentInstallment(note: ServicedNoteForFees, at: Date): Promise<InstallmentVerdict> {
  if (!note.nextPaymentDate) return { kind: "none", reason: "note has no installment due" };
  return evaluateInstallment(note, new Date(note.nextPaymentDate), at, false);
}

/**
 * One installment's verdict as of `at`. `later` marks an installment AFTER the
 * note's current one (DEFECT-0185), which carries one more refusal: see
 * `laterInstallmentRefusal`.
 */
async function evaluateInstallment(
  note: ServicedNoteForFees,
  dueDate: Date,
  at: Date,
  later: boolean,
): Promise<InstallmentVerdict> {
  const grace = noteGracePeriodDays(note.gracePeriodDays);
  const configuredLateFeeCents = decimalDollarsToCents(note.lateFee);
  if (grace === null) return { kind: "none", reason: "note states no grace period" };
  if (configuredLateFeeCents <= 0) return { kind: "none", reason: "note has no late fee" };
  const dayStart = utcDayStart(dueDate);
  const dayEnd = new Date(dayStart.getTime() + DAY_MS);

  // What was paid toward THIS installment: completed payments posted against
  // this due date (reversals carry negative amounts and net out).
  const [credited] = await db
    .select({ cents: sql<string>`COALESCE(SUM(ROUND(${payments.amount} * 100)), 0)` })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, note.organizationId),
        eq(payments.noteId, note.id),
        eq(payments.status, "completed"),
        paidTowardInstallments(),
        gte(payments.dueDate, dayStart),
        lt(payments.dueDate, dayEnd),
      ),
    );

  const decision = shouldAssessLateFee({
    periodStart: dueDate,
    periodEnd: addMonths(dueDate, 1),
    dueDate,
    gracePeriodDays: grace,
    periodicPaymentAmountCents: decimalDollarsToCents(note.monthlyPayment),
    amountCreditedToCycleCents: Number(credited?.cents ?? 0),
    evaluationDate: at,
    configuredLateFeeCents,
  });
  if (!decision.shouldAssess) return { kind: "none", reason: decision.justification };

  // An autopay debit initiated within grace that has not settled yet is the
  // borrower paying on time through a rail that takes days — not a miss.
  const graceEnds = new Date(dayStart.getTime() + (grace + 1) * DAY_MS);
  if (later) {
    const refusal = await laterInstallmentRefusal(note, dueDate, graceEnds);
    if (refusal) return { kind: "none", reason: refusal };
  }
  const [inFlight] = await db
    .select({ id: achDebitAttempts.id })
    .from(achDebitAttempts)
    .where(
      and(
        eq(achDebitAttempts.organizationId, note.organizationId),
        eq(achDebitAttempts.noteId, note.id),
        gte(achDebitAttempts.dueDate, dayStart),
        lt(achDebitAttempts.dueDate, dayEnd),
        inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
        lte(achDebitAttempts.createdAt, graceEnds),
      ),
    )
    .limit(1);
  if (inFlight) return { kind: "none", reason: "autopay debit initiated within grace is still settling" };

  return { kind: "fee", dueDate, feeCents: decision.feeAmountCents, justification: decision.justification };
}

/**
 * DEFECT-0185, founder ruling 2026-12-12 (Option A): an installment AFTER the
 * note's current one is assessed only in the few days after its own grace
 * ends. Forward-only: a missed sweep day is caught up within the window, and
 * nothing older is ever billed.
 */
const MISSED_INSTALLMENT_WINDOW_DAYS = 7;

/**
 * Why a LATER installment must not carry a fee, or null.
 *
 * A later installment has no payment posted against its own due date while an
 * earlier one is unpaid: postings credit the note's current installment. So
 * "nothing credited to it" is not evidence it was missed. On a note whose
 * `next_payment_date` went stale before DEFECT-0253 (hand-recorded payments
 * that never advanced it), the borrower can be paying every month, each
 * payment credited to an old date. Billing those months would be a fee no
 * rule supports.
 *
 * So the refusal reads what ARRIVED during the installment's own period, from
 * one period before its due date to the end of its grace: an installment's
 * worth of completed payments received then, or an autopay debit initiated
 * then and still settling, and no fee is assessed. It can under-assess (a
 * payment near a boundary counts for two periods); it never charges for a
 * month in which the money came.
 */
async function laterInstallmentRefusal(
  note: ServicedNoteForFees,
  dueDate: Date,
  graceEnds: Date,
): Promise<string | null> {
  const periodOpens = addMonths(dueDate, -1);
  const [received] = await db
    .select({ cents: sql<string>`COALESCE(SUM(ROUND(${payments.amount} * 100)), 0)` })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, note.organizationId),
        eq(payments.noteId, note.id),
        eq(payments.status, "completed"),
        paidTowardInstallments(),
        gte(payments.paymentDate, periodOpens),
        lt(payments.paymentDate, graceEnds),
      ),
    );
  const scheduledCents = decimalDollarsToCents(note.monthlyPayment);
  if (Number(received?.cents ?? 0) >= scheduledCents) {
    return "an installment's worth was received during this installment's period";
  }
  const [inFlight] = await db
    .select({ id: achDebitAttempts.id })
    .from(achDebitAttempts)
    .where(
      and(
        eq(achDebitAttempts.organizationId, note.organizationId),
        eq(achDebitAttempts.noteId, note.id),
        inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
        gte(achDebitAttempts.createdAt, periodOpens),
        lt(achDebitAttempts.createdAt, graceEnds),
      ),
    )
    .limit(1);
  if (inFlight) return "an autopay debit initiated during this installment's period is still settling";
  return null;
}

/**
 * The installments AFTER the current one that fall due by `through`, in
 * order — stepped one month at a time from `next_payment_date`, exactly as a
 * posting advances it (`addMonths(next, 1)`), so an installment is keyed by
 * the same date whether the walk or a later posting reaches it first.
 */
function laterInstallmentsDueBy(note: ServicedNoteForFees, through: Date): Date[] {
  if (!note.nextPaymentDate) return [];
  const out: Date[] = [];
  let due = new Date(note.nextPaymentDate);
  for (;;) {
    due = addMonths(due, 1);
    if (due > through) return out;
    out.push(due);
  }
}

/**
 * Did `dueDate`'s grace end after `windowStart`? An installment whose grace
 * ended earlier is never assessed by the walk. One still within grace passes
 * here and is refused by shouldAssessLateFee (floor(days past due) > grace).
 */
function graceEndedAfter(dueDate: Date, grace: number, windowStart: Date): boolean {
  const eligibleFrom = new Date(utcDayStart(dueDate).getTime() + (grace + 1) * DAY_MS);
  return eligibleFrom > windowStart;
}

async function recordAssessment(
  note: ServicedNoteForFees,
  verdict: Extract<InstallmentVerdict, { kind: "fee" }>,
  paymentId: string | null,
): Promise<boolean> {
  const { dueDate } = verdict;
  const inserted = await db
    .insert(lateFeeAssessments)
    .values({
      organizationId: note.organizationId,
      loanId: String(note.id),
      loanType: "note",
      periodStart: isoDay(dueDate),
      periodEnd: isoDay(addMonths(dueDate, 1)),
      paymentId,
      feeAmountCents: verdict.feeCents,
      justification: verdict.justification,
      status: "assessed",
    })
    .onConflictDoNothing()
    .returning({ id: lateFeeAssessments.id });
  if (inserted.length > 0) {
    logger.info("[servicedLateFees] fee assessed", {
      organizationId: note.organizationId,
      noteId: note.id,
      periodStart: isoDay(dueDate),
      feeCents: verdict.feeCents,
    });
  }
  return inserted.length > 0;
}

/**
 * Assess every installment AFTER the current one whose grace ended within the
 * last MISSED_INSTALLMENT_WINDOW_DAYS days and that was missed (DEFECT-0185,
 * Option A). A borrower three installments behind then carries three fees,
 * each recorded as its own grace passes — never a back-bill.
 */
export async function assessRecentlyMissedInstallments(
  note: ServicedNoteForFees & { status?: string | null },
  now: Date = clock.now(),
  servicingKnownActive = false,
): Promise<{ assessed: number; alreadyAssessed: number }> {
  const out = { assessed: 0, alreadyAssessed: 0 };
  if (!statusAccruesFees(note.status)) return out;
  const grace = noteGracePeriodDays(note.gracePeriodDays);
  if (grace === null || decimalDollarsToCents(note.lateFee) <= 0) return out;
  const windowStart = new Date(now.getTime() - MISSED_INSTALLMENT_WINDOW_DAYS * DAY_MS);
  const candidates = laterInstallmentsDueBy(note, now).filter((d) => graceEndedAfter(d, grace, windowStart));
  if (candidates.length === 0) return out;
  if (!servicingKnownActive && (await lenderServicingPhase(note.organizationId, now)).phase === "ended") return out;
  for (const dueDate of candidates) {
    const verdict = await evaluateInstallment(note, dueDate, now, true);
    if (verdict.kind === "none") continue;
    if (await recordAssessment(note, verdict, null)) out.assessed++;
    else out.alreadyAssessed++;
  }
  return out;
}

/**
 * Assess the fee for the note's CURRENT installment (its next payment date)
 * if grace has passed and the installment is not paid in full. Idempotent.
 * Nothing is assessed once the lender's servicing wind-down is over — a
 * payoff quote opened after that must not create a fee (ruling #3).
 */
export async function assessServicedNoteLateFee(
  note: ServicedNoteForFees & { status?: string | null },
  now: Date = clock.now(),
  paymentId: string | null = null,
  servicingKnownActive = false,
): Promise<AssessmentOutcome> {
  // A payment on a defaulted note used to assess one on the way in (audit of
  // the fourth follow-up).
  if (!statusAccruesFees(note.status)) {
    return { assessed: false, alreadyExisted: false, feeCents: 0, reason: `note is ${note.status}` };
  }
  if (!servicingKnownActive && (await lenderServicingPhase(note.organizationId, now)).phase === "ended") {
    return { assessed: false, alreadyExisted: false, feeCents: 0, reason: "lender servicing has ended" };
  }
  const verdict = await evaluateCurrentInstallment(note, now);
  if (verdict.kind === "none") {
    return { assessed: false, alreadyExisted: false, feeCents: 0, reason: verdict.reason };
  }
  const assessed = await recordAssessment(note, verdict, paymentId);
  return {
    assessed,
    alreadyExisted: !assessed,
    feeCents: verdict.feeCents,
    reason: verdict.justification,
  };
}

/**
 * The fees that will be recorded by `asOf` and are not recorded yet — for a
 * payoff quote good through a later date: the CURRENT installment's, plus each
 * later installment the daily sweep will assess by then (its grace ending
 * after the window that opens now — never one older, which the sweep will
 * never bill). 0 when none is due by then; an assessed fee is already in what
 * is owed.
 */
export async function lateFeeDueByCents(
  note: ServicedNoteForFees & { status?: string | null },
  asOf: Date,
  now: Date = clock.now(),
): Promise<number> {
  // A payoff quote must not include a fee the posting will never assess.
  if (!statusAccruesFees(note.status)) return 0;
  if ((await lenderServicingPhase(note.organizationId, asOf)).phase === "ended") return 0;
  let cents = await unrecordedFeeCents(note, await evaluateCurrentInstallment(note, asOf));
  const grace = noteGracePeriodDays(note.gracePeriodDays);
  if (grace !== null) {
    const windowStart = new Date(now.getTime() - MISSED_INSTALLMENT_WINDOW_DAYS * DAY_MS);
    for (const dueDate of laterInstallmentsDueBy(note, asOf)) {
      if (!graceEndedAfter(dueDate, grace, windowStart)) continue;
      cents += await unrecordedFeeCents(note, await evaluateInstallment(note, dueDate, asOf, true));
    }
  }
  return cents;
}

/** A verdict's fee, or 0 when there is none or it is already recorded. */
async function unrecordedFeeCents(note: ServicedNoteForFees, verdict: InstallmentVerdict): Promise<number> {
  if (verdict.kind === "none") return 0;
  const [existing] = await db
    .select({ id: lateFeeAssessments.id })
    .from(lateFeeAssessments)
    .where(
      and(
        eq(lateFeeAssessments.organizationId, note.organizationId),
        eq(lateFeeAssessments.loanType, "note"),
        eq(lateFeeAssessments.loanId, String(note.id)),
        eq(lateFeeAssessments.periodStart, isoDay(verdict.dueDate)),
      ),
    )
    .limit(1);
  return existing ? 0 : verdict.feeCents;
}

/**
 * Late fees the borrower owes on this note: assessed minus collected, never
 * negative. A posting passes its transaction (`tx`) so the read happens
 * under the note's row lock (DEFECT-0185).
 */
export async function outstandingServicedLateFeesCents(
  organizationId: number,
  noteId: number,
  tx: PrimaryDb = db,
): Promise<number> {
  const [assessed] = await tx
    .select({ cents: sql<string>`COALESCE(SUM(${lateFeeAssessments.feeAmountCents}), 0)` })
    .from(lateFeeAssessments)
    .where(
      and(
        eq(lateFeeAssessments.organizationId, organizationId),
        eq(lateFeeAssessments.loanType, "note"),
        eq(lateFeeAssessments.loanId, String(noteId)),
        eq(lateFeeAssessments.status, "assessed"),
      ),
    );
  const rows = await tx
    .select({
      amount: payments.amount,
      principalAmount: payments.principalAmount,
      interestAmount: payments.interestAmount,
      feeAmount: payments.feeAmount,
      lateFeeAmount: payments.lateFeeAmount,
    })
    .from(payments)
    .where(and(eq(payments.organizationId, organizationId), eq(payments.noteId, noteId), eq(payments.status, "completed")));
  const collectedCents = rows.reduce(
    (sum, r) => sum + (lateFeeWasCarvedFromPayment(r) ? decimalDollarsToCents(r.lateFeeAmount) : 0),
    0,
  );
  return Math.max(0, Number(assessed?.cents ?? 0) - collectedCents);
}

/**
 * Of the fees recorded on this note, those whose grace ended ON or AFTER
 * `payoffDate` (UTC midnight of the day a payoff was received). A payoff quote
 * good through that day may not have contained them, so they do not stop the
 * exact quoted amount from settling the note: a check that arrived on the 1st
 * and is recorded on the 20th is not short by a fee the daily job recorded on
 * the 16th. The fee itself stays recorded and owed; waiving it is the
 * lender's act.
 */
export async function lateFeesAfterPayoffDateCents(
  note: Pick<Note, "id" | "organizationId" | "gracePeriodDays">,
  payoffDate: Date,
  tx: PrimaryDb = db,
): Promise<number> {
  const grace = noteGracePeriodDays(note.gracePeriodDays);
  if (grace === null) return 0;
  const rows = await tx
    .select({ periodStart: lateFeeAssessments.periodStart, feeAmountCents: lateFeeAssessments.feeAmountCents })
    .from(lateFeeAssessments)
    .where(
      and(
        eq(lateFeeAssessments.organizationId, note.organizationId),
        eq(lateFeeAssessments.loanType, "note"),
        eq(lateFeeAssessments.loanId, String(note.id)),
        eq(lateFeeAssessments.status, "assessed"),
      ),
    );
  return rows
    .filter((r) => Date.parse(`${r.periodStart}T00:00:00Z`) + (grace + 1) * DAY_MS >= payoffDate.getTime())
    .reduce((sum, r) => sum + r.feeAmountCents, 0);
}

/**
 * Did this payment row actually PAY its late fee? Only when the fee was
 * carved out of the amount: its parts sum to the amount (a refund reversal
 * carries the negative of every part, so a refunded fee is owed again).
 * Before this ledger, posting wrote a day-count fee ON TOP of a payment whose
 * whole amount went to principal and interest — parts summing to MORE than
 * the amount, and their reversals likewise. Counting those would let a fee no
 * money paid cancel a fee now genuinely owed. Pro-rata reversal shares round
 * per part, hence the 5-cent tolerance.
 */
function lateFeeWasCarvedFromPayment(row: {
  amount: string | number | null;
  principalAmount: string | number | null;
  interestAmount: string | number | null;
  feeAmount: string | number | null;
  lateFeeAmount: string | number | null;
}): boolean {
  const c = decimalDollarsToCents;
  const parts = c(row.principalAmount) + c(row.interestAmount) + c(row.feeAmount) + c(row.lateFeeAmount);
  return Math.abs(parts) <= Math.abs(c(row.amount)) + 5;
}

/**
 * How much of a payment goes to outstanding late fees: only what is ABOVE the
 * scheduled installment, and never more than is owed. The installment is
 * covered first, so no payment is made short by a fee (§1026.36(c)(2)).
 */
export function feeFromExcessCents(input: {
  amountCents: number;
  scheduledCents: number | null;
  outstandingFeeCents: number;
}): number {
  if (input.scheduledCents === null || input.outstandingFeeCents <= 0) return 0;
  const excess = input.amountCents - input.scheduledCents;
  return excess > 0 ? Math.min(excess, input.outstandingFeeCents) : 0;
}

export interface LateFeePassResult {
  scanned: number;
  assessed: number;
  alreadyAssessed: number;
  errors: number;
}

/**
 * The daily pass: every serviced note (active, late or delinquent — not
 * defaulted, whose installments acceleration ended) whose installment is past
 * due is evaluated, and a fee is recorded where grace has passed on an unpaid
 * installment. Lenders whose 90-day servicing wind-down is over are skipped —
 * AcreOS no longer services their loans (ruling #3).
 */
export async function runServicedLateFeeAssessmentPass(now: Date = clock.now()): Promise<LateFeePassResult> {
  const result: LateFeePassResult = { scanned: 0, assessed: 0, alreadyAssessed: 0, errors: 0 };
  const serviced = new Set(await orgsStillServiced(now));
  // PLATFORM SWEEP, said out loud: a scheduled job reads every
  // organization's active notes and writes each fee under that note's org.
  const due = await unscopedForPlatformOps(
    "serviced late-fee assessment daily sweep: a scheduled platform job that evaluates every organization's past-due notes and records each fee under the note's own org",
  )
    .select({
      id: notes.id,
      organizationId: notes.organizationId,
      nextPaymentDate: notes.nextPaymentDate,
      gracePeriodDays: notes.gracePeriodDays,
      lateFee: notes.lateFee,
      monthlyPayment: notes.monthlyPayment,
    })
    .from(notes)
    .where(and(inArray(notes.status, SWEPT_NOTE_STATUSES), liveNote(), lt(notes.nextPaymentDate, now)))
    .orderBy(asc(notes.nextPaymentDate))
    .limit(SWEEP_LIMIT);
  if (due.length === SWEEP_LIMIT) {
    logger.warn("[servicedLateFees] sweep hit its per-run limit; the oldest installments were evaluated first", {
      limit: SWEEP_LIMIT,
    });
  }
  for (const note of due) {
    if (!serviced.has(note.organizationId)) continue;
    result.scanned++;
    try {
      const r = await assessServicedNoteLateFee(note, now, null, true);
      if (r.assessed) result.assessed++;
      else if (r.alreadyExisted) result.alreadyAssessed++;
      // The installments after the current one, each in the days after its
      // own grace ends (DEFECT-0185, Option A).
      const later = await assessRecentlyMissedInstallments(note, now, true);
      result.assessed += later.assessed;
      result.alreadyAssessed += later.alreadyAssessed;
    } catch (err) {
      result.errors++;
      logger.error("[servicedLateFees] assessment failed", err instanceof Error ? err : undefined, {
        organizationId: note.organizationId,
        noteId: note.id,
      });
    }
  }
  return result;
}
