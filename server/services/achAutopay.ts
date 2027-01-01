/**
 * Borrower ACH autopay — the engine that makes the portal's autopay toggle real.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS (Wave C "Money moves", founder ruling #12(c), 2026-07-29)
 * ═══════════════════════════════════════════════════════════════════════════
 * The borrower portal shipped a Switch labelled "Autopay" that wrote exactly
 * one boolean — `notes.auto_pay_enabled` — and scheduled nothing. The only
 * reader of that flag was `cashFlowForecaster`, which used it to FORECAST
 * money that would never be collected, while the portal told the borrower
 * "Autopay is on — we'll collect this payment automatically." Borrower
 * payments were card-only Stripe Checkout, at ~2.9% on a land payment where
 * ACH costs about a dollar.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * RAIL CHOICE: Stripe `us_bank_account` on the LENDER'S Connect account
 * ═══════════════════════════════════════════════════════════════════════════
 * A complete-looking Actum ACH client already existed
 * (server/services/actumProcessing.ts) with the full R01–R29 return table.
 * It is NOT the rail, for four reasons that come from the repo rather than
 * from which file happened to exist:
 *
 *   1. NO CREDENTIALS ANYWHERE. `ACTUM_MERCHANT_ID` / `ACTUM_API_KEY` appear
 *      only as commented-out slots in `.env.example`. There is no merchant
 *      account, no sandbox, and nothing that could exercise the path.
 *   2. NO INBOUND WIRING. `processActumWebhook` had ZERO call sites — no
 *      route, no job. Return notifications had nowhere to arrive, so NSF
 *      handling was unreachable by construction.
 *   3. IT FABRICATED SUCCESS. Unconfigured (i.e. always), the client returned
 *      `success: true` with `test_profile_<ts>` / `test_txn_<ts>` ids. Any
 *      ledger writer trusting that boolean would book a payment for a debit
 *      that never left the building — the fabrication hard-stop, on the money
 *      path. (Fixed in the same wave; it refuses now.)
 *   4. STRIPE IS ALREADY CREDENTIALED AND WIRED. `STRIPE_SECRET_KEY` is
 *      required by stripeClient with a pinned API version; every mutating
 *      call is already wrapped by the SIMULATION_MODE proxy; Connect
 *      onboarding ALREADY requests the `us_bank_account_ach_payments`
 *      capability (stripeConnect.ts) and `createSetupIntent` ALREADY offers
 *      `us_bank_account`. Stripe also captures and retains the NACHA mandate
 *      itself, so our stored authorization is corroborated by a processor
 *      mandate id rather than being our word alone.
 *
 * Debits run as DIRECT CHARGES on the lender's own connected account
 * (`stripeAccount` header). The platform account is never used to pull a
 * borrower's bank funds — a lender without completed Connect onboarding gets
 * an honest refusal, not a debit routed through platform rails.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * IDEMPOTENCY — three independent layers
 * ═══════════════════════════════════════════════════════════════════════════
 *   L1  DB claim.  `ach_debit_attempts` is UNIQUE on
 *       (note_id, period_key, attempt_number). We INSERT … ON CONFLICT DO
 *       NOTHING *before* touching the processor. The loser of the race never
 *       calls Stripe at all — a duplicate job run, a double-click and two
 *       machines ticking the same minute all collapse here, with zero money
 *       at risk.
 *   L2  Processor key. The claimed row's `idempotency_key`
 *       (`ach:note:<id>:<period>:a<n>:<cents>`) is replayed as Stripe's
 *       `idempotencyKey`, so a repeated request returns the SAME
 *       PaymentIntent. If the answer never came back, the attempt stays in
 *       flight and the sweep asks Stripe whether the debit exists before
 *       anything else is tried. The amount is in the key because Stripe
 *       refuses a key replayed with a different amount, and a debit prepared
 *       again after a part payment asks for less.
 *   L3  Ledger key. `payments.transaction_id` is UNIQUE and carries the
 *       PaymentIntent id; the reversal row carries `<pi>:return`. Posting is
 *       INSERT … ON CONFLICT DO NOTHING, so even a reconciliation run that
 *       processes the same settlement twice posts one row and one reversal.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * SETTLEMENT, RETURNS AND LEDGER TRUTH
 * ═══════════════════════════════════════════════════════════════════════════
 * ACH is not a card. `submitted` means a file went out, not that money
 * arrived, and a SETTLED debit can still be returned days later. So:
 *   - Nothing posts to the ledger on submission. The ledger row appears only
 *     when the processor reports settlement.
 *   - `reconcileInFlightDebits` polls every non-terminal attempt. Polling —
 *     not a webhook — is the system of record here on purpose: it is
 *     self-healing (a dropped or unverifiable webhook cannot lose a return)
 *     and it needs no changes to the shared Stripe webhook dispatcher. See
 *     "NOT YET REAL" at the bottom for the honest cost of that choice.
 *   - A return AFTER a posted settlement posts a REVERSAL row (negative
 *     amounts, `payment_method: 'ach_return'`) exactly once and restores the
 *     note balance under the same optimistic lock. A return BEFORE settlement
 *     posts nothing — there is nothing to reverse, and inventing a reversal
 *     for a payment that never posted would be its own fabrication.
 *   - `payment.received` is handed off durably (an outbox row, idempotent per
 *     payment id) AFTER the posting transaction commits and BEFORE the attempt
 *     is linked, so a crash in between is recovered by the next pass
 *     (DEFECT-0114).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * WHAT IS DELIBERATELY NOT REAL
 * ═══════════════════════════════════════════════════════════════════════════
 *   - No webhook acceleration. Returns are discovered by the reconciliation
 *     sweep (hourly), not pushed. `POST /api/stripe/connect/webhook` lives in
 *     routes-billing.ts and dispatches through stripeConnect.handleWebhookEvent
 *     — neither file is in this wave's file set, so wiring `charge.failed` /
 *     `payment_intent.payment_failed` through to `applyProcessorState()` is a
 *     follow-up. The poller is complete on its own; the webhook would only
 *     make returns visible sooner.
 *   - Micro-deposit verification timing is Stripe's. A borrower whose bank
 *     needs micro-deposits has a `pending` mandate until they verify; the
 *     portal says so rather than implying autopay is armed.
 */

import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { leads, notes, organizations, payments } from "@shared/schema";
import {
  achDebitAttempts,
  achMandates,
  type AchDebitAttempt,
  type AchMandate,
} from "@shared/schema/ach-autopay";
import { centsFromDecimal } from "@shared/finance/cents";
import { scheduledDebitParts, type InstallmentPaid, type ScheduledDebitTerms } from "@shared/notes/installmentDue";
import { logger } from "../utils/logger";
import {
  postServicedNoteAchReversal,
  postServicedNoteSettlement,
} from "./borrower/portalPaymentPosting";
import {
  countConsecutiveOnTimePayments,
  periodLabelForDueDate,
} from "./noteEvents";
import { ACH_IN_FLIGHT_STATUSES } from "./notes/servicedLateFees";
import { openInstallmentCredit, paidTowardInstallmentCents, type LedgerRow } from "./notes/servicedPaymentAllocation";
import { emitDurablePaymentEvent } from "./workflow-engine";
import { isCategorySimulated } from "../utils/simulationMode";
import { lenderServicingPhase, type ServicingPhase } from "./borrower/servicingPhase";
import { checkoutSessionStateOn, type CardCheckoutState } from "./borrower/cardCheckoutGuard";
import type { PaymentLinkClosed } from "./borrower/notePaymentLink";
import {
  // `classifyAchReturn` is deliberately NOT imported: the two helpers below
  // already carry every decision this file makes about a return — which R-code
  // a processor failure maps to, and whether that code revokes authorization.
  // Importing the classifier as well left it unused, which reads like return
  // handling was wired when part of it was not.
  mapProcessorFailureToReturnCode,
  returnRevokesAuthorization,
  type AchReturnCode,
} from "./actumProcessing";
import { clock } from "../utils/clock";
import { liveNote } from "../storage/liveNotes";
import { readNotePayments } from "../storage/wholeBookReads";

// ───────────────────────────────────────────────────────────────────────────
// Policy constants
// ───────────────────────────────────────────────────────────────────────────

/**
 * NACHA permits at most TWO re-presentments of a returned debit (three
 * presentments total for the same entry). We do not exceed that, ever.
 */
export const MAX_ATTEMPTS_PER_PERIOD = 3;

/**
 * Version stamp for the authorization language. Bumping this string is how a
 * change to the disclosure becomes provable: every mandate stores the text it
 * was shown AND this version, so "which revision did this borrower agree to"
 * is answerable from the row alone.
 */
export const AUTHORIZATION_TEXT_VERSION = "2026-07-29.v1";

/** The rail this engine implements. */
export const ACH_RAIL = "stripe_us_bank_account" as const;

// ───────────────────────────────────────────────────────────────────────────
// Pure helpers
// ───────────────────────────────────────────────────────────────────────────

/**
 * The billing period a debit belongs to: the due date's UTC calendar day.
 *
 * A month key (`YYYY-MM`) would have been enough for today's strictly monthly
 * schedule, but it silently collapses two due dates in one month into one
 * period — so a semi-monthly note would have its second payment refused as a
 * duplicate. The day is unambiguous under both schedules.
 */
export function periodKeyForDueDate(dueDate: Date): string {
  return dueDate.toISOString().slice(0, 10);
}

/** The idempotency key replayed to the processor. Deterministic and total. */
export function idempotencyKeyFor(
  noteId: number,
  periodKey: string,
  attemptNumber: number,
  amountCents: number,
): string {
  return `ach:note:${noteId}:${periodKey}:a${attemptNumber}:${amountCents}`;
}

/** The ledger `transaction_id` for a reversal of a given debit. */
export function reversalTransactionId(paymentIntentId: string): string {
  return `${paymentIntentId}:return`;
}

/**
 * What autopay actually collects: the installment due plus the servicing fee
 * plus tax escrow when enabled. The installment is the scheduled payment, but
 * never more than the balance and the month's interest: the last debit used to
 * take a full payment however little was left. The settlement takes the same
 * parts back out (`splitDebitIntoParts`), from the same shared rule.
 *
 * Each component rounds at the cents boundary INDEPENDENTLY and then sums
 * exactly (the W3.3 money rule). Float-adding the decimals first can round
 * the total differently than the parts — a one-cent mismatch on a real bank
 * debit, which is exactly the kind of discrepancy an unauthorized-debit claim
 * is built from.
 */
export function scheduledDebitAmountCents(note: ScheduledDebitTerms, paid?: InstallmentPaid): number {
  const parts = scheduledDebitParts(note, paid);
  return parts.installmentCents + parts.serviceFeeCents + parts.escrowCents;
}

/** The processor takes no US-dollar charge under 50 cents. */
const PROCESSOR_MINIMUM_CENTS = 50;

interface DueDebit {
  amountCents: number;
  /** The ledger already covers the installment that is due: there is nothing to debit. */
  installmentPaid: boolean;
}

/**
 * What to debit for the installment that is due: what is still owed for it, and
 * never more. Money already paid toward it by card, in the portal or by hand
 * comes off. The amount above, with nothing paid, is the most a debit can be,
 * and is what the authorization names.
 *
 * An installment the ledger covers is debited nothing, not even its fee and
 * escrow: the note's due date should have moved past it, and a debit would
 * collect a payment nobody owes yet.
 */
function dueDebitFor(note: ScheduledDebitTerms & { nextPaymentDate: Date | null }, ledger: LedgerRow[]): DueDebit {
  const scheduledCents = centsFromDecimal(note.monthlyPayment);
  if (note.nextPaymentDate && scheduledCents > 0 && paidTowardInstallmentCents(ledger, note.nextPaymentDate) >= scheduledCents) {
    return { amountCents: 0, installmentPaid: true };
  }
  const paid = openInstallmentCredit(ledger, note.nextPaymentDate, scheduledCents);
  return { amountCents: scheduledDebitAmountCents(note, paid), installmentPaid: false };
}

/**
 * The debit the next due date asks for, when it is more than the borrower
 * authorized, so autopay won't take it (`amount_exceeds_mandate` below). Null
 * when autopay can. Same amount and same limit the debit itself is held to.
 */
export function debitOverAuthorizationCents(
  note: ScheduledDebitTerms & { nextPaymentDate: Date | null },
  ledger: LedgerRow[],
  maxAmountCents: number,
): number | null {
  const { amountCents } = dueDebitFor(note, ledger);
  return amountCents > maxAmountCents ? amountCents : null;
}

export interface AuthorizationTextInput {
  lenderName: string;
  amountCents: number;
  scheduleDescription: string;
  noteReference: string;
}

/**
 * The authorization the borrower reads and agrees to, stored VERBATIM on the
 * mandate. Contains the four things NACHA requires a consumer debit
 * authorization to state plainly: who is debiting, how much, how often, and
 * how to revoke.
 */
export function buildAuthorizationText(input: AuthorizationTextInput): string {
  const dollars = (input.amountCents / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
  });
  return [
    `I authorize ${input.lenderName} to electronically debit my bank account (ACH) for payments on ${input.noteReference}.`,
    `Amount: up to ${dollars} per payment. Schedule: ${input.scheduleDescription}.`,
    `If a payment is returned unpaid, I authorize up to two additional attempts to collect that same payment, and I understand a returned-payment fee may apply under my note.`,
    `I may cancel this authorization at any time by turning off autopay in my borrower portal or by contacting ${input.lenderName}. Cancellation takes effect once it is processed; a debit already in transit may still complete.`,
    `I confirm I am an authorized signer on this account and that the account is held at a U.S. financial institution.`,
  ].join("\n\n");
}

// ───────────────────────────────────────────────────────────────────────────
// Eligibility — every reason a debit is refused, as data
// ───────────────────────────────────────────────────────────────────────────

export type AchRefusalReason =
  | "simulated"
  | "autopay_disabled"
  | "note_not_active"
  | "no_due_date"
  | "not_yet_due"
  | "no_mandate"
  | "mandate_not_active"
  | "mandate_wrong_note"
  | "amount_not_positive"
  /** Payments on the ledger already cover the installment that is due. */
  | "installment_already_paid"
  /** What is left of the installment is less than the processor will debit. */
  | "below_processor_minimum"
  | "amount_exceeds_mandate"
  | "processor_account_missing"
  /**
   * The Stripe account the borrower authorized is not the one the lender has
   * connected now: disconnected, or changed to another. Nothing new is
   * debited into it. Debits already sent still reconcile.
   */
  | "mandate_account_not_connected"
  | "max_attempts_exhausted"
  | "retry_not_due"
  | "already_attempted"
  | "lender_servicing_ended"
  /** A card Checkout for this note is open (or paid, awaiting posting) — DEFECT-0265. */
  | "card_checkout_in_progress"
  /** The note names a card Checkout the processor could not be asked about. */
  | "card_checkout_unverified"
  /** The borrower has just paid, or is paying, on the link the lender sent. */
  | "payment_link_in_progress"
  /** The link the lender sent could not be turned off, so it may still be paid. */
  | "payment_link_unverified"
  /**
   * The installment this debit was claimed for was paid by another rail (a
   * payment the lender recorded by hand) between the eligibility read and the
   * claim, so the note's due date has moved on — DEFECT-0265.
   */
  | "installment_paid_meanwhile"
  /**
   * Part of it was paid in that same gap, so the amount claimed is no longer
   * the amount owed. The next run claims the right one.
   */
  | "amount_changed_meanwhile";

export interface EligibilityInput {
  note: AutopayNote;
  mandate: AchMandate | null;
  /** The Stripe account the lender has connected now; null when none is. */
  connectedAccountId: string | null;
  amountCents: number;
  /** The ledger already covers the installment that is due (`dueDebitFor`). */
  installmentPaid?: boolean;
  now: Date;
  /** Attempts already recorded for this (note, period). */
  priorAttempts: number;
  /** When the last return scheduled a re-presentment, its due time. */
  nextRetryAt?: Date | null;
}

export type EligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: AchRefusalReason; message: string };

function accountNotConnectedMessage(noteId: number): string {
  return `The borrower on note ${noteId} authorized debits into a Stripe account the lender no longer has connected. Refusing to debit until the borrower authorizes the connected account.`;
}

/**
 * Pure gate. Ordered so the cheapest/most-fundamental refusals come first and
 * so the two that protect the BORROWER (no mandate, amount over the
 * authorized ceiling) can never be skipped by an earlier `eligible: true`.
 */
export function evaluateDebitEligibility(input: EligibilityInput): EligibilityResult {
  const { note, mandate, amountCents, now, priorAttempts } = input;

  if (note.status !== "active") {
    return { eligible: false, reason: "note_not_active", message: `Note ${note.id} is ${note.status}, not active.` };
  }
  if (note.autoPayEnabled !== true) {
    return { eligible: false, reason: "autopay_disabled", message: `Autopay is off for note ${note.id}.` };
  }
  if (!note.nextPaymentDate) {
    return { eligible: false, reason: "no_due_date", message: `Note ${note.id} has no scheduled next payment date.` };
  }
  if (note.nextPaymentDate.getTime() > now.getTime()) {
    return { eligible: false, reason: "not_yet_due", message: `Note ${note.id} is not due until ${note.nextPaymentDate.toISOString()}.` };
  }
  // ── Authorization. Never debit without a stored, active mandate. ──────
  if (!mandate) {
    return { eligible: false, reason: "no_mandate", message: `No stored ACH authorization for note ${note.id}. Refusing to debit.` };
  }
  if (mandate.noteId !== note.id) {
    return { eligible: false, reason: "mandate_wrong_note", message: `Mandate ${mandate.id} belongs to note ${mandate.noteId}, not ${note.id}.` };
  }
  if (mandate.status !== "active") {
    return { eligible: false, reason: "mandate_not_active", message: `ACH authorization for note ${note.id} is ${mandate.status}. Refusing to debit.` };
  }
  if (input.installmentPaid) {
    return { eligible: false, reason: "installment_already_paid", message: `The installment due on note ${note.id} has already been paid. Nothing to debit.` };
  }
  if (amountCents <= 0) {
    return { eligible: false, reason: "amount_not_positive", message: `Computed debit amount for note ${note.id} is ${amountCents} cents.` };
  }
  if (amountCents < PROCESSOR_MINIMUM_CENTS) {
    return {
      eligible: false,
      reason: "below_processor_minimum",
      message: `Note ${note.id} owes ${amountCents} cents, less than the ${PROCESSOR_MINIMUM_CENTS} cents a bank debit must be.`,
    };
  }
  if (amountCents > mandate.maxAmountCents) {
    return {
      eligible: false,
      reason: "amount_exceeds_mandate",
      message: `Debit of ${amountCents} cents exceeds the ${mandate.maxAmountCents} cents authorized on mandate ${mandate.id}. Refusing — a new authorization is required.`,
    };
  }
  if (!mandate.processorPaymentMethodId || !mandate.processorCustomerId || !mandate.processorAccountId) {
    return {
      eligible: false,
      reason: "processor_account_missing",
      message: `Mandate ${mandate.id} has no confirmed processor instrument.`,
    };
  }
  if (mandate.processorAccountId !== input.connectedAccountId) {
    return { eligible: false, reason: "mandate_account_not_connected", message: accountNotConnectedMessage(note.id) };
  }
  if (priorAttempts >= MAX_ATTEMPTS_PER_PERIOD) {
    return {
      eligible: false,
      reason: "max_attempts_exhausted",
      message: `Note ${note.id} has used all ${MAX_ATTEMPTS_PER_PERIOD} permitted presentments for this period.`,
    };
  }
  if (priorAttempts > 0) {
    // A re-presentment. NACHA/ODFI practice waits before re-presenting an
    // NSF; `nextRetryAt` carries that wait. No wait recorded ⇒ do not retry.
    if (!input.nextRetryAt) {
      return { eligible: false, reason: "retry_not_due", message: `Note ${note.id} has a prior attempt with no scheduled re-presentment.` };
    }
    if (input.nextRetryAt.getTime() > now.getTime()) {
      return { eligible: false, reason: "retry_not_due", message: `Re-presentment for note ${note.id} is not due until ${input.nextRetryAt.toISOString()}.` };
    }
  }
  return { eligible: true };
}

// ───────────────────────────────────────────────────────────────────────────
// Return disposition — bounded retry policy, as a pure function
// ───────────────────────────────────────────────────────────────────────────

export interface ReturnDispositionInput {
  returnCode: AchReturnCode;
  attemptNumber: number;
  returnedAt: Date;
}

export interface ReturnDisposition {
  /** Schedule a re-presentment of the SAME period at attemptNumber + 1. */
  retry: boolean;
  nextRetryAt: Date | null;
  /** The authorization is dead — stop and require a fresh one. */
  revokeMandate: boolean;
  /** The bank instrument is unusable — needs new bank info. */
  invalidateInstrument: boolean;
  /** Turn the note's autopay flag off (never silently keep claiming autopay). */
  disableAutopay: boolean;
  reason: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function planReturnDisposition(input: ReturnDispositionInput): ReturnDisposition {
  const { returnCode, attemptNumber, returnedAt } = input;
  const revoked = returnRevokesAuthorization(returnCode);
  const invalid = returnCode.requiresNewBankInfo;

  // A revoked authorization or a dead account is terminal: autopay goes OFF
  // so the portal stops claiming it is armed, and a fresh mandate is required.
  if (revoked || invalid) {
    return {
      retry: false,
      nextRetryAt: null,
      revokeMandate: revoked,
      invalidateInstrument: invalid,
      disableAutopay: true,
      reason: revoked
        ? `${returnCode.code} (${returnCode.description}) withdraws authorization — autopay disabled, a new authorization is required before any further debit.`
        : `${returnCode.code} (${returnCode.description}) means the bank account is unusable — autopay disabled until new bank details are authorized.`,
    };
  }

  const attemptsUsed = attemptNumber;
  if (returnCode.retryable && returnCode.daysToRetry != null && attemptsUsed < MAX_ATTEMPTS_PER_PERIOD) {
    return {
      retry: true,
      nextRetryAt: new Date(returnedAt.getTime() + returnCode.daysToRetry * DAY_MS),
      revokeMandate: false,
      invalidateInstrument: false,
      disableAutopay: false,
      reason: `${returnCode.code} (${returnCode.description}) is re-presentable — attempt ${attemptsUsed + 1} of ${MAX_ATTEMPTS_PER_PERIOD} scheduled in ${returnCode.daysToRetry} day(s).`,
    };
  }

  return {
    retry: false,
    nextRetryAt: null,
    revokeMandate: false,
    invalidateInstrument: false,
    // Attempts exhausted (or a non-retryable administrative return): autopay
    // stays ON — the account is fine and next period's debit is authorized —
    // but this period is now the lender's collections problem.
    disableAutopay: false,
    reason: returnCode.retryable
      ? `${returnCode.code} (${returnCode.description}) — all ${MAX_ATTEMPTS_PER_PERIOD} permitted presentments used for this period. No further automatic attempt.`
      : `${returnCode.code} (${returnCode.description}) is not re-presentable. No further automatic attempt for this period.`,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Ports — the store and the processor, injectable for tests
// ───────────────────────────────────────────────────────────────────────────

export interface AutopayNote {
  id: number;
  organizationId: number;
  borrowerId: number | null;
  status: string;
  autoPayEnabled: boolean | null;
  monthlyPayment: string;
  serviceFee: string | null;
  taxEscrowEnabled: boolean | null;
  monthlyTaxEscrow: string | null;
  currentBalance: string;
  interestRate: string;
  lateFee: string | null;
  gracePeriodDays: number | null;
  nextPaymentDate: Date | null;
  /**
   * The borrower's most recent card Checkout session, set when they open the
   * card page and cleared when that payment posts (DEFECT-0265).
   */
  pendingCheckoutSessionId: string | null;
  /** The payment link the lender has out for this note (borrower/notePaymentLink.ts). */
  paymentLinkId?: string | null;
}

export interface ClaimAttemptInput {
  organizationId: number;
  noteId: number;
  mandateId: number;
  periodKey: string;
  attemptNumber: number;
  idempotencyKey: string;
  amountCents: number;
  dueDate: Date;
  retryOfAttemptId: number | null;
}

export interface PostSettlementInput {
  note: AutopayNote;
  attempt: AchDebitAttempt;
  paymentIntentId: string;
  settledAt: Date;
}

export interface PostSettlementResult {
  paymentId: number;
  /** false = the ledger row for this PaymentIntent already existed. */
  created: boolean;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  lateFeeCents: number;
  remainingBalanceCents: number;
  /** With the payments before it, this debit covers the installment. */
  installmentSettled?: boolean;
  dueDate: Date | null;
  paymentDate: Date;
}

export interface PostReversalInput {
  attempt: AchDebitAttempt;
  paymentIntentId: string;
  returnCode: AchReturnCode;
  returnedAt: Date;
}

export interface PostReversalResult {
  reversalPaymentId: number | null;
  /** false = the reversal row already existed (nothing was double-posted). */
  created: boolean;
  /** The installment the note asks for again; null when its date was left alone. */
  dueAgainOn: Date | null;
}

export interface AchAutopayStore {
  /** Active notes with autopay on whose next payment is due on/before `through`. */
  listAutopayDueNotes(through: Date): Promise<AutopayNote[]>;
  /**
   * The lender's borrower-servicing phase (founder ruling 2026-09-29 #3). A
   * lender whose subscription ended more than 90 days ago takes no new debit.
   */
  lenderServicingPhase(organizationId: number, now: Date): Promise<ServicingPhase>;
  getNote(noteId: number): Promise<AutopayNote | null>;
  getActiveMandateForNote(noteId: number): Promise<AchMandate | null>;
  /** The Stripe account the lender has connected now, read fresh; null when none is. */
  getConnectedAccountId(organizationId: number): Promise<string | null>;
  getMandateById(mandateId: number): Promise<AchMandate | null>;
  /** All attempts recorded for (note, period), ascending by attemptNumber. */
  listAttemptsForPeriod(noteId: number, periodKey: string): Promise<AchDebitAttempt[]>;
  /**
   * INSERT … ON CONFLICT (note_id, period_key, attempt_number) DO NOTHING
   * RETURNING *. Returns null when the row already existed — the caller MUST
   * NOT contact the processor. This is idempotency layer 1.
   */
  claimAttempt(input: ClaimAttemptInput): Promise<AchDebitAttempt | null>;
  markAttemptSubmitted(attemptId: number, paymentIntentId: string, submittedAt: Date): Promise<void>;
  markAttemptFailed(attemptId: number, failureReason: string): Promise<void>;
  /** Attempts in a non-terminal state, for the reconciliation sweep. */
  listInFlightAttempts(limit: number): Promise<AchDebitAttempt[]>;
  /** The attempt behind a PaymentIntent on this lender account, or null when it isn't an autopay debit. */
  findAttemptByPaymentIntent(paymentIntentId: string, processorAccountId: string): Promise<AchDebitAttempt | null>;
  recordReturn(input: {
    attemptId: number;
    returnCode: AchReturnCode;
    returnedAt: Date;
    disposition: ReturnDisposition;
    reversalPaymentId: number | null;
  }): Promise<void>;
  /** Posts the ledger row + balance move in ONE transaction. Idempotent. */
  postSettlement(input: PostSettlementInput): Promise<PostSettlementResult>;
  /** Posts the reversal + balance restore in ONE transaction. Idempotent. */
  postReversal(input: PostReversalInput): Promise<PostReversalResult>;
  setMandateStatus(mandateId: number, status: "revoked" | "invalid", reason: string, at: Date): Promise<void>;
  setAutopayEnabled(noteId: number, organizationId: number, enabled: boolean): Promise<void>;
  /** `paymentId` is null when the note was gone and nothing could be posted. */
  markAttemptSettled(attemptId: number, paymentId: number | null, settledAt: Date): Promise<void>;
  /** The note's payments: what has already been paid toward the installment due. */
  readNoteLedger(noteId: number, organizationId: number): Promise<LedgerRow[]>;
  /**
   * The note as it stands NOW, re-read after a claim: its card Checkout slot, its payment link,
   * its next due date and its terms. The read takes a share lock on the note row, so a
   * payment being posted under the row's update lock (the posting rule locks
   * it) is waited for, and its advanced due date is what this returns. (The
   * claim's insert already waits for such a posting, through the note_id
   * foreign key's key-share lock; the share lock here keeps the read correct
   * without depending on that.) Null when the note is gone.
   */
  readNoteAfterClaim(
    noteId: number,
    organizationId: number,
  ): Promise<(ScheduledDebitTerms & { pendingCheckoutSessionId: string | null; paymentLinkId?: string | null; nextPaymentDate: Date | null }) | null>;
  /**
   * Clear the slot only while it still names `sessionId` — a session the
   * borrower opened since is never wiped. Returns whether it cleared.
   */
  clearPendingCheckout(noteId: number, organizationId: number, sessionId: string): Promise<boolean>;
  /**
   * Delete an attempt the processor has no debit for (status `created`, no
   * PaymentIntent): withdrawn before it was sent, or looked up and not found.
   * The presentment did not happen, so it must not use up one of the period's
   * permitted attempts.
   */
  releaseUnsubmittedClaim(attemptId: number, organizationId: number): Promise<void>;
}

export type ProcessorDebitState =
  | { state: "pending" }
  | { state: "succeeded"; chargeId: string | null }
  | { state: "failed"; failureCode: string | null; failureMessage: string | null }
  | { state: "canceled"; failureMessage: string | null }
  | { state: "unknown"; detail: string };

export interface SubmitDebitInput {
  processorAccountId: string;
  processorCustomerId: string;
  processorPaymentMethodId: string;
  amountCents: number;
  /** Replayed as the processor's own idempotency key. Never omitted. */
  idempotencyKey: string;
  description: string;
  statementDescriptor?: string;
  metadata: Record<string, string>;
}

export type SubmitDebitResult =
  | { ok: true; paymentIntentId: string; state: ProcessorDebitState }
  | {
      ok: false;
      error: string;
      failureCode: string | null;
      /**
       * `refused`: the processor said no to this debit. `not_tried`: it was
       * never sent, or turned away for a reason that is ours, so no debit was
       * made and none was judged. `none`: no answer came back, so the debit
       * may exist.
       */
      answer: "refused" | "not_tried" | "none";
    };

export interface FindDebitInput {
  processorAccountId: string;
  processorCustomerId: string;
  /** When the attempt was claimed; the debit cannot be older. */
  claimedAt: Date;
  noteId: number;
  periodKey: string;
  attemptNumber: number;
}

export interface AchProcessor {
  submitDebit(input: SubmitDebitInput): Promise<SubmitDebitResult>;
  /**
   * The debit made for one attempt, or null when the processor has none.
   * Throws when it cannot be asked: never "none" for "unknown".
   */
  findDebit(input: FindDebitInput): Promise<{ paymentIntentId: string; state: ProcessorDebitState } | null>;
  getDebitState(input: {
    processorAccountId: string;
    paymentIntentId: string;
  }): Promise<ProcessorDebitState>;
  /**
   * Whether the card Checkout session a note names can still be paid. Throws
   * when the processor cannot be asked — never "absent" for "unknown".
   */
  getCardCheckoutState(input: {
    organizationId: number;
    /** The account the ACH mandate was set up on, asked after the org's current one. */
    mandateAccountId: string;
    sessionId: string;
  }): Promise<CardCheckoutState>;
  /**
   * Turn off the payment link a note names, and say whether the borrower had
   * already paid on it. Throws when the processor cannot be asked.
   */
  closePaymentLink(input: {
    organizationId: number;
    noteId: number;
    mandateAccountId: string;
    paymentLinkId: string;
  }): Promise<PaymentLinkClosed>;
}

/** Fire-and-forget `payment.received` emit, injectable so tests can order it. */
export type PaymentReceivedEmitter = (event: {
  organizationId: number;
  noteId: number;
  paymentId: number;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  lateFeeCents: number;
  scheduledPaymentCents: number | null;
  /** Read off the ledger: a debit for the rest of an installment is smaller than the installment. */
  installmentSettled?: boolean;
  dueDate: Date | null;
  paymentDate: Date;
  remainingBalanceCents: number;
}) => void | Promise<void>;

/** What the lender is told when a debit didn't bring them the money. */
export interface FailedDebitNotice {
  organizationId: number;
  noteId: number;
  attemptId: number;
  amountCents: number;
  /** The payment had been posted and is now taken back out of the book. */
  wasPosted: boolean;
  /** The installment the note asks for again; null when its date was left alone. */
  dueAgainOn: Date | null;
  nextRetryAt: Date | null;
  autopayOff: boolean;
}

/** Money a debit brought in that has no note to go on. */
export interface UnrecordedDebit {
  organizationId: number;
  accountId: string;
  noteId: number;
  paymentIntentId: string;
  amountCents: number;
}

export interface AchAutopayDeps {
  store: AchAutopayStore;
  processor: AchProcessor;
  emitPaymentReceived: PaymentReceivedEmitter;
  /** Best effort: never throws. */
  tellLender: (notice: FailedDebitNotice) => Promise<void>;
  /** A debit settled and its note is gone. Told once per debit; throws when the lender could not be told. */
  tellLenderNotRecorded: (debit: UnrecordedDebit) => Promise<void>;
  /** The lender is told once per account, not per run. Best effort: never throws. */
  tellLenderAutopayStopped: (organizationId: number, accountId: string) => Promise<void>;
  /** True when real money must not move (SIMULATION_MODE / per-category). */
  isSimulated: () => boolean;
  now: () => Date;
}

// ───────────────────────────────────────────────────────────────────────────
// Cycle 1 — submit debits that are due
// ───────────────────────────────────────────────────────────────────────────

export interface DebitOutcome {
  noteId: number;
  periodKey: string;
  attemptNumber: number | null;
  status: "submitted" | "refused" | "error";
  reason?: AchRefusalReason | "processor_error" | "processor_unconfirmed" | "store_error";
  message?: string;
  paymentIntentId?: string;
}

export interface SubmitCycleResult {
  scanned: number;
  submitted: number;
  refused: number;
  errors: number;
  outcomes: DebitOutcome[];
}

/**
 * Submit one debit per eligible (note, period). Every note is independent —
 * a single failure never aborts the cycle, and every non-submission carries a
 * machine-readable reason so "why didn't this borrower get debited" is always
 * answerable.
 */
export async function submitDueDebits(deps: AchAutopayDeps): Promise<SubmitCycleResult> {
  const now = deps.now();
  const result: SubmitCycleResult = { scanned: 0, submitted: 0, refused: 0, errors: 0, outcomes: [] };

  // Global money kill-switch. Checked ONCE, before any read, so a simulated
  // deployment cannot reach the processor by any path through this cycle.
  if (deps.isSimulated()) {
    logger.warn("[achAutopay] submit cycle skipped — SIMULATION_MODE active, no ACH debit will be created");
    return result;
  }

  let dueNotes: AutopayNote[];
  try {
    dueNotes = await deps.store.listAutopayDueNotes(now);
  } catch (err) {
    logger.error("[achAutopay] due-notes read failed; cycle degraded to none", err instanceof Error ? err : undefined);
    result.errors += 1;
    return result;
  }
  result.scanned = dueNotes.length;

  for (const note of dueNotes) {
    let outcome: DebitOutcome;
    try {
      outcome = await submitDebitForNote(deps, note, now);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error("[achAutopay] unhandled error submitting debit", err instanceof Error ? err : undefined, {
        noteId: note.id,
      });
      outcome = { noteId: note.id, periodKey: "", attemptNumber: null, status: "error", reason: "store_error", message };
    }
    result.outcomes.push(outcome);
    if (outcome.status === "submitted") result.submitted += 1;
    else if (outcome.status === "refused") result.refused += 1;
    else result.errors += 1;
  }

  return result;
}

/**
 * DEFECT-0265 — autopay must not debit an installment the borrower is paying
 * by card. H6 refuses a card checkout while a debit is in flight; this is the
 * other order: the borrower is on the card page (or has just paid there and
 * the posting has not landed) when the debit cycle reaches the note.
 *
 * `pendingCheckoutSessionId` is set when the card page opens and cleared when
 * that payment posts, but nothing clears it when the borrower walks away, so
 * the slot alone would stop autopay for good. The processor is asked instead:
 *   open / complete → wait; the next cycle looks again;
 *   expired / absent → the slot is stale: clear it (only if it still names
 *                      that session) and debit;
 *   could not ask   → wait. An unanswered question is not permission to
 *                      take the borrower's money a second time.
 *
 * Returns the refusal, or null to go ahead.
 */
async function deferToCardCheckout(
  deps: AchAutopayDeps,
  note: AutopayNote,
  mandateAccountId: string,
  periodKey: string,
): Promise<DebitOutcome | null> {
  const sessionId = note.pendingCheckoutSessionId;
  if (!sessionId) return null;

  let state: CardCheckoutState;
  try {
    state = await deps.processor.getCardCheckoutState({
      organizationId: note.organizationId,
      mandateAccountId,
      sessionId,
    });
  } catch (err) {
    logger.warn("[achAutopay] could not confirm the note's card checkout is over — debit deferred", {
      noteId: note.id,
      periodKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "card_checkout_unverified",
      message: `Note ${note.id} has a card payment started on the borrower portal and the processor could not confirm it is over. The debit waits for the next cycle rather than risk charging the installment twice.`,
    };
  }

  if (state === "open" || state === "complete") {
    logger.info("[achAutopay] card checkout in progress — debit deferred", { noteId: note.id, periodKey, state });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "card_checkout_in_progress",
      message:
        state === "open"
          ? `The borrower has a card payment open for note ${note.id}. The debit waits until it is paid (the installment is then settled) or expires.`
          : `The borrower's card payment for note ${note.id} has completed but has not posted yet. The debit waits so the installment is not charged twice.`,
    };
  }

  await deps.store.clearPendingCheckout(note.id, note.organizationId, sessionId);
  return null;
}

/**
 * Turn off the payment link a note names before debiting it. Null to go ahead.
 * Not being able to turn it off is not permission to take the money twice.
 */
async function closeLinkFirst(
  deps: AchAutopayDeps,
  note: AutopayNote,
  paymentLinkId: string,
  mandateAccountId: string,
  periodKey: string,
): Promise<DebitOutcome | null> {
  const refused = { noteId: note.id, periodKey, attemptNumber: null, status: "refused" } as const;
  let closed: PaymentLinkClosed;
  try {
    closed = await deps.processor.closePaymentLink({ organizationId: note.organizationId, noteId: note.id, mandateAccountId, paymentLinkId });
  } catch (err) {
    logger.warn("[achAutopay] could not turn off the note's payment link — debit deferred", {
      noteId: note.id,
      periodKey,
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ...refused,
      reason: "payment_link_unverified",
      message: `Note ${note.id} has a payment link out and the processor could not confirm it is off. The debit waits for the next cycle rather than risk charging the installment twice.`,
    };
  }
  if (closed === "off") return null;
  logger.info("[achAutopay] the borrower is paying on the note's payment link — debit deferred", { noteId: note.id, periodKey, closed });
  return {
    ...refused,
    reason: "payment_link_in_progress",
    message:
      closed === "paid"
        ? `The borrower has just paid note ${note.id} on its payment link. The next cycle works out what is still owed.`
        : `The borrower's payment on note ${note.id}'s payment link is still clearing. The debit waits so the installment is not charged twice.`,
  };
}

/**
 * One note, one period. Exported so the portal's "collect now" path and the
 * job share EXACTLY this sequence — there is no second code path that can
 * move a borrower's money.
 */
export async function submitDebitForNote(
  deps: AchAutopayDeps,
  note: AutopayNote,
  now: Date,
): Promise<DebitOutcome> {
  if (deps.isSimulated()) {
    return { noteId: note.id, periodKey: "", attemptNumber: null, status: "refused", reason: "simulated", message: "SIMULATION_MODE is active — no ACH debit was created." };
  }
  if (!note.nextPaymentDate) {
    return { noteId: note.id, periodKey: "", attemptNumber: null, status: "refused", reason: "no_due_date", message: `Note ${note.id} has no scheduled next payment date.` };
  }

  // The 90-day borrower wind-down (founder ruling 2026-09-29 #3,
  // DEFECT-0106): once the lender's subscription has been over for 90 days,
  // no NEW debit starts. In-flight debits still reconcile (a different path).
  const servicing = await deps.store.lenderServicingPhase(note.organizationId, now);
  if (servicing.phase === "ended") {
    return {
      noteId: note.id,
      periodKey: "",
      attemptNumber: null,
      status: "refused",
      reason: "lender_servicing_ended",
      message: `The lender's subscription ended ${servicing.endedAt.toISOString().slice(0, 10)}; RangeMeridian stopped taking new payments on ${servicing.windDownEndsAt.toISOString().slice(0, 10)}.`,
    };
  }

  const dueDate = note.nextPaymentDate;
  const periodKey = periodKeyForDueDate(dueDate);
  const { amountCents, installmentPaid } = dueDebitFor(note, await deps.store.readNoteLedger(note.id, note.organizationId));
  const mandate = await deps.store.getActiveMandateForNote(note.id);
  const connectedAccountId = await deps.store.getConnectedAccountId(note.organizationId);
  const priorAttempts = await deps.store.listAttemptsForPeriod(note.id, periodKey);

  // An already-succeeded or in-flight attempt for this period means the money
  // is handled. This is a fast path, NOT the guard — the unique claim below is.
  const live = priorAttempts.find((a) =>
    a.status === "succeeded" || a.status === "submitted" || a.status === "processing" || a.status === "created",
  );
  if (live) {
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: live.attemptNumber,
      status: "refused",
      reason: "already_attempted",
      message: `Note ${note.id} already has a ${live.status} debit for period ${periodKey}.`,
    };
  }

  const lastAttempt = priorAttempts[priorAttempts.length - 1] ?? null;
  const eligibility = evaluateDebitEligibility({
    note,
    mandate,
    connectedAccountId,
    amountCents,
    installmentPaid,
    now,
    priorAttempts: priorAttempts.length,
    nextRetryAt: lastAttempt?.nextRetryAt ?? null,
  });
  if (!eligibility.eligible) {
    logger.info("[achAutopay] debit refused", {
      noteId: note.id,
      periodKey,
      reason: eligibility.reason,
    });
    if (eligibility.reason === "mandate_account_not_connected" && mandate?.processorAccountId) {
      await deps.tellLenderAutopayStopped(note.organizationId, mandate.processorAccountId);
    }
    return { noteId: note.id, periodKey, attemptNumber: null, status: "refused", reason: eligibility.reason, message: eligibility.message };
  }

  // Eligibility guarantees these; narrow for the type-checker without `as`.
  if (!mandate || !mandate.processorAccountId || !mandate.processorCustomerId || !mandate.processorPaymentMethodId) {
    return { noteId: note.id, periodKey, attemptNumber: null, status: "refused", reason: "processor_account_missing", message: `Mandate for note ${note.id} lost its processor instrument between checks.` };
  }

  // ── A card Checkout for this installment comes first (DEFECT-0265) ─────
  const checkoutDeferral = await deferToCardCheckout(deps, note, mandate.processorAccountId, periodKey);
  if (checkoutDeferral) return checkoutDeferral;

  const attemptNumber = priorAttempts.length + 1;
  const idempotencyKey = idempotencyKeyFor(note.id, periodKey, attemptNumber, amountCents);

  // ── IDEMPOTENCY LAYER 1 — claim before charging ────────────────────────
  const attempt = await deps.store.claimAttempt({
    organizationId: note.organizationId,
    noteId: note.id,
    mandateId: mandate.id,
    periodKey,
    attemptNumber,
    idempotencyKey,
    amountCents,
    dueDate,
    retryOfAttemptId: lastAttempt?.id ?? null,
  });
  if (!attempt) {
    // Another worker (or an earlier double-click) owns this presentment. We
    // never reach the processor. This is the double-charge guard firing.
    logger.info("[achAutopay] claim lost — another worker owns this presentment", {
      noteId: note.id,
      periodKey,
      attemptNumber,
    });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber,
      status: "refused",
      reason: "already_attempted",
      message: `A debit for note ${note.id} period ${periodKey} attempt ${attemptNumber} already exists.`,
    };
  }

  // ── The claim is written; now look at the note again ───────────────────
  // The check above and the claim are two statements, and a borrower can open
  // the card page between them. The checkout routes read the in-flight
  // attempts AFTER naming their session on the note; this side reads the note
  // AFTER claiming. Whichever writes second sees the other, so the two rails
  // cannot both go ahead. Any session named now is one this cycle did not
  // just clear, so it is treated as open without asking the processor.
  let afterClaim = await deps.store.readNoteAfterClaim(note.id, note.organizationId);
  if (afterClaim?.pendingCheckoutSessionId) {
    await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
    logger.info("[achAutopay] card checkout opened during the claim — debit withdrawn before submission", {
      noteId: note.id,
      periodKey,
      attemptNumber,
    });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "card_checkout_in_progress",
      message: `The borrower opened a card payment for note ${note.id} while the period ${periodKey} debit was being prepared; the debit was withdrawn before it reached the bank.`,
    };
  }

  // ── The link the lender sent stops taking money before the bank is asked ──
  // Making a link reads the in-flight attempts AFTER naming it on the note, so
  // it sees this claim, as the card page does. A link already out is turned off
  // here, and the note is read again: a payment on it may just have posted.
  if (afterClaim?.paymentLinkId) {
    const deferred = await closeLinkFirst(deps, note, afterClaim.paymentLinkId, mandate.processorAccountId, periodKey);
    if (deferred) {
      await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
      return deferred;
    }
    afterClaim = await deps.store.readNoteAfterClaim(note.id, note.organizationId);
  }

  // ── …and the installment it was claimed for must still be the one due ──
  // The lender can record a payment by hand (`POST /api/payments`) between
  // the eligibility read above and the claim. That route looks for an
  // in-flight attempt under the note's row lock, AFTER locking; this side
  // re-reads the due date under a share lock, AFTER claiming. Whichever
  // commits second sees the other: either the route finds this claim and
  // refuses, or this read waits for the route's posting and sees the due date
  // moved on. Then the installment is paid, and debiting it would pay it twice.
  if (!afterClaim?.nextPaymentDate || periodKeyForDueDate(afterClaim.nextPaymentDate) !== periodKey) {
    await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
    logger.info("[achAutopay] installment paid while the debit was being prepared — debit withdrawn before submission", {
      noteId: note.id,
      periodKey,
      attemptNumber,
    });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "installment_paid_meanwhile",
      message: `The period ${periodKey} installment on note ${note.id} was paid while its debit was being prepared; the debit was withdrawn before it reached the bank.`,
    };
  }

  // ── …for the amount it was claimed for ─────────────────────────────────
  // Part of the installment can be paid in that same gap without moving the
  // due date. The amount was worked out before, so it is worked out again from
  // the note and the ledger as they stand after the claim.
  const nowDue = dueDebitFor(afterClaim, await deps.store.readNoteLedger(note.id, note.organizationId));
  if (nowDue.amountCents !== amountCents) {
    await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
    logger.info("[achAutopay] the amount owed changed while the debit was being prepared — debit withdrawn before submission", {
      noteId: note.id,
      periodKey,
      attemptNumber,
    });
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "amount_changed_meanwhile",
      message: `What is owed for the period ${periodKey} installment on note ${note.id} changed while its debit was being prepared; the debit was withdrawn before it reached the bank and the next run asks for the new amount.`,
    };
  }

  // ── …into the account the lender still has connected ───────────────────
  // Last, so a disconnect that lands while the debit is being prepared is seen.
  if ((await deps.store.getConnectedAccountId(note.organizationId)) !== mandate.processorAccountId) {
    await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
    logger.info("[achAutopay] the lender disconnected Stripe while the debit was being prepared — debit withdrawn before submission", {
      noteId: note.id,
      periodKey,
      attemptNumber,
    });
    await deps.tellLenderAutopayStopped(note.organizationId, mandate.processorAccountId);
    return {
      noteId: note.id,
      periodKey,
      attemptNumber: null,
      status: "refused",
      reason: "mandate_account_not_connected",
      message: accountNotConnectedMessage(note.id),
    };
  }

  // ── IDEMPOTENCY LAYER 2 — replay the same key to the processor ─────────
  const submitted = await deps.processor.submitDebit({
    processorAccountId: mandate.processorAccountId,
    processorCustomerId: mandate.processorCustomerId,
    processorPaymentMethodId: mandate.processorPaymentMethodId,
    amountCents,
    idempotencyKey: attempt.idempotencyKey,
    description: `Loan payment — Note #${note.id} (due ${periodKey})`,
    metadata: {
      type: "borrower_ach_autopay",
      noteId: String(note.id),
      organizationId: String(note.organizationId),
      mandateId: String(mandate.id),
      periodKey,
      attemptNumber: String(attemptNumber),
    },
  });

  if (!submitted.ok && submitted.answer === "none") {
    // The request may have reached the bank. The claim stays in flight, which
    // holds off every other payment on this installment, and the sweep asks
    // the processor whether the debit exists.
    logger.warn("[achAutopay] no answer from the processor — the debit is left in flight until it can be looked up", {
      noteId: note.id,
      periodKey,
      attemptNumber,
      error: submitted.error,
    });
    return { noteId: note.id, periodKey, attemptNumber, status: "error", reason: "processor_unconfirmed", message: submitted.error };
  }
  if (!submitted.ok && submitted.answer === "not_tried") {
    // Failing the attempt would end autopay for this month over a problem on
    // our side. No debit was made, so the claim is given back.
    await deps.store.releaseUnsubmittedClaim(attempt.id, note.organizationId);
    logger.error("[achAutopay] the debit could not be sent — the next cycle tries again", undefined, {
      noteId: note.id,
      periodKey,
      error: submitted.error,
    });
    return { noteId: note.id, periodKey, attemptNumber: null, status: "error", reason: "processor_error", message: submitted.error };
  }
  if (!submitted.ok) {
    await deps.store.markAttemptFailed(attempt.id, submitted.error);
    // A hard decline at submission time still carries a return reason when
    // the processor gave us one — never swallow it.
    const mapped = mapProcessorFailureToReturnCode(submitted.failureCode);
    if (mapped) {
      await applyReturn(deps, attempt, mapped, now, /* paymentIntentId */ null);
    }
    logger.warn("[achAutopay] processor refused the debit", {
      noteId: note.id,
      periodKey,
      attemptNumber,
      failureCode: submitted.failureCode ?? undefined,
    });
    return { noteId: note.id, periodKey, attemptNumber, status: "error", reason: "processor_error", message: submitted.error };
  }

  await deps.store.markAttemptSubmitted(attempt.id, submitted.paymentIntentId, now);

  // ACH does not settle synchronously. If the processor already reports a
  // terminal state (test clocks, instant-verification edge cases), handle it
  // now through the SAME path reconciliation uses — one implementation.
  if (submitted.state.state !== "pending") {
    await applyProcessorState(deps, { ...attempt, processorPaymentIntentId: submitted.paymentIntentId, status: "submitted" }, submitted.state, now);
  }

  logger.info("[achAutopay] ACH debit submitted", {
    noteId: note.id,
    periodKey,
    attemptNumber,
    amountCents,
    paymentIntentId: submitted.paymentIntentId,
  });
  return {
    noteId: note.id,
    periodKey,
    attemptNumber,
    status: "submitted",
    paymentIntentId: submitted.paymentIntentId,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Cycle 2 — reconcile in-flight debits (settlement + returns)
// ───────────────────────────────────────────────────────────────────────────

/**
 * How long a claim with no PaymentIntent is left alone. The request that made
 * it can still be under way: four tries at 80 seconds each.
 */
const UNCONFIRMED_CLAIM_WAIT_MS = 30 * 60 * 1000;

export interface ReconcileResult {
  checked: number;
  settled: number;
  returned: number;
  stillPending: number;
  /** Claims the processor has no debit for, given back so the month is tried again. */
  released: number;
  errors: number;
}

/**
 * Poll every non-terminal attempt and drive it to its real state. This is the
 * system of record for settlement AND returns: it is idempotent, it re-runs
 * safely, and a missed notification cannot lose money because the next sweep
 * asks the processor again.
 */
export async function reconcileInFlightDebits(
  deps: AchAutopayDeps,
  limit = 500,
): Promise<ReconcileResult> {
  const now = deps.now();
  const result: ReconcileResult = { checked: 0, settled: 0, returned: 0, stillPending: 0, released: 0, errors: 0 };

  let inFlight: AchDebitAttempt[];
  try {
    inFlight = await deps.store.listInFlightAttempts(limit);
  } catch (err) {
    logger.error("[achAutopay] in-flight read failed", err instanceof Error ? err : undefined);
    result.errors += 1;
    return result;
  }

  for (const attempt of inFlight) {
    result.checked += 1;
    const neverConfirmed = !attempt.processorPaymentIntentId;
    if (neverConfirmed && attempt.createdAt && now.getTime() - attempt.createdAt.getTime() < UNCONFIRMED_CLAIM_WAIT_MS) {
      result.stillPending += 1;
      continue;
    }

    const mandate = await deps.store.getMandateById(attempt.mandateId).catch(() => null);
    const processorAccountId = mandate?.processorAccountId;
    if (!processorAccountId) {
      result.errors += 1;
      logger.error("[achAutopay] cannot reconcile — mandate has no processor account", undefined, {
        attemptId: attempt.id,
        mandateId: attempt.mandateId,
      });
      continue;
    }

    let current = attempt;
    let state: ProcessorDebitState;
    try {
      if (current.processorPaymentIntentId) {
        state = await deps.processor.getDebitState({
          processorAccountId,
          paymentIntentId: current.processorPaymentIntentId,
        });
      } else {
        // Claimed, and we never heard back: the server stopped, or the request
        // timed out. The debit may exist all the same, so the processor is
        // asked. Found, it is followed like any other. Not found, nothing was
        // taken: the claim is given back and the next cycle tries the month again.
        if (!mandate.processorCustomerId) throw new Error(`mandate ${mandate.id} has no processor customer to look the debit up by`);
        const found = await deps.processor.findDebit({
          processorAccountId,
          processorCustomerId: mandate.processorCustomerId,
          claimedAt: attempt.createdAt ?? attempt.dueDate,
          noteId: attempt.noteId,
          periodKey: attempt.periodKey,
          attemptNumber: attempt.attemptNumber,
        });
        if (!found) {
          await deps.store.releaseUnsubmittedClaim(attempt.id, attempt.organizationId);
          result.released += 1;
          logger.warn("[achAutopay] the processor has no debit for this claim — released, the next cycle tries again", {
            attemptId: attempt.id, noteId: attempt.noteId, periodKey: attempt.periodKey,
          });
          continue;
        }
        await deps.store.markAttemptSubmitted(attempt.id, found.paymentIntentId, attempt.createdAt ?? now);
        current = { ...attempt, status: "submitted", processorPaymentIntentId: found.paymentIntentId };
        state = found.state;
      }
    } catch (err) {
      result.errors += 1;
      logger.error("[achAutopay] processor state poll failed", err instanceof Error ? err : undefined, { attemptId: attempt.id });
      continue;
    }

    try {
      const applied = await applyProcessorState(deps, current, state, now);
      if (applied === "settled") result.settled += 1;
      else if (applied === "returned") result.returned += 1;
      else result.stillPending += 1;
    } catch (err) {
      result.errors += 1;
      logger.error("[achAutopay] failed to apply processor state", err instanceof Error ? err : undefined, {
        attemptId: attempt.id,
        state: state.state,
      });
    }
  }

  return result;
}

/**
 * Apply one processor state to one attempt. The SINGLE place a debit becomes
 * a ledger fact — used by both the submit path and the reconciliation sweep,
 * so there is no second way for money to be recorded.
 */
export async function applyProcessorState(
  deps: AchAutopayDeps,
  attempt: AchDebitAttempt,
  state: ProcessorDebitState,
  now: Date,
): Promise<"settled" | "returned" | "pending"> {
  const paymentIntentId = attempt.processorPaymentIntentId;
  if (!paymentIntentId) return "pending";

  if (state.state === "pending") return "pending";

  if (state.state === "unknown") {
    // Never guess. Leave the attempt in flight; the next sweep asks again.
    logger.warn("[achAutopay] processor reported an unrecognised state — leaving attempt in flight", {
      attemptId: attempt.id,
      detail: state.detail,
    });
    return "pending";
  }

  if (state.state === "succeeded") {
    const note = await deps.store.getNote(attempt.noteId);
    if (!note) {
      // The note is gone and the money isn't: it reached the lender's account.
      // They are told, and only then does the attempt leave the sweep. If they
      // can't be told this throws, and the next run tries again.
      const mandate = await deps.store.getMandateById(attempt.mandateId);
      await deps.tellLenderNotRecorded({
        organizationId: attempt.organizationId,
        accountId: mandate?.processorAccountId ?? "",
        noteId: attempt.noteId,
        paymentIntentId,
        amountCents: attempt.amountCents,
      });
      await deps.store.markAttemptSettled(attempt.id, null, now);
      logger.error("[achAutopay] a debit settled for a note that is gone — the lender was told, nothing was posted", undefined, {
        attemptId: attempt.id,
        noteId: attempt.noteId,
      });
      return "settled";
    }

    // ── The posting transaction. Idempotent on payments.transaction_id. ──
    const posted = await deps.store.postSettlement({
      note,
      attempt,
      paymentIntentId,
      settledAt: now,
    });

    // COMMITTED. Hand the payment off to workflows BEFORE linking the attempt
    // (DEFECT-0114). The hand-off is a durable outbox row keyed by the payment
    // id, so it is idempotent: it runs on EVERY pass that reaches a posted
    // settlement, not only the one that created the row. It used to be an
    // in-memory emit after the link, on the created branch only — a crash
    // between the commit and the drain lost `payment.received` for good, since
    // the linked attempt was never revisited and a re-pass saw created=false.
    // Now a crash anywhere in this window leaves the attempt in flight, the
    // next reconciliation re-stages (a no-op if it had landed) and links it. A
    // hand-off failure throws out of this attempt; the posted money stays.
    await deps.emitPaymentReceived({
      organizationId: note.organizationId,
      noteId: note.id,
      paymentId: posted.paymentId,
      amountCents: posted.amountCents,
      principalCents: posted.principalCents,
      interestCents: posted.interestCents,
      lateFeeCents: posted.lateFeeCents,
      scheduledPaymentCents: centsFromDecimal(note.monthlyPayment) || null,
      installmentSettled: posted.installmentSettled,
      dueDate: posted.dueDate,
      paymentDate: posted.paymentDate,
      remainingBalanceCents: posted.remainingBalanceCents,
    });
    await deps.store.markAttemptSettled(attempt.id, posted.paymentId, now);

    if (posted.created) {
      logger.info("[achAutopay] ACH debit settled and posted", {
        noteId: note.id,
        attemptId: attempt.id,
        paymentId: posted.paymentId,
        amountCents: posted.amountCents,
      });
    }
    return "settled";
  }

  // ── failed / canceled: a return, a decline, or a cancellation ──────────
  const failureCode = state.state === "failed" ? state.failureCode : null;
  const returnCode = mapProcessorFailureToReturnCode(failureCode);

  if (!returnCode) {
    // We do not recognise the code. Record it VERBATIM and treat it as
    // terminal-for-this-period rather than inventing a retry disposition.
    const raw = failureCode ?? (state.state === "canceled" ? "canceled" : "unknown");
    const message = state.state === "failed" ? state.failureMessage : state.failureMessage;
    await deps.store.markAttemptFailed(
      attempt.id,
      `Processor reported failure code "${raw}"${message ? `: ${message}` : ""}. Not a recognised NACHA return code — no automatic re-presentment.`,
    );
    logger.warn("[achAutopay] debit failed with an unmapped processor code", {
      attemptId: attempt.id,
      failureCode: raw,
    });
    await deps.tellLender({
      organizationId: attempt.organizationId, noteId: attempt.noteId, attemptId: attempt.id, amountCents: attempt.amountCents,
      wasPosted: false, dueAgainOn: null, nextRetryAt: null, autopayOff: false,
    });
    return "returned";
  }

  await applyReturn(deps, attempt, returnCode, now, paymentIntentId);
  return "returned";
}

/**
 * Record a return: reversal (only if the debit had already posted), mandate /
 * autopay consequences, and the bounded re-presentment schedule. Never
 * double-posts; never silently swallows.
 */
export async function applyReturn(
  deps: AchAutopayDeps,
  attempt: AchDebitAttempt,
  returnCode: AchReturnCode,
  returnedAt: Date,
  paymentIntentId: string | null,
): Promise<void> {
  const disposition = planReturnDisposition({
    returnCode,
    attemptNumber: attempt.attemptNumber,
    returnedAt,
  });

  // A reversal is posted ONLY when this attempt already produced a ledger
  // row. A return before settlement has nothing to reverse; posting one
  // would invent a payment that never existed.
  let reversalPaymentId: number | null = null;
  let dueAgainOn: Date | null = null;
  if (attempt.paymentId && paymentIntentId) {
    const reversal = await deps.store.postReversal({
      attempt,
      paymentIntentId,
      returnCode,
      returnedAt,
    });
    reversalPaymentId = reversal.reversalPaymentId;
    dueAgainOn = reversal.dueAgainOn;
    if (reversal.created) {
      logger.warn("[achAutopay] posted ACH return reversal", {
        attemptId: attempt.id,
        noteId: attempt.noteId,
        paymentId: attempt.paymentId,
        reversalPaymentId,
        returnCode: returnCode.code,
      });
    }
  }

  await deps.store.recordReturn({
    attemptId: attempt.id,
    returnCode,
    returnedAt,
    disposition,
    reversalPaymentId,
  });

  if (disposition.revokeMandate) {
    await deps.store.setMandateStatus(attempt.mandateId, "revoked", disposition.reason, returnedAt);
  } else if (disposition.invalidateInstrument) {
    await deps.store.setMandateStatus(attempt.mandateId, "invalid", disposition.reason, returnedAt);
  }
  if (disposition.disableAutopay) {
    await deps.store.setAutopayEnabled(attempt.noteId, attempt.organizationId, false);
  }

  logger.warn("[achAutopay] ACH return processed", {
    attemptId: attempt.id,
    noteId: attempt.noteId,
    returnCode: returnCode.code,
    category: returnCode.category,
    retryScheduled: disposition.retry,
    nextRetryAt: disposition.nextRetryAt?.toISOString(),
    reason: disposition.reason,
  });
  const wasPosted = reversalPaymentId !== null;
  await deps.tellLender({
    organizationId: attempt.organizationId,
    noteId: attempt.noteId,
    attemptId: attempt.id,
    amountCents: attempt.amountCents,
    wasPosted,
    dueAgainOn,
    // The run only tries the installment the note asks for.
    nextRetryAt: wasPosted && !dueAgainOn ? null : disposition.nextRetryAt,
    autopayOff: disposition.disableAutopay,
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// Live implementations
// ═══════════════════════════════════════════════════════════════════════════

const AUTOPAY_NOTE_COLUMNS = {
  id: notes.id,
  organizationId: notes.organizationId,
  borrowerId: notes.borrowerId,
  status: notes.status,
  autoPayEnabled: notes.autoPayEnabled,
  monthlyPayment: notes.monthlyPayment,
  serviceFee: notes.serviceFee,
  taxEscrowEnabled: notes.taxEscrowEnabled,
  monthlyTaxEscrow: notes.monthlyTaxEscrow,
  currentBalance: notes.currentBalance,
  interestRate: notes.interestRate,
  lateFee: notes.lateFee,
  gracePeriodDays: notes.gracePeriodDays,
  nextPaymentDate: notes.nextPaymentDate,
  pendingCheckoutSessionId: notes.pendingCheckoutSessionId,
  paymentLinkId: notes.paymentLinkId,
} as const;

/** Stripe's event names a connected account, not an organization: the debit is found by that account. */
const TAKEN_BACK_REASON = "autopay: find the debit a Stripe event names, by the connected account it was made on";

/** Statuses a reconciliation sweep must revisit (the one list — servicedLateFees). */
const IN_FLIGHT_STATUSES = ACH_IN_FLIGHT_STATUSES;

export const dbAchAutopayStore: AchAutopayStore = {
  async listAutopayDueNotes(through: Date): Promise<AutopayNote[]> {
    return db
      .select(AUTOPAY_NOTE_COLUMNS)
      .from(notes)
      .where(
        and(
          eq(notes.status, "active"),
          eq(notes.autoPayEnabled, true),
          liveNote(),
          lte(notes.nextPaymentDate, through),
        ),
      );
  },

  lenderServicingPhase(organizationId: number, now: Date): Promise<ServicingPhase> {
    return lenderServicingPhase(organizationId, now);
  },

  async getNote(noteId: number): Promise<AutopayNote | null> {
    const [row] = await db.select(AUTOPAY_NOTE_COLUMNS).from(notes).where(and(eq(notes.id, noteId), liveNote()));
    return row ?? null;
  },

  async getActiveMandateForNote(noteId: number): Promise<AchMandate | null> {
    const [row] = await db
      .select()
      .from(achMandates)
      .where(and(eq(achMandates.noteId, noteId), eq(achMandates.status, "active")))
      .orderBy(sql`${achMandates.confirmedAt} DESC NULLS LAST`)
      .limit(1);
    return row ?? null;
  },

  async getConnectedAccountId(organizationId: number): Promise<string | null> {
    const { defaultCustomerMoneyRoutingDeps } = await import("./customerMoneyRouting");
    return defaultCustomerMoneyRoutingDeps.getConnectedAccountId(organizationId);
  },

  async getMandateById(mandateId: number): Promise<AchMandate | null> {
    const [row] = await db.select().from(achMandates).where(eq(achMandates.id, mandateId));
    return row ?? null;
  },

  async listAttemptsForPeriod(noteId: number, periodKey: string): Promise<AchDebitAttempt[]> {
    return db
      .select()
      .from(achDebitAttempts)
      .where(and(eq(achDebitAttempts.noteId, noteId), eq(achDebitAttempts.periodKey, periodKey)))
      .orderBy(achDebitAttempts.attemptNumber);
  },

  async claimAttempt(input: ClaimAttemptInput): Promise<AchDebitAttempt | null> {
    // ON CONFLICT DO NOTHING against the (note, period, attempt) unique index.
    // An empty RETURNING means someone else owns this presentment — we return
    // null and the caller never reaches the processor.
    const inserted = await db
      .insert(achDebitAttempts)
      .values({
        organizationId: input.organizationId,
        noteId: input.noteId,
        mandateId: input.mandateId,
        periodKey: input.periodKey,
        attemptNumber: input.attemptNumber,
        idempotencyKey: input.idempotencyKey,
        amountCents: input.amountCents,
        dueDate: input.dueDate,
        status: "created",
        retryOfAttemptId: input.retryOfAttemptId,
      })
      .onConflictDoNothing()
      .returning();
    return inserted[0] ?? null;
  },

  async markAttemptSubmitted(attemptId: number, paymentIntentId: string, submittedAt: Date): Promise<void> {
    await db
      .update(achDebitAttempts)
      .set({
        status: "submitted",
        processorPaymentIntentId: paymentIntentId,
        submittedAt,
        updatedAt: clock.now(),
      })
      .where(eq(achDebitAttempts.id, attemptId));
  },

  async markAttemptFailed(attemptId: number, failureReason: string): Promise<void> {
    await db
      .update(achDebitAttempts)
      .set({ status: "failed", failureReason, updatedAt: clock.now() })
      .where(eq(achDebitAttempts.id, attemptId));
  },

  async listInFlightAttempts(limit: number): Promise<AchDebitAttempt[]> {
    return db
      .select()
      .from(achDebitAttempts)
      .where(inArray(achDebitAttempts.status, IN_FLIGHT_STATUSES))
      .orderBy(achDebitAttempts.id)
      .limit(limit);
  },

  async findAttemptByPaymentIntent(paymentIntentId: string, processorAccountId: string): Promise<AchDebitAttempt | null> {
    // The account the debit was made on proves whose it is: a PaymentIntent
    // named by an event from any other account matches nothing.
    const [row] = await unscopedForPlatformOps(TAKEN_BACK_REASON)
      .select({ attempt: achDebitAttempts })
      .from(achDebitAttempts)
      .innerJoin(achMandates, eq(achMandates.id, achDebitAttempts.mandateId))
      .where(and(eq(achDebitAttempts.processorPaymentIntentId, paymentIntentId), eq(achMandates.processorAccountId, processorAccountId)));
    return row?.attempt ?? null;
  },

  async recordReturn(input): Promise<void> {
    await db
      .update(achDebitAttempts)
      .set({
        status: "returned",
        returnCode: input.returnCode.code,
        returnCategory: input.returnCode.category,
        returnedAt: input.returnedAt,
        failureReason: `ACH Return ${input.returnCode.code}: ${input.returnCode.description} — ${input.disposition.reason}`,
        nextRetryAt: input.disposition.nextRetryAt,
        reversalPaymentId: input.reversalPaymentId,
        updatedAt: clock.now(),
      })
      .where(eq(achDebitAttempts.id, input.attemptId));
  },

  async postSettlement(input: PostSettlementInput): Promise<PostSettlementResult> {
    // Q8 Money Ledger P1: the settlement posting rule lives in the kernel
    // (postServicedNoteSettlement in borrower/portalPaymentPosting.ts). This
    // store method is a thin delegation through the AchAutopayStore seam.
    return postServicedNoteSettlement(input);
  },

  async postReversal(input: PostReversalInput): Promise<PostReversalResult> {
    // Q8 Money Ledger P1: the reversal posting rule lives in the kernel
    // (postServicedNoteAchReversal). The kernel entry is org-scoped from the
    // attempt — the org predicates the old private copy was missing
    // (design §1.4 item 2) are added there, the one deliberate behaviour
    // change in P1.
    return postServicedNoteAchReversal({
      organizationId: input.attempt.organizationId,
      paymentId: input.attempt.paymentId,
      reversalTransactionId: reversalTransactionId(input.paymentIntentId),
      returnCode: input.returnCode,
      returnedAt: input.returnedAt,
    });
  },

  async setMandateStatus(mandateId: number, status: "revoked" | "invalid", reason: string, at: Date): Promise<void> {
    await db
      .update(achMandates)
      .set({
        status,
        revokedAt: at,
        revokedReason: reason,
        updatedAt: clock.now(),
      })
      .where(eq(achMandates.id, mandateId));
  },

  async setAutopayEnabled(noteId: number, organizationId: number, enabled: boolean): Promise<void> {
    await db
      .update(notes)
      .set({ autoPayEnabled: enabled, updatedAt: clock.now() })
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId)));
  },

  async markAttemptSettled(attemptId: number, paymentId: number | null, settledAt: Date): Promise<void> {
    await db
      .update(achDebitAttempts)
      .set({ status: "succeeded", paymentId, settledAt, updatedAt: clock.now() })
      .where(eq(achDebitAttempts.id, attemptId));
  },

  async readNoteLedger(noteId: number, organizationId: number): Promise<LedgerRow[]> {
    return readNotePayments(organizationId, noteId);
  },

  async readNoteAfterClaim(noteId: number, organizationId: number) {
    // FOR SHARE: waits for a posting that holds the row's update lock, then
    // reads what it committed (see the interface).
    const [row] = await db
      .select(AUTOPAY_NOTE_COLUMNS)
      .from(notes)
      .where(and(eq(notes.id, noteId), eq(notes.organizationId, organizationId), liveNote()))
      .for("share");
    return row ?? null;
  },

  async clearPendingCheckout(noteId: number, organizationId: number, sessionId: string): Promise<boolean> {
    const cleared = await db
      .update(notes)
      .set({ pendingCheckoutSessionId: null })
      .where(
        and(
          eq(notes.id, noteId),
          eq(notes.organizationId, organizationId),
          eq(notes.pendingCheckoutSessionId, sessionId),
        ),
      )
      .returning({ id: notes.id });
    return cleared.length > 0;
  },

  async releaseUnsubmittedClaim(attemptId: number, organizationId: number): Promise<void> {
    // Only a claim that never reached the processor: once a PaymentIntent
    // exists the attempt is a real presentment and must keep its row.
    await db
      .delete(achDebitAttempts)
      .where(
        and(
          eq(achDebitAttempts.organizationId, organizationId),
          eq(achDebitAttempts.id, attemptId),
          eq(achDebitAttempts.status, "created"),
          isNull(achDebitAttempts.processorPaymentIntentId),
        ),
      );
  },
};

/**
 * Stripe `us_bank_account` processor. Off-session direct charges on the
 * lender's connected account.
 *
 * `mandate_data` is not sent on the debit: Stripe already holds the mandate
 * captured during the SetupIntent/Checkout setup flow and links it to the
 * saved payment method, so the debit references that mandate rather than
 * re-declaring one.
 */
export const stripeAchProcessor: AchProcessor = {
  async submitDebit(input: SubmitDebitInput): Promise<SubmitDebitResult> {
    let sent = false;
    try {
      const { getUncachableStripeClient } = await import("../stripeClient");
      const stripe = await getUncachableStripeClient();
      sent = true;
      const intent = await stripe.paymentIntents.create(
        {
          amount: input.amountCents,
          currency: "usd",
          customer: input.processorCustomerId,
          payment_method: input.processorPaymentMethodId,
          payment_method_types: ["us_bank_account"],
          confirm: true,
          off_session: true,
          description: input.description,
          statement_descriptor: input.statementDescriptor,
          metadata: input.metadata,
        },
        {
          // IDEMPOTENCY LAYER 2 — the same key on a retry returns the SAME
          // PaymentIntent instead of creating a second debit.
          idempotencyKey: input.idempotencyKey,
          stripeAccount: input.processorAccountId,
        },
      );
      return { ok: true, paymentIntentId: intent.id, state: mapStripeIntentState(intent) };
    } catch (err) {
      const failureCode = extractStripeCode(err);
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        failureCode,
        answer: sent ? stripeAnswer(err) : "not_tried",
      };
    }
  },

  async findDebit(input): Promise<{ paymentIntentId: string; state: ProcessorDebitState } | null> {
    const { getUncachableStripeClient } = await import("../stripeClient");
    const stripe = await getUncachableStripeClient();
    // Listed by customer, not searched: Stripe's search index can lag behind.
    const intents = stripe.paymentIntents.list(
      {
        customer: input.processorCustomerId,
        created: { gte: Math.floor(input.claimedAt.getTime() / 1000) - CLAIM_CLOCK_SKEW_SECONDS },
        limit: 100,
      },
      { stripeAccount: input.processorAccountId },
    );
    for await (const intent of intents) {
      const m = intent.metadata;
      if (
        m?.type === "borrower_ach_autopay" &&
        m.noteId === String(input.noteId) &&
        m.periodKey === input.periodKey &&
        m.attemptNumber === String(input.attemptNumber)
      ) {
        return { paymentIntentId: intent.id, state: mapStripeIntentState(intent) };
      }
    }
    return null;
  },

  async getDebitState(input): Promise<ProcessorDebitState> {
    const { getUncachableStripeClient } = await import("../stripeClient");
    const stripe = await getUncachableStripeClient();
    const intent = await stripe.paymentIntents.retrieve(input.paymentIntentId, undefined, {
      stripeAccount: input.processorAccountId,
    });
    return mapStripeIntentState(intent);
  },

  async getCardCheckoutState(input): Promise<CardCheckoutState> {
    const { getUncachableStripeClient } = await import("../stripeClient");
    const stripe = await getUncachableStripeClient();
    // The card page runs on the org's CURRENT connected account; the mandate's
    // account is asked second in case the lender has since reconnected.
    const { defaultCustomerMoneyRoutingDeps } = await import("./customerMoneyRouting");
    const currentAccountId = await defaultCustomerMoneyRoutingDeps.getConnectedAccountId(input.organizationId);
    return checkoutSessionStateOn(stripe, input.sessionId, [currentAccountId, input.mandateAccountId]);
  },

  async closePaymentLink(input) {
    const { closeLinkForAutopay } = await import("./borrower/notePaymentLink");
    return closeLinkForAutopay(input);
  },
};

/** Minimal shape we read off a Stripe PaymentIntent. Structurally typed. */
interface StripeIntentLike {
  status: string;
  latest_charge?: string | { id: string } | null;
  last_payment_error?: { code?: string | null; decline_code?: string | null; message?: string | null } | null;
}

export function mapStripeIntentState(intent: StripeIntentLike): ProcessorDebitState {
  switch (intent.status) {
    case "succeeded":
      return {
        state: "succeeded",
        chargeId:
          typeof intent.latest_charge === "string"
            ? intent.latest_charge
            : intent.latest_charge?.id ?? null,
      };
    case "processing":
    case "requires_action":
    case "requires_confirmation":
    case "requires_capture":
      return { state: "pending" };
    case "requires_payment_method": {
      // For an off-session ACH debit this is the failure/return terminal.
      const err = intent.last_payment_error;
      return {
        state: "failed",
        failureCode: err?.decline_code ?? err?.code ?? null,
        failureMessage: err?.message ?? null,
      };
    }
    case "canceled":
      return { state: "canceled", failureMessage: intent.last_payment_error?.message ?? null };
    default:
      return { state: "unknown", detail: `Unmapped Stripe PaymentIntent status "${intent.status}"` };
  }
}

/** Our clock and Stripe's are not the same clock. */
const CLAIM_CLOCK_SKEW_SECONDS = 5 * 60;

/**
 * What a Stripe error says about the debit. Only a 4xx is an answer: a
 * timeout, a dropped connection or a 5xx says nothing about whether the debit
 * was made, and a 409 or an idempotency error means the same key is already in
 * use. A bad API key (401) or too many requests (429) is about us.
 */
function stripeAnswer(err: unknown): "refused" | "not_tried" | "none" {
  if (typeof err !== "object" || err === null) return "none";
  const { statusCode, type } = err as { statusCode?: unknown; type?: unknown };
  if (typeof statusCode !== "number" || statusCode < 400 || statusCode >= 500) return "none";
  if (statusCode === 409 || type === "StripeIdempotencyError") return "none";
  return statusCode === 401 || statusCode === 429 ? "not_tried" : "refused";
}

function extractStripeCode(err: unknown): string | null {
  if (typeof err !== "object" || err === null) return null;
  const candidate = err as { decline_code?: unknown; code?: unknown };
  if (typeof candidate.decline_code === "string") return candidate.decline_code;
  if (typeof candidate.code === "string") return candidate.code;
  return null;
}

/** Workflow-context fields the receipt template needs that the settlement
 *  facts do not carry — resolved by liveEmitPaymentReceived from the note /
 *  borrower / org rows and the payments ledger. Every field nullable: an
 *  unresolved fact renders blank, never a guess. */
export interface AchPaymentReceivedContext {
  borrowerName: string | null;
  borrowerEmail: string | null;
  orgName: string | null;
  onTimeStreak: number | null;
  /** The note's next due date AFTER this settlement (YYYY-MM-DD). */
  nextDueDate: string | null;
}

/**
 * The `payment.received` payload for an ACH settlement — the SAME key shape
 * the other note emit paths publish (routes-notes buildNotePaymentEventData,
 * portal buildBorrowerPaymentEventData), so the receipt template's fields
 * resolve identically whichever rail collected the money, and the template
 * contract test can derive this path's keys from the real builder.
 */
export function buildAchPaymentReceivedEventData(
  p: Parameters<PaymentReceivedEmitter>[0],
  ctx: AchPaymentReceivedContext,
): Record<string, any> {
  const daysLate = p.dueDate
    ? Math.max(0, Math.floor((p.paymentDate.getTime() - p.dueDate.getTime()) / DAY_MS))
    : null;
  // A debit that closes the note settles the installment whatever its size:
  // the last one is capped at what is left.
  const settled =
    p.scheduledPaymentCents === null
      ? null
      : (p.installmentSettled ?? p.amountCents >= p.scheduledPaymentCents) || p.remainingBalanceCents <= 0;
  return {
    source: "ach_autopay",
    noteId: p.noteId,
    paymentId: p.paymentId,
    amountCents: p.amountCents,
    amount: p.amountCents / 100,
    principalCents: p.principalCents,
    interestCents: p.interestCents,
    lateFeeCents: p.lateFeeCents,
    scheduledPaymentCents: p.scheduledPaymentCents,
    isFullPayment: settled,
    isPartial: settled === null ? null : !settled,
    paymentMethod: "ach",
    paymentDate: p.paymentDate.toISOString(),
    dueDate: p.dueDate ? p.dueDate.toISOString() : null,
    daysLate,
    remainingBalanceCents: p.remainingBalanceCents,
    remainingPrincipal: p.remainingBalanceCents / 100,
    isPaidOff: p.remainingBalanceCents <= 0,
    // Receipt-template fields (tpl_note_payment_received_receipt) — always
    // keys, real-or-null, same rule as the other two note paths.
    borrowerName: ctx.borrowerName,
    borrowerEmail: ctx.borrowerEmail,
    periodLabel: periodLabelForDueDate(p.dueDate),
    nextAmount:
      p.scheduledPaymentCents !== null && p.remainingBalanceCents > 0
        ? p.scheduledPaymentCents / 100
        : null,
    nextDueDate: p.remainingBalanceCents > 0 ? ctx.nextDueDate : null,
    onTimeStreak: ctx.onTimeStreak,
    orgName: ctx.orgName,
  };
}

/**
 * Resolve the receipt context for a settled ACH payment: the borrower (via
 * the note's borrowerId → leads), the org name, the post-settlement next due
 * date (re-read from the note — settlement advanced it), and the on-time
 * streak counted from the ledger. Best-effort: any failure yields all-null
 * context (blank renders) — the durable emit itself must still happen.
 */
async function resolveAchPaymentReceivedContext(
  p: Parameters<PaymentReceivedEmitter>[0],
): Promise<AchPaymentReceivedContext> {
  const empty: AchPaymentReceivedContext = {
    borrowerName: null,
    borrowerEmail: null,
    orgName: null,
    onTimeStreak: null,
    nextDueDate: null,
  };
  try {
    const [note] = await db
      .select({
        borrowerId: notes.borrowerId,
        gracePeriodDays: notes.gracePeriodDays,
        nextPaymentDate: notes.nextPaymentDate,
      })
      .from(notes)
      .where(and(eq(notes.id, p.noteId), eq(notes.organizationId, p.organizationId), liveNote()))
      .limit(1);
    if (!note) return empty;
    let borrowerName: string | null = null;
    let borrowerEmail: string | null = null;
    if (note.borrowerId != null) {
      const [lead] = await db
        .select({ firstName: leads.firstName, lastName: leads.lastName, email: leads.email })
        .from(leads)
        .where(and(eq(leads.id, note.borrowerId), eq(leads.organizationId, p.organizationId)))
        .limit(1);
      borrowerName = lead
        ? `${lead.firstName} ${lead.lastName}`.trim() || null
        : null;
      borrowerEmail = lead?.email ?? null;
    }
    const [org] = await db
      .select({ name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, p.organizationId))
      .limit(1);
    const streak = await countConsecutiveOnTimePayments(
      p.organizationId,
      p.noteId,
      note.gracePeriodDays ?? 0,
    );
    return {
      borrowerName,
      borrowerEmail,
      orgName: org?.name ?? null,
      onTimeStreak: streak,
      nextDueDate: note.nextPaymentDate
        ? note.nextPaymentDate.toISOString().slice(0, 10)
        : null,
    };
  } catch {
    return empty;
  }
}

/**
 * The live `payment.received` hand-off. Same data shape the card path
 * publishes, so a workflow condition written against a portal card payment
 * matches an ACH autopay payment unchanged. Durable (`emitDurablePaymentEvent`)
 * and idempotent per payment id; a failure throws so the attempt is retried.
 */
export const liveEmitPaymentReceived: PaymentReceivedEmitter = async (p) => {
  const ctx = await resolveAchPaymentReceivedContext(p);
  // Durable and idempotent per payment (DEFECT-0114). Failures propagate: the
  // attempt stays in flight and the next reconciliation pass retries.
  await emitDurablePaymentEvent(
    "payment.received",
    p.organizationId,
    p.paymentId,
    buildAchPaymentReceivedEventData(p, ctx),
    { dedupeKey: `ach:payment.received:${p.paymentId}` },
  );
};

/** The production dependency bundle. */
export function liveAchAutopayDeps(): AchAutopayDeps {
  return {
    store: dbAchAutopayStore,
    processor: stripeAchProcessor,
    emitPaymentReceived: liveEmitPaymentReceived,
    tellLender: async (notice) => {
      const { notifyLenderOfFailedDebit } = await import("./connectDisputes");
      await notifyLenderOfFailedDebit(notice);
    },
    tellLenderNotRecorded: async ({ organizationId, accountId, noteId, paymentIntentId, amountCents }) => {
      const { tellLenderPaymentNotRecorded } = await import("./lenderStripeNotices");
      const told = await tellLenderPaymentNotRecorded({
        organizationId,
        accountId,
        sessionId: paymentIntentId,
        amountCents,
        paidFor: { kind: "note", noteId },
        reason: "autopay_note_gone",
      });
      if (!told) throw new Error(`The lender could not be told about debit ${paymentIntentId}`);
    },
    tellLenderAutopayStopped: async (organizationId, accountId) => {
      const { tellLenderAutopayStopped } = await import("./lenderStripeNotices");
      await tellLenderAutopayStopped(organizationId, accountId);
    },
    isSimulated: () => isCategorySimulated("stripe"),
    now: () => clock.now(),
  };
}

export interface AchAutopayCycleResult {
  submit: SubmitCycleResult;
  reconcile: ReconcileResult;
}

/** One full autopay cycle: submit what's due, then reconcile what's in flight. */
export async function runAchAutopayCycle(
  deps: AchAutopayDeps = liveAchAutopayDeps(),
): Promise<AchAutopayCycleResult> {
  const submit = await submitDueDebits(deps);
  const reconcile = await reconcileInFlightDebits(deps);
  return { submit, reconcile };
}
