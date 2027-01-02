/**
 * Finance agent — BORROWER dunning (Wave C, agent C2).
 *
 * ⚠️ NAMING: "dunning" here means a BORROWER is late on a seller-financed note
 * the RangeMeridian customer holds. `server/services/dunning.ts` is a DIFFERENT,
 * founder-only system (a RangeMeridian customer's subscription card failed). Never
 * cross-wire the two.
 *
 * Before this wave the borrower ladder tracked stages, wrote reminder rows and
 * emitted events — and nothing actually reached the borrower. Three concrete
 * defects, all fixed here:
 *
 *   1. `runFinanceAgentJob` enumerated orgs with `getOrganizationsInDunning()`
 *      — the SUBSCRIPTION dunning list. A healthy customer's late borrowers
 *      were never swept at all. Now: orgs that actually hold active notes.
 *   2. `processReminders` called the comms rail, IGNORED `result.success`, and
 *      marked the row `sent` regardless — the exact "recorded as sent but never
 *      sent" family Wave A removed. Now: `sent` is written only alongside the
 *      rail that accepted it (see storage recordReminderOutcome, which throws
 *      without an `acceptedBy`).
 *   3. `sendManualReminder` inserted a row with `status: "sent"` and never
 *      touched a rail at all. Now it dispatches through the same chokepoint.
 *
 * Gates honoured on every send, in order (none of them bypassed):
 *   Pax controls (paxControls.getPaxControls — the one reader, pause folded
 *   in, fail-closed)
 *     → the approval kernel: a rung nobody tapped is PARKED as a
 *       pending_actions row (`send_borrower_reminder`, origin
 *       "finance_ladder") and the reminder row reads awaiting_approval
 *       (AUTONOMY_SPEC.md §4.4/§4.5; founder decision 2026-09-02 #3:
 *       prepare only, every rung waits for a tap, at every stance — there
 *       is no level that dispatches unattended)
 *     → daily send envelope (checkSendRateLimit)
 *     → communicationsService.sendToLead, which itself applies TCPA consent,
 *       the contact-frequency cap, per-channel consent, and for SMS the
 *       sendOrgSMS chokepoint (consent → recipient-local quiet hours → DNC →
 *       frequency). Email goes out with `purpose: 'counterparty'`, so the org's
 *       own connected identity is REQUIRED and there is no platform fallback
 *       (founder decision 2026-07-17).
 *
 * Staging (ensureLadderRung) reads the same controls: nothing is prepared
 * while the org is paused (`pax_paused`) or while its borrowerReminders
 * switch is off (`pax_off`). The 31+-day default-candidate alert is NOT
 * gated — it is an alert about the customer's own money, not a message to
 * the borrower.
 */

import { and, desc, eq } from "drizzle-orm";
import { storage, db } from "../storage";
import { usageMeteringService } from "./credits";
import {
  paymentReminders,
  type Note,
  type Lead,
  type InsertPaymentReminder,
  type InsertSystemAlert,
} from "@shared/schema";
import { logActivity } from "./systemActivityLogger";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { toolRefusal, toolFailure } from "@shared/refusal/plainRefusal";
import { getPaxControls, paxControlsRefusalMessage, type PaxControlsState } from "./paxControls";
import { proposePendingAction } from "./approvalKernel";
import { recordPaxEffect } from "./paxReceipts";
import { PAX_LABELS } from "@shared/pax-glossary";
import { checkSendRateLimit, recordAutonomousSend } from "./autonomyGuardrails";
import { getIdentityForSend } from "./orgEmailIdentity";
import { readIntegrationCredentials } from "./integrationCredentials";
import { lenderServicingPhase } from "./borrower/servicingPhase";
import { noteIdsWithDebitClearing } from "./notes/clearingDebits";
import { borrowerAmountDueNow } from "./borrower/portalView";
import {
  buildBorrowerLetter,
  buildBorrowerNotice,
  buildBorrowerSmsText,
  PHYSICAL_MAIL_STATUS,
  type BorrowerNoticeInput,
  type BorrowerNoticeStage,
} from "./borrowerNotices";
import { clock } from "../utils/clock";
import { orgToday } from "../utils/orgToday";

export type DelinquencyStatus =
  | "current"
  | "early_delinquent"
  | "delinquent"
  | "seriously_delinquent"
  | "default_candidate";

export type ReminderType = "upcoming" | "due" | "late" | "final_warning" | "demand_letter";

const DELINQUENCY_THRESHOLDS = {
  earlyDelinquent: { min: 1, max: 5 },
  delinquent: { min: 6, max: 15 },
  seriouslyDelinquent: { min: 16, max: 30 },
  defaultCandidate: { min: 31, max: Infinity },
};

const REMINDER_SCHEDULE = {
  upcoming: -3,
  due: 0,
  late: 5,
  final_warning: 15,
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Reminder-row status vocabulary. Only `sent` claims a rail accepted the
 * message; everything else says, in `failure_reason`, why it did not go.
 *
 *   scheduled          created by the ladder, dispatch not yet attempted
 *   queued             attempted; rail unavailable for a reason that may clear
 *                      (no connected identity, warmup/daily envelope, frequency
 *                      cap, Pax pause) — retried inside a bounded window
 *   awaiting_approval  prepared and parked in the approval kernel; needs a
 *                      human tap (every rung, at every stance)
 *   blocked            refused by a compliance gate (consent / DNC / opt-out)
 *   unavailable        cannot be delivered for this period (no contact info,
 *                      recipient suppressed)
 *   document_ready     letter artifact generated; physical mail is not wired,
 *                      so nothing was mailed and nothing claims it was
 *   sent               a rail accepted it
 */
// Defined in the dependency-free reminderOutcome module so the storage layer's
// dispatch sweep and the outcome readers share the one vocabulary.
import { REMINDER_STATUS } from "./reminderOutcome";
export { REMINDER_STATUS };

export type ReminderChannel = "email" | "sms" | "letter";

export interface LadderRung {
  stage: BorrowerNoticeStage;
  /** Days relative to the period's due date. Negative = before due. */
  offsetDays: number;
  channel: ReminderChannel;
  /** The last rung. Nothing automated follows it for this period. */
  terminal?: boolean;
}

/**
 * The borrower reminder ladder. BOUNDED BY CONSTRUCTION: five rungs, one row
 * per (note, stage, period), and `demand_letter` is terminal — after day 30 the
 * machine stops contacting the borrower and the note sits in the founder's
 * default-candidate alert. There is no rung that repeats, so the ladder cannot
 * nag forever.
 *
 * Missed rungs are deliberately NOT backfilled: a note first seen at day 20
 * gets the day-15 rung only, not a burst of four notices.
 */
export const BORROWER_LADDER: readonly LadderRung[] = [
  { stage: "upcoming", offsetDays: -3, channel: "email" },
  { stage: "due", offsetDays: 0, channel: "email" },
  { stage: "late", offsetDays: 5, channel: "email" },
  { stage: "final_warning", offsetDays: 15, channel: "email" },
  { stage: "demand_letter", offsetDays: 30, channel: "letter", terminal: true },
];

/** How long a `queued` reminder stays retryable before a human must act. */
export const REMINDER_RETRY_WINDOW_DAYS = 14;

/** Midnight UTC of the given instant — the stable basis for the period key. */
export function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Whole days from the period due date to `now`. Signed: -3 means "due in three
 * days", +5 means "five days past due".
 */
export function daysRelativeToDue(dueDate: Date, now: Date = clock.now()): number {
  return Math.floor((utcMidnight(now).getTime() - utcMidnight(dueDate).getTime()) / DAY_MS);
}

/**
 * The rung this note is on right now, or null when it is too early for any.
 * Past the terminal rung's offset the answer stays the terminal rung, and
 * idempotency ensures it is only ever created once for the period.
 */
export function currentLadderRung(relativeDays: number): LadderRung | null {
  let match: LadderRung | null = null;
  for (const rung of BORROWER_LADDER) {
    if (relativeDays >= rung.offsetDays) match = rung;
  }
  return match;
}

/**
 * Idempotency key for one rung of one period: `note:<id>:<stage>:<YYYY-MM-DD>`
 * where the date is the period's due date. Stored implicitly — `scheduledFor`
 * is derived as `periodDue + offsetDays` at UTC midnight, so the repo can look
 * the row up on (noteId, type, scheduledFor window) with no new column and no
 * migration. Exported so tests and surfaces can name the key.
 */
export function reminderIdempotencyKey(
  noteId: number,
  stage: BorrowerNoticeStage,
  periodDueDate: Date,
): string {
  return `note:${noteId}:${stage}:${utcMidnight(periodDueDate).toISOString().slice(0, 10)}`;
}

/** The exact instant a rung fires: period due date + offset, UTC midnight. */
export function rungScheduledFor(periodDueDate: Date, offsetDays: number): Date {
  return new Date(utcMidnight(periodDueDate).getTime() + offsetDays * DAY_MS);
}

/** The stages that say the borrower is behind. */
const PAST_DUE_STAGES: readonly string[] = ["late", "final_warning", "demand_letter"];
const NO_LENDER_NAME_WHY = "The lender's name could not be read, and a borrower notice must name the creditor";

const DEBIT_CLEARING_WHY = "The borrower's autopay debit for this note is still clearing, so their payment is on its way";
const DEBIT_CLEARING_UNLOCK = "If the bank returns the debit, we'll tell you and you can send it then";

export class FinanceAgentService {
  calculateDaysDelinquent(nextPaymentDate: Date | null): number {
    if (!nextPaymentDate) return 0;
    const now = clock.now();
    const diffTime = now.getTime() - nextPaymentDate.getTime();
    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    return Math.max(0, diffDays);
  }

  getDelinquencyStatus(daysDelinquent: number): DelinquencyStatus {
    if (daysDelinquent <= 0) return "current";
    if (daysDelinquent <= DELINQUENCY_THRESHOLDS.earlyDelinquent.max) return "early_delinquent";
    if (daysDelinquent <= DELINQUENCY_THRESHOLDS.delinquent.max) return "delinquent";
    if (daysDelinquent <= DELINQUENCY_THRESHOLDS.seriouslyDelinquent.max) return "seriously_delinquent";
    return "default_candidate";
  }

  async detectDelinquency(note: Note): Promise<{
    daysDelinquent: number;
    status: DelinquencyStatus;
    statusChanged: boolean;
  }> {
    const daysDelinquent = this.calculateDaysDelinquent(note.nextPaymentDate);
    const newStatus = this.getDelinquencyStatus(daysDelinquent);
    const oldStatus = (note.delinquencyStatus as DelinquencyStatus) || "current";
    const statusChanged = newStatus !== oldStatus;

    if (statusChanged || daysDelinquent !== (note.daysDelinquent || 0)) {
      await storage.updateNote(note.id, {
        daysDelinquent,
        delinquencyStatus: newStatus,
      }, note.organizationId);
    }

    return { daysDelinquent, status: newStatus, statusChanged };
  }

  /**
   * The text of one notice, worked out from what is owed right now.
   *
   * The ONE place a borrower notice gets its words: the ladder when it prepares
   * a rung, the dispatcher when it sends one, and a hand-sent notice. The amount
   * is the borrower portal's own, so the notice, the portal and the payment link
   * ask for the same money: part payments come off, every missed payment and
   * any late fee is in.
   *
   * `{ dropped }` when there is nothing to ask for: nothing is owed, or a
   * past-due notice would go to a borrower who is not behind.
   */
  private async writeNotice(
    note: Note,
    borrower: Lead | null,
    stage: BorrowerNoticeStage,
    channel: string,
    relativeDays: number,
    lenderName: string,
  ): Promise<{ text: string; filename: string | null } | { dropped: string }> {
    const { amountDue, lateFeesOwedCents } = await borrowerAmountDueNow(note);
    const totalCents = amountDue.catchUp?.amountCents ?? amountDue.paymentCents;
    if (totalCents <= 0) return { dropped: "The borrower owes nothing on this note right now" };
    if (PAST_DUE_STAGES.includes(stage) && relativeDays <= 0) {
      return { dropped: "The borrower isn't behind on this note, so a past-due notice would be wrong" };
    }

    const name = borrower
      ? [borrower.firstName, borrower.lastName].filter(Boolean).join(" ").trim()
      : "";
    const input: BorrowerNoticeInput = {
      borrowerName: name.length > 0 ? name : null,
      amountDue: {
        paymentsCents: totalCents - lateFeesOwedCents,
        lateFeesCents: lateFeesOwedCents,
        several: amountDue.catchUp !== null,
        partPaid: amountDue.alreadyPaidCents > 0,
      },
      currentBalance: note.currentBalance ?? null,
      dueDate: note.nextPaymentDate ?? null,
      daysLate: Math.max(0, relativeDays),
      lenderName,
      portalUrl: this.borrowerPortalUrl(note),
      noteReference: `Note #${note.id}`,
    };
    if (channel === "sms") return { text: buildBorrowerSmsText(stage, input).text, filename: null };
    if (channel === "letter") {
      const letter = buildBorrowerLetter(stage, input, await orgToday(note.organizationId));
      return { text: letter.letterText, filename: letter.filename };
    }
    return { text: buildBorrowerNotice(stage, input).text, filename: null };
  }

  /**
   * Borrower payment-portal link, or null. Built only when the note actually
   * carries an access token AND a public app URL is configured — a notice must
   * never point a late borrower at a broken link.
   */
  private borrowerPortalUrl(note: Note): string | null {
    if (!note.accessToken) return null;
    const base = (process.env.PUBLIC_APP_URL || process.env.APP_URL || "").trim().replace(/\/+$/, "");
    if (base.length === 0) return null;
    return `${base}/portal/${note.accessToken}`;
  }

  private async lenderNameFor(orgId: number): Promise<string | null> {
    try {
      const org = await storage.getOrganization(orgId);
      const name = (org?.name ?? "").trim();
      return name.length > 0 ? name : null;
    } catch {
      return null;
    }
  }

  /**
   * Create the ONE reminder row this note currently owes, if it does not
   * already exist.
   *
   * Idempotent by (note, stage, period): the row's `scheduledFor` is
   * `periodDue + rung.offsetDays` at UTC midnight, so a re-run finds the
   * existing row and creates nothing. Any status counts as a hit — a rung that
   * was blocked or marked unavailable is not resurrected.
   *
   * Never backfills skipped rungs, and stops permanently after the terminal
   * rung: the ladder terminates.
   *
   * Pax controls (spec §4.4, "Borrower ladder STAGING"): nothing is prepared
   * while the org is paused (`pax_paused`) or while its borrowerReminders
   * switch is off (`pax_off`). `controls` may be handed in by a caller that
   * already read them this tick (processOrganizationNotes reads once per
   * org); absent, the rung reads them itself — the gate is here either way.
   */
  async ensureLadderRung(
    note: Note,
    borrower: Lead | null,
    now: Date = clock.now(),
    controls?: PaxControlsState,
  ): Promise<{
    created: boolean;
    stage?: BorrowerNoticeStage;
    idempotencyKey?: string;
    reason?: string;
  }> {
    if (note.status !== "active") return { created: false, reason: "note is not active" };
    if (!note.nextPaymentDate) return { created: false, reason: "note has no next payment date" };

    const periodDue = note.nextPaymentDate;
    const relativeDays = daysRelativeToDue(periodDue, now);
    const rung = currentLadderRung(relativeDays);
    if (!rung) return { created: false, reason: "too early for the first rung" };

    const scheduledFor = rungScheduledFor(periodDue, rung.offsetDays);
    const idempotencyKey = reminderIdempotencyKey(note.id, rung.stage, periodDue);

    const existing = await storage.findLadderReminder(
      note.id,
      rung.stage,
      scheduledFor,
      new Date(scheduledFor.getTime() + DAY_MS),
    );
    if (existing) {
      return { created: false, stage: rung.stage, idempotencyKey, reason: "already exists" };
    }

    // ── Pax controls: the one reader (pause folded in; fails closed) ──────
    const state = controls ?? await getPaxControls(note.organizationId);
    if (state.paused) {
      return { created: false, stage: rung.stage, idempotencyKey, reason: "pax_paused" };
    }
    if (!state.borrowerReminders) {
      return { created: false, stage: rung.stage, idempotencyKey, reason: "pax_off" };
    }

    const lenderName = await this.lenderNameFor(note.organizationId);
    // A notice must name the creditor (bar (f) N-G9). With no readable lender
    // name nothing is prepared this tick; the rung is not marked, so a later
    // tick that can read the name prepares it.
    if (lenderName === null) {
      logger.warn("[FinanceAgent] Borrower reminder not prepared: lender name unreadable", {
        metadata: { __pii_safe: true, organizationId: note.organizationId, noteId: note.id, stage: rung.stage },
      });
      return { created: false, stage: rung.stage, idempotencyKey, reason: "lender_name_unknown" };
    }
    const channel = this.channelForRung(rung, borrower);
    const notice = await this.writeNotice(note, borrower, rung.stage, channel, relativeDays, lenderName);
    if ("dropped" in notice) {
      return { created: false, stage: rung.stage, idempotencyKey, reason: "nothing_owed" };
    }

    const reminder: InsertPaymentReminder = {
      organizationId: note.organizationId,
      noteId: note.id,
      borrowerId: borrower?.id ?? null,
      type: rung.stage,
      scheduledFor,
      channel,
      content: notice.text,
      status: REMINDER_STATUS.scheduled,
    };

    const created = await storage.createPaymentReminder(reminder);
    logger.info("[FinanceAgent] Borrower reminder queued by the ladder", {
      metadata: {
        __pii_safe: true,
        organizationId: note.organizationId,
        noteId: note.id,
        stage: rung.stage,
        channel,
        relativeDays,
        idempotencyKey,
        terminal: rung.terminal === true,
      },
    });

    // "What Pax did" (spec §4.7): a reminder was PREPARED — not sent. The
    // row says so; dispatch always waits for a tap.
    await recordPaxEffect({
      orgId: note.organizationId,
      actor: "rule",
      origin: "engine",
      engine: "borrower_staging",
      stance: state.checkFailed ? null : state.stance,
      action: "borrower_reminder_prepared",
      entityType: "payment_reminder",
      entityId: created.id,
      description: `Borrower reminder prepared (${rung.stage}, ${channel}) for note #${note.id} — waits for your tap`,
      after: { noteId: note.id, stage: rung.stage, channel, scheduledFor: scheduledFor.toISOString() },
      witnessed: false,
    });

    // Phone push (autonomy gap slice 7): the rung is ready and waits for the
    // lender's tap. ensureLadderRung is the single creation point for ladder
    // rows, and it is idempotent (the `existing` guard above returns before
    // here), so this fires once per note/rung/period. Org-scoped to the note's
    // org; best-effort (`pushOrgEvent` never throws). The body names the note
    // number only — no borrower name or amount on a lock screen.
    // Loaded lazily so this module's import graph (and every suite that mocks
    // its collaborators) is unchanged; the outer catch is belt-and-braces for a
    // failed module load — the reminder row above is already committed.
    try {
      const { pushOrgEvent } = await import("./orgPushFanout");
      await pushOrgEvent(note.organizationId, {
        family: "ladder_ready",
        about: { kind: "record", entityType: "note", entityId: note.id },
        title: "Borrower reminder ready for your tap",
        body: `A ${String(rung.stage).replace(/_/g, " ")} reminder for note #${note.id} is prepared and waits for your approval. Nothing has been sent.`,
        url: "/finance",
        tag: `ladder-${note.id}-${rung.stage}`,
      });
    } catch (err) {
      logger.warn("[FinanceAgent] ladder-ready push skipped", {
        metadata: { organizationId: note.organizationId, error: err instanceof Error ? err.message : String(err) },
      });
    }

    return { created: true, stage: rung.stage, idempotencyKey };
  }

  /**
   * Channel for a rung. The letter rung is always a document. Otherwise email
   * when the borrower has one, SMS when they only have a phone. When we have
   * neither the row is still created on `email` so the dispatch pass records an
   * honest `unavailable` with the reason, instead of the note silently going
   * uncontacted.
   */
  private channelForRung(rung: LadderRung, borrower: Lead | null): ReminderChannel {
    if (rung.channel === "letter") return "letter";
    if (borrower?.email) return "email";
    if (borrower?.phone) return "sms";
    return "email";
  }

  /**
   * Back-compat shim for the old name. Returns the number of rows created
   * (0 or 1) — the ladder creates at most one rung per tick.
   */
  async scheduleReminders(note: Note, borrower: Lead | null, controls?: PaxControlsState): Promise<number> {
    const result = await this.ensureLadderRung(note, borrower, clock.now(), controls);
    return result.created ? 1 : 0;
  }

  /**
   * Does this org have its OWN connected sending identity?
   *
   * Borrower mail is counterparty mail (founder decision 2026-07-17): it must
   * carry the customer's identity — their BYO SES integration or a verified
   * sending domain — never the platform @acreos.io sender. emailService remains
   * the ENFORCEMENT point (it refuses `purpose: 'counterparty'` without one);
   * this preflight exists only so the reminder row can record the honest,
   * specific reason ("connect your email") instead of a generic failure, and so
   * we don't burn a send attempt we know will be refused.
   *
   * Fails CLOSED: an unreadable identity state reports "no identity", which
   * queues the reminder rather than pretending it went out.
   */
  async hasConnectedSendingIdentity(orgId: number): Promise<boolean> {
    try {
      const [integration, identity] = await Promise.all([
        storage.getOrganizationIntegration(orgId, "aws_ses").catch(() => null),
        getIdentityForSend(orgId).catch(() => null),
      ]);
      // Read the same way emailService resolves these credentials, and require
      // the same two fields it requires. The old check asked only whether an
      // envelope existed, so it answered "connected" for a row whose envelope
      // held neither key, and "not connected" for credentials stored in the
      // other shape.
      const ses = readIntegrationCredentials<{
        accessKeyId?: string;
        secretAccessKey?: string;
      }>(integration, orgId, "aws_ses identity check");
      // P9-2e: vault-first, mirroring emailService.getOrgCredentials — the
      // org's SES bag in the byok vault (channel 'ses', the vault name for
      // this legacy 'aws_ses' provider; JSON bag via sesCredential) counts
      // as connected on the same both-fields gate. The legacy leg stays
      // for rows the Stage-2 backfill has not migrated yet.
      const { readSesVaultBag } = await import("./providers/sesCredential");
      const vaultSes = await readSesVaultBag(orgId);
      const byoSes =
        !!vaultSes ||
        (!!integration?.isEnabled && !!ses?.accessKeyId && !!ses?.secretAccessKey);
      return byoSes || !!identity;
    } catch (error) {
      logger.warn("[FinanceAgent] Could not verify the org's sending identity — treating as absent", {
        metadata: { organizationId: orgId },
      });
      void error;
      return false;
    }
  }

  /**
   * Attempt delivery of ONE reminder row and write the honest outcome.
   *
   * Never returns without recording a status, and `sent` is only ever written
   * through recordReminderOutcome with the accepting rail — the storage layer
   * throws otherwise, so a "recorded as sent but never sent" regression cannot
   * be introduced here by accident.
   */
  async dispatchReminder(reminder: {
    id: number;
    organizationId: number;
    noteId: number;
    borrowerId: number | null;
    type: string;
    channel: string;
    content: string | null;
    /**
     * When the ladder scheduled this rung (period due date + rung offset).
     * Present for ladder rows; lets the dispatcher tell a notice written for
     * an earlier period from one that is still current (DEFECT-0103).
     */
    scheduledFor?: Date | string | null;
  }, options: {
    /**
     * Set ONLY by the human-initiated path (sendManualReminder — the "Send
     * reminder" button, or the approval kernel replaying a tapped
     * `send_borrower_reminder` ask). The tap IS the approval Gate 2 demands,
     * so that one gate is satisfied rather than bypassed. Every other gate
     * still applies.
     */
    humanApproved?: boolean;
  } = {}): Promise<{ status: string; reason?: string }> {
    const orgId = reminder.organizationId;

    const finish = async (status: string, reason?: string, acceptedBy?: string) => {
      await storage.recordReminderOutcome(
        reminder.id,
        {
          status: status as "sent" | "queued" | "unavailable" | "blocked" | "failed" | "cancelled",
          reason: reason ?? null,
          acceptedBy: acceptedBy ?? null,
        },
        orgId,
      );
      if (status !== REMINDER_STATUS.sent) {
        logger.info("[FinanceAgent] Borrower reminder NOT sent", {
          metadata: {
            __pii_safe: true,
            organizationId: orgId,
            reminderId: reminder.id,
            noteId: reminder.noteId,
            stage: reminder.type,
            channel: reminder.channel,
            status,
            reason,
          },
        });
      }
      return { status, reason };
    };

    const note = await storage.getNote(orgId, reminder.noteId);
    if (!note) {
      return finish(REMINDER_STATUS.failed, "Note not found");
    }
    if (note.status !== "active") {
      return finish(REMINDER_STATUS.cancelled, `Note is ${note.status} — no borrower contact sent`);
    }

    // ── Gate 0: is the notice still about an unpaid period? (DEFECT-0103) ──
    // A rung parked `awaiting_approval` and tapped after the borrower paid
    // used to go out with its original text — "your payment of $X due on D is
    // late" to someone who had paid. The rung's period is recoverable from its
    // row (scheduledFor − the rung's offset). When the note's schedule has
    // moved a full period past it, the notice is about money no longer owed.
    // The 20-day margin keeps a manual, off-ladder row (scheduledFor = the
    // moment it was written) from ever reading as "a later period".
    const rung = BORROWER_LADDER.find((r) => r.stage === reminder.type);
    if (rung && reminder.scheduledFor && note.nextPaymentDate) {
      const periodDue = utcMidnight(new Date(new Date(reminder.scheduledFor).getTime() - rung.offsetDays * DAY_MS));
      const scheduleMovedDays =
        (utcMidnight(new Date(note.nextPaymentDate)).getTime() - periodDue.getTime()) / DAY_MS;
      if (scheduleMovedDays >= 20) {
        return finish(
          REMINDER_STATUS.cancelled,
          `The borrower has paid the period this notice was written for (due ${periodDue.toISOString().slice(0, 10)}); the parked text is out of date and was not sent`,
        );
      }
    }

    // ── Gate 0b: is the payment already on its way? ─────────────────────────
    // An autopay debit can start after a notice was prepared, or while its
    // sender reads it. A prepared rung waits: if the debit settles Gate 0
    // drops it, and if it is returned it is offered again.
    if ((await noteIdsWithDebitClearing(orgId, reminder.noteId)).size > 0) {
      return finish(reminder.scheduledFor ? REMINDER_STATUS.queued : REMINDER_STATUS.cancelled, `${DEBIT_CLEARING_WHY}. ${DEBIT_CLEARING_UNLOCK}.`);
    }

    // ── Gate 0c: what is owed NOW ───────────────────────────────────────────
    // The notice was written when it was prepared. A part payment recorded
    // since changes what it asks for, and a late fee or another missed payment
    // adds to it, so the text is written again here and that is what goes out.
    const lenderName = await this.lenderNameFor(orgId);
    if (lenderName === null) {
      return finish(REMINDER_STATUS.queued, `${NO_LENDER_NAME_WHY}. Set the organization name in Settings and it will be tried again.`);
    }
    const recipient = reminder.borrowerId ? (await storage.getLead(orgId, reminder.borrowerId)) ?? null : null;
    const relativeDays = note.nextPaymentDate ? daysRelativeToDue(note.nextPaymentDate, await orgToday(orgId)) : 0;
    const notice = await this.writeNotice(
      note,
      recipient,
      reminder.type as BorrowerNoticeStage,
      reminder.channel,
      relativeDays,
      lenderName,
    );
    if ("dropped" in notice) {
      return finish(REMINDER_STATUS.cancelled, `${notice.dropped}. It was not sent.`);
    }
    if (notice.text !== reminder.content) {
      await storage.updatePaymentReminder(reminder.id, { content: notice.text }, orgId);
    }

    // ── Gate 1: Pax controls — pause folded in (fails closed) ───────────────
    // Unchanged by a tap: a paused org's rung stays `queued` with the
    // glossary refusal and is retried inside the bounded window.
    const controls = await getPaxControls(orgId);
    if (controls.paused) {
      return finish(REMINDER_STATUS.queued, paxControlsRefusalMessage(controls));
    }

    // ── Gate 2: the approval kernel ─────────────────────────────────────────
    // A borrower collection notice is a message to another person, and Pax
    // never sends what it wrote without a tap — at EVERY stance (founder
    // decision 2026-09-02 #3). A rung nobody tapped is parked as an ordinary
    // kernel row (`send_borrower_reminder`, origin "finance_ladder") with the
    // noteId and rung type frozen on it, so the tap replays through
    // sendManualReminder(noteId, orgId, type) and lands on THIS row. The
    // reminder row reads awaiting_approval until then.
    if (!options.humanApproved) {
      const ask = await proposePendingAction({
        organizationId: orgId,
        toolName: "send_borrower_reminder",
        args: { reminderId: reminder.id, noteId: reminder.noteId, type: reminder.type },
        origin: "finance_ladder",
        sourceRef: { noteId: reminder.noteId, borrowerId: reminder.borrowerId, reminderId: reminder.id },
      });
      await recordPaxEffect({
        orgId,
        actor: "rule",
        origin: "engine",
        engine: "borrower_dispatch",
        stance: controls.checkFailed ? null : controls.stance,
        action: "borrower_reminder_waiting",
        entityType: "payment_reminder",
        entityId: reminder.id,
        description: `Borrower reminder (${reminder.type}, ${reminder.channel}) for note #${reminder.noteId} — ${PAX_LABELS.queue.toLowerCase()}`,
        after: { pendingActionId: ask.id, noteId: reminder.noteId, stage: reminder.type, channel: reminder.channel },
        witnessed: false,
      });
      return finish(
        REMINDER_STATUS.awaitingApproval,
        `${PAX_LABELS.queue} — prepared, not sent.`,
      );
    }

    // ── Letter rung: document only, never claimed as mailed ─────────────────
    if (reminder.channel === "letter") {
      return finish(REMINDER_STATUS.documentReady, PHYSICAL_MAIL_STATUS.reason);
    }

    if (!reminder.borrowerId) {
      return finish(REMINDER_STATUS.unavailable, "No borrower is linked to this note");
    }

    const channel: "email" | "sms" = reminder.channel === "sms" ? "sms" : "email";

    // ── Gate 3: the org's own sending identity (counterparty mail) ──────────
    if (channel === "email" && !(await this.hasConnectedSendingIdentity(orgId))) {
      return finish(
        REMINDER_STATUS.queued,
        "No connected email identity for this organization. Borrower mail must come from your own address — connect your email or verify your sending domain (Settings → Connections). The notice stays queued and will send once you do.",
      );
    }

    // ── Gate 4: daily autonomous-send envelope ──────────────────────────────
    const rate = await checkSendRateLimit(orgId, channel);
    if (!rate.allowed) {
      return finish(REMINDER_STATUS.queued, rate.reason ?? "Daily autonomous send envelope reached");
    }

    const body = notice.text;

    // ── Gate 5: the comms chokepoint ────────────────────────────────────────
    // sendToLead applies TCPA consent, the contact-frequency cap and per-channel
    // consent, and for SMS routes through sendOrgSMS (consent → recipient-local
    // quiet hours → DNC → frequency). Email carries purpose:'counterparty'
    // inside, so the platform sender is not reachable from this path.
    const { communicationsService } = await import("./communications");
    const result = await communicationsService.sendToLead({
      organizationId: orgId,
      leadId: reminder.borrowerId,
      channel,
      subject: this.subjectForStage(reminder.type),
      message: body,
      // A borrower reminder services a note — not a solicitation
      // (DEFECT-0104). The SMS choke point verifies the destination is
      // this note's borrower of record.
      purpose: "servicing",
      noteId: reminder.noteId,
    });

    if (result.success) {
      await storage.updateNote(
        note.id,
        {
          lastReminderSentAt: clock.now(),
          reminderCount: (note.reminderCount || 0) + 1,
        },
        orgId,
      );
      await recordAutonomousSend(orgId, channel, reminder.borrowerId, body);
      return finish(REMINDER_STATUS.sent, undefined, result.channel || channel);
    }

    const error = result.error ?? "Rail did not accept the message";
    if (result.tcpaBlocked) {
      return finish(REMINDER_STATUS.blocked, error);
    }
    if (result.frequencyCapped) {
      return finish(REMINDER_STATUS.queued, error);
    }
    if (/suppress/i.test(error)) {
      return finish(REMINDER_STATUS.unavailable, error);
    }
    return finish(REMINDER_STATUS.queued, error);
  }

  private subjectForStage(stage: string): string {
    switch (stage) {
      case "upcoming":
        return "Payment reminder — coming due";
      case "due":
        return "Payment due today";
      case "late":
        return "Past due notice";
      case "final_warning":
        return "FINAL NOTICE — your account is seriously past due";
      case "demand_letter":
        return "NOTICE OF DEFAULT AND DEMAND FOR PAYMENT";
      default:
        return "Payment reminder";
    }
  }

  /**
   * Dispatch every reminder whose moment has arrived, plus `queued` rows still
   * inside the bounded retry window. Returns an honest breakdown — `sent` counts
   * only rail-accepted messages.
   */
  async dispatchDueReminders(limit = 50): Promise<{
    sent: number;
    queued: number;
    blocked: number;
    unavailable: number;
    awaitingApproval: number;
    documentReady: number;
    failed: number;
  }> {
    const tally = {
      sent: 0,
      queued: 0,
      blocked: 0,
      unavailable: 0,
      awaitingApproval: 0,
      documentReady: 0,
      failed: 0,
    };

    const due = await storage.getDispatchableReminders(limit, REMINDER_RETRY_WINDOW_DAYS);

    for (const reminder of due) {
      try {
        // After the 90-day wind-down (ruling 2026-09-29 #3, DEFECT-0106) a
        // reminder would send the borrower to a portal that refuses payment.
        // Block it with the reason; the borrower has been told to pay the
        // lender directly.
        const servicing = await lenderServicingPhase(reminder.organizationId);
        if (servicing.phase === "ended") {
          await storage.recordReminderOutcome(
            reminder.id,
            { status: REMINDER_STATUS.blocked, reason: "lender_servicing_ended: RangeMeridian no longer services this lender's loans" },
            reminder.organizationId,
          );
          tally.blocked++;
          continue;
        }
        const outcome = await this.dispatchReminder(reminder);
        switch (outcome.status) {
          case REMINDER_STATUS.sent:
            tally.sent++;
            break;
          case REMINDER_STATUS.queued:
            tally.queued++;
            break;
          case REMINDER_STATUS.blocked:
            tally.blocked++;
            break;
          case REMINDER_STATUS.unavailable:
            tally.unavailable++;
            break;
          case REMINDER_STATUS.awaitingApproval:
            tally.awaitingApproval++;
            break;
          case REMINDER_STATUS.documentReady:
            tally.documentReady++;
            break;
          default:
            tally.failed++;
        }
      } catch (error) {
        logger.error("[FinanceAgent] Dispatch threw — recording failure", error, {
          metadata: { reminderId: reminder.id, organizationId: reminder.organizationId },
        });
        await storage
          .recordReminderOutcome(
            reminder.id,
            {
              status: "failed",
              reason: error instanceof Error ? error.message : "Unknown dispatch error",
            },
            reminder.organizationId,
          )
          .catch(() => {});
        tally.failed++;
      }
    }

    return tally;
  }

  /**
   * @deprecated Kept for the old call shape. `sent` is now a real count of
   * rail-accepted messages; everything else lands in `failed`'s sibling
   * buckets, so prefer dispatchDueReminders() for the full breakdown.
   */
  async processReminders(): Promise<{ sent: number; failed: number }> {
    const tally = await this.dispatchDueReminders();
    return { sent: tally.sent, failed: tally.failed };
  }

  async updateDelinquencyStatus(note: Note): Promise<void> {
    const { daysDelinquent, status, statusChanged } = await this.detectDelinquency(note);

    if (status === "default_candidate" && statusChanged) {
      const alert: InsertSystemAlert = {
        type: "finance_delinquency",
        alertType: "revenue_at_risk",
        severity: "critical",
        title: `Default Candidate: Note #${note.id}`,
        message: `Note #${note.id} is ${daysDelinquent} days delinquent and is now a default candidate. Balance: $${Number(note.currentBalance || 0).toFixed(2)}. Immediate attention required.`,
        organizationId: note.organizationId,
        relatedEntityType: "note",
        relatedEntityId: note.id,
        status: "new",
        metadata: {
          daysDelinquent,
          currentBalance: note.currentBalance,
          borrowerId: note.borrowerId,
        },
      };

      await storage.createSystemAlert(alert);
      logger.info(`[FinanceAgent] Created default candidate alert for note ${note.id}`);
    }
  }

  async processOrganizationNotes(orgId: number): Promise<{
    processed: number;
    remindersScheduled: number;
    statusUpdates: number;
    errors: string[];
  }> {
    const errors: string[] = [];
    let processed = 0;
    let remindersScheduled = 0;
    let statusUpdates = 0;

    try {
      // One controls read per org per tick; handed to every rung below.
      const controls = await getPaxControls(orgId);
      const paymentOnItsWay = await noteIdsWithDebitClearing(orgId);
      const notesNeedingReminders = await storage.getNotesNeedingReminders(orgId);
      const delinquentNotes = await storage.getDelinquentNotes(orgId);
      
      const allNotes = new Map<number, Note>();
      for (const note of [...notesNeedingReminders, ...delinquentNotes]) {
        allNotes.set(note.id, note);
      }

      for (const note of Array.from(allNotes.values())) {
        // An autopay debit is paying this installment: the borrower isn't
        // late, so no reminder is prepared and no late status is written. If
        // it is returned, the next run picks the note up where it stands.
        if (paymentOnItsWay.has(note.id)) {
          processed++;
          continue;
        }
        try {
          let borrower: Lead | null = null;
          if (note.borrowerId) {
            borrower = await storage.getLead(orgId, note.borrowerId) || null;
          }

          const { statusChanged } = await this.detectDelinquency(note);
          if (statusChanged) {
            statusUpdates++;
            await this.updateDelinquencyStatus(note);
          }

          const scheduled = await this.scheduleReminders(note, borrower, controls);
          remindersScheduled += scheduled;

          processed++;
        } catch (error) {
          const errorMsg = `Error processing note ${note.id}: ${error instanceof Error ? error.message : "Unknown error"}`;
          errors.push(errorMsg);
          logger.error(`[FinanceAgent] ${errorMsg}`);
        }
      }
    } catch (error) {
      const errorMsg = `Error fetching notes for org ${orgId}: ${error instanceof Error ? error.message : "Unknown error"}`;
      errors.push(errorMsg);
      logger.error(`[FinanceAgent] ${errorMsg}`);
    }

    return { processed, remindersScheduled, statusUpdates, errors };
  }

  async runFinanceAgentJob(): Promise<{
    orgsProcessed: number;
    totalNotes: number;
    remindersSent: number;
    remindersScheduled: number;
    errors: string[];
  }> {
    // Driven by the already-registered `finance_agent` scheduled tick
    // (server/jobs/runScheduledJobs.ts → startFinanceAgentJob, self-rescheduling
    // every 30m under a Postgres job lock). The ladder body lives in
    // server/jobs/borrowerDunningLadder.ts; it is imported dynamically so the
    // job module can import this service statically without a cycle.
    const { runBorrowerDunningLadder } = await import("../jobs/borrowerDunningLadder");
    return runBorrowerDunningLadder();
  }

  /**
   * The newest reminder row for this note and rung that the ladder parked
   * awaiting a tap (Gate 2), or null. Org-scoped; a tap on a note in another
   * org can never dispatch this org's row.
   */
  private async findParkedReminder(
    orgId: number,
    noteId: number,
    type: ReminderType,
  ): Promise<{ id: number; borrowerId: number | null; type: string; channel: string; content: string | null; scheduledFor: Date } | null> {
    const rows = await db
      .select({
        id: paymentReminders.id,
        borrowerId: paymentReminders.borrowerId,
        type: paymentReminders.type,
        channel: paymentReminders.channel,
        content: paymentReminders.content,
        scheduledFor: paymentReminders.scheduledFor,
      })
      .from(paymentReminders)
      .where(
        and(
          eq(paymentReminders.organizationId, orgId),
          eq(paymentReminders.noteId, noteId),
          eq(paymentReminders.type, type),
          eq(paymentReminders.status, REMINDER_STATUS.awaitingApproval),
        ),
      )
      .orderBy(desc(paymentReminders.createdAt))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * Human-initiated reminder (the "Send reminder" / "Escalate" buttons).
   *
   * This used to insert a row with `status: "sent"` and never touch a rail —
   * the borrower was told nothing while the UI reported success. Now it creates
   * the row and dispatches it through the SAME chokepoint and the SAME gates as
   * the automated ladder, then returns the real outcome. `success` means the row
   * exists and was acted on; `status`/`deliveryNote` say whether a rail actually
   * accepted it, so callers can stop saying "Reminder sent" when it wasn't.
   *
   * The human tap satisfies Gate 2 (the approval kernel), so the
   * awaiting-approval parking is skipped here — and only here. Two callers:
   * the "Send reminder" button (server/routes-finance.ts) and the kernel's
   * replay of a tapped `send_borrower_reminder` ask
   * (server/services/paxAskExecutors.ts → sendManualReminder(noteId, orgId,
   * type)). When the ladder already PREPARED this rung and parked it
   * awaiting_approval, the tap dispatches THAT row — one notice, one row —
   * rather than minting a second copy beside it.
   */
  async sendManualReminder(
    noteId: number,
    orgId: number,
    type: ReminderType = "due"
  ): Promise<{
    success: boolean;
    reminderId?: number;
    error?: string;
    status?: string;
    deliveryNote?: string;
    /** Present for the letter rung: the artifact to download. Nothing was mailed. */
    document?: { filename: string; text: string; delivered: false; reason: string };
  }> {
    try {
      const note = await storage.getNote(orgId, noteId);
      if (!note) {
        return toolRefusal({
          what: "That note could not be found",
          why: "It may have been deleted, or it is not on this account",
          unlock: "Open the note from Finance and try again",
        });
      }

      // Before every branch below, the letter included. A notice already
      // prepared keeps waiting for its tap.
      if ((await noteIdsWithDebitClearing(orgId, noteId)).size > 0) {
        return toolRefusal({ what: "This notice was not sent", why: DEBIT_CLEARING_WHY, unlock: DEBIT_CLEARING_UNLOCK });
      }

      let borrower: Lead | null = null;
      if (note.borrowerId) {
        borrower = await storage.getLead(orgId, note.borrowerId) || null;
      }

      const relativeDays = note.nextPaymentDate ? daysRelativeToDue(note.nextPaymentDate, await orgToday(orgId)) : 0;
      const lenderName = await this.lenderNameFor(orgId);
      // Refused before every branch below — the letter, the parked row and a
      // fresh notice alike: a notice must name the creditor (bar (f) N-G9).
      if (lenderName === null) {
        return toolRefusal({
          what: "This notice was not prepared",
          why: NO_LENDER_NAME_WHY,
          unlock: "Set the organization name in Settings, then try again",
        });
      }

      // A rung the ladder already prepared and parked for this tap. The
      // dispatcher writes its text again, or cancels it when nothing is owed.
      const parked = type === "demand_letter" ? null : await this.findParkedReminder(orgId, noteId, type);
      if (parked) {
        const outcome = await this.dispatchReminder(
          {
            id: parked.id,
            organizationId: orgId,
            noteId,
            borrowerId: parked.borrowerId,
            type: parked.type,
            channel: parked.channel,
            content: parked.content,
            scheduledFor: parked.scheduledFor,
          },
          { humanApproved: true },
        );
        return {
          success: true,
          reminderId: parked.id,
          status: outcome.status,
          deliveryNote:
            outcome.status === REMINDER_STATUS.sent
              ? undefined
              : outcome.reason ?? "The notice was not delivered.",
        };
      }

      const channel: ReminderChannel =
        type === "demand_letter" ? "letter" : borrower?.email ? "email" : borrower?.phone ? "sms" : "email";
      const notice = await this.writeNotice(note, borrower, type, channel, relativeDays, lenderName);
      if ("dropped" in notice) {
        return toolRefusal({
          what: "This notice was not sent",
          why: notice.dropped,
          unlock: "If a payment was recorded by mistake, correct it on the note and try again",
        });
      }

      // The letter rung produces a DOCUMENT. Physical mail is not wired, so we
      // hand back the artifact and record `document_ready` — never "sent".
      if (channel === "letter") {
        const created = await storage.createPaymentReminder({
          organizationId: orgId,
          noteId,
          borrowerId: borrower?.id ?? null,
          type,
          scheduledFor: clock.now(),
          channel: "letter",
          content: notice.text,
          status: REMINDER_STATUS.documentReady,
          failureReason: PHYSICAL_MAIL_STATUS.reason,
        });
        return {
          success: true,
          reminderId: created.id,
          status: REMINDER_STATUS.documentReady,
          deliveryNote: PHYSICAL_MAIL_STATUS.reason,
          document: {
            filename: notice.filename ?? `${type}-notice.txt`,
            text: notice.text,
            delivered: false,
            reason: PHYSICAL_MAIL_STATUS.reason,
          },
        };
      }

      const created = await storage.createPaymentReminder({
        organizationId: orgId,
        noteId,
        borrowerId: borrower?.id ?? null,
        type,
        scheduledFor: clock.now(),
        channel,
        content: notice.text,
        status: REMINDER_STATUS.scheduled,
      });

      const outcome = await this.dispatchReminder({
        id: created.id,
        organizationId: orgId,
        noteId,
        borrowerId: borrower?.id ?? null,
        type,
        channel,
        content: notice.text,
      }, { humanApproved: true });

      return {
        success: true,
        reminderId: created.id,
        status: outcome.status,
        deliveryNote:
          outcome.status === REMINDER_STATUS.sent
            ? undefined
            : outcome.reason ?? "The notice was not delivered.",
      };
    } catch (error) {
      // The raw exception is logged, never relayed: this text reaches the
      // lender through the Finance route and the Pax ask replay.
      logger.error("sendManualReminder failed", { noteId, orgId, error: error instanceof Error ? error.message : String(error) });
      return toolFailure("The reminder was not sent");
    }
  }
}

export const financeAgentService = new FinanceAgentService();
