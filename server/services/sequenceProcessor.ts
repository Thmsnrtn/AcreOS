import { storage, db } from "../storage";
import type { SequenceEnrollment, SequenceStep, CampaignSequence, Lead } from "@shared/schema";
import { campaignDeliveryEvents } from "@shared/schema";
import {
  checkTcpaConsentFromLead,
  canSendViaChannel,
  isWithinQuietHoursForLead,
} from "./tcpaCompliance";
import {
  frequencyGateForLead,
  describeFrequencySkip,
  recordContactTouch,
  type ContactChannel,
} from "./compliance/contactFrequency";
import crypto from "crypto";
import { salutationName } from "@shared/parcel/ownerName";
import { customerCopyToHtml, customerLetterToHtml, isHtmlCopy } from "@shared/outreach/plainTextHtml";
import { logger } from '../utils/logger';
import { getPaxControls, paxControlsRefusalMessage } from "./paxControls";
import { recordPaxEffect } from "./paxReceipts";
import { SCHEDULED_WORK_HOLD_MESSAGE } from "./orgOperating";
import { clock } from "../utils/clock";
import { isResponseActivityType } from "./leadResponse";
import { leadReplyToAddress } from "./leadReplyTo";
import { readEnrollmentPlace } from "../storage/sequenceEdits";

type EnrollmentWithDetails = SequenceEnrollment & { sequence: CampaignSequence; lead: Lead };

/**
 * Outcome of one attempted step send. `sendStep` used to return void, which
 * meant the caller logged "Sent message" and wrote a campaign_delivery_events
 * row with status "sent" even when the channel helper had bailed out (no
 * phone, quiet hours, TCPA block). A skipped send must never be recorded as
 * sent — this type is how the caller finds out what actually happened.
 */
export type StepSendStatus = "sent" | "skipped" | "deferred" | "failed";

/**
 * The delivery-timeline status a step is recorded under when the org's Pax
 * pause deferred it (AUTONOMY_SPEC.md §4.4 — `deferred_paused`, the reason
 * code UNATTENDED_PATHS carries for sequences). Distinct from a frequency or
 * quiet-hours deferral so the operator can see WHY the touch waited. The
 * StepSendResult the caller sees is still "deferred": the step is not
 * consumed, and the enrollment is rescheduled for the moment the pause lifts.
 */
const STEP_SKIP_DEFERRED_PAUSED = "deferred_paused" as const;
type StepSkipStatus = Exclude<StepSendStatus, "sent"> | typeof STEP_SKIP_DEFERRED_PAUSED;

export interface StepSendResult {
  status: StepSendStatus;
  reason?: string;
  /** When deferred, the earliest time the step should be retried. */
  retryAt?: Date;
}

const CHECK_INTERVAL_MS = 60 * 1000;
const JOB_LOCK_TTL_SECONDS = 55; // Slightly less than interval

/**
 * Floor on how soon a frequency-deferred step is retried. The cap's own
 * next-eligible time is normally hours or days out; this only guards against
 * a clock-skew value in the past turning the deferral into a hot retry loop.
 */
const MIN_DEFER_MS = 15 * 60 * 1000;

/**
 * How long one run may keep starting new enrollments. Shorter than the job
 * lock's TTL: a run that outlives its lock lets a second machine pick up the
 * same due rows and send every one of them twice. What is left stays due and
 * the next run takes it.
 */
const RUN_BUDGET_MS = 40 * 1000;

const LEAD_RESPONDED = "Lead responded";

// Instance identifier for job locking
const instanceId = crypto.randomUUID();

export class SequenceProcessorService {
  private isRunning = false;
  // P0 #3 — Sequence processor (lifecycle email/SMS/direct-mail cohort
  // builder) migrated to scheduleSelfRescheduling (Phase 3 Week 7-8). The
  // 60s setInterval was firing concurrent runs whenever a single
  // processEnrollments() exceeded 60s in production. The cancel function
  // returned by scheduleSelfRescheduling replaces clearInterval.
  private cancelFn: (() => void) | null = null;

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;
    logger.info("[sequence-processor] Starting sequence processor background job (self-rescheduling)");
    const { scheduleSelfRescheduling } = await import("../jobs/scheduler");
    this.cancelFn = scheduleSelfRescheduling({
      name: "sequence_processor",
      intervalMs: CHECK_INTERVAL_MS,
      run: () => this.runWithLock(),
    });
  }

  private async runWithLock() {
    const acquired = await storage.acquireJobLock('sequence_processor', instanceId, JOB_LOCK_TTL_SECONDS);
    if (!acquired) {
      logger.debug("[sequence-processor] Lock not acquired, skipping execution");
      return;
    }
    try {
      await this.processEnrollments();
    } finally {
      await storage.releaseJobLock('sequence_processor', instanceId);
    }
  }

  stop() {
    if (this.cancelFn) {
      this.cancelFn();
      this.cancelFn = null;
    }
    this.isRunning = false;
    logger.info("[sequence-processor] Stopped sequence processor");
  }

  async processEnrollments() {
    const JOB_TYPE = 'sequence_processor';
    
    try {
      await storage.setJobStatus(JOB_TYPE, 'running');
      
      const cursor = await storage.getJobCursor(JOB_TYPE);
      const lastProcessedId = cursor?.lastProcessedId || 0;
      
      const enrollmentsDue = await storage.getEnrollmentsDueForProcessing();
      
      const unprocessedEnrollments = enrollmentsDue.filter(e => e.id > lastProcessedId);
      
      if (unprocessedEnrollments.length === 0) {
        // Every due enrollment sits at or below the cursor a crashed run left
        // behind. Reset it here too, or those enrollments wait until some
        // higher id happens to come due.
        if (lastProcessedId > 0) await storage.updateJobCursor(JOB_TYPE, 0, 'idle');
        await storage.setJobStatus(JOB_TYPE, 'idle');
        return;
      }

      logger.info("[sequence-processor] Processing enrollments due", { metadata: { count: unprocessedEnrollments.length, skipped: enrollmentsDue.length - unprocessedEnrollments.length } });

      const startedAtMs = clock.nowMs();
      let maxProcessedId = lastProcessedId;
      for (const enrollment of unprocessedEnrollments) {
        if (clock.nowMs() - startedAtMs > RUN_BUDGET_MS) break;
        try {
          await this.processEnrollment(enrollment);
        } catch (enrollErr) {
          logger.error("[sequence-processor] Failed to process enrollment, marking as failed and continuing", enrollErr, { metadata: { enrollmentId: enrollment.id } });
          // Mark individual enrollment as failed so it isn't retried indefinitely
          try {
            await storage.updateSequenceEnrollment(enrollment.sequence.organizationId, enrollment.id, { status: "failed" });
          } catch { /* best effort */ }
        }
        maxProcessedId = Math.max(maxProcessedId, enrollment.id);
        await storage.updateJobCursor(JOB_TYPE, maxProcessedId, 'running');
      }

      // Reset the crash-resume cursor once the batch is drained. The cursor
      // exists so a crash mid-batch doesn't re-send the enrollments already
      // processed in THIS run; left at its high-water mark it also excluded
      // every lower-id enrollment from all FUTURE runs — including a step we
      // deliberately deferred (frequency cap) and promised to retry. Due-ness
      // is already bounded by nextStepScheduledAt, so resetting is safe.
      await storage.updateJobCursor(JOB_TYPE, 0, 'idle');
      await storage.setJobStatus(JOB_TYPE, 'idle');
    } catch (error) {
      logger.error("[sequence-processor] Error processing enrollments", error);
      await storage.setJobStatus(JOB_TYPE, 'failed');
    }
  }

  async processEnrollment(enrollment: EnrollmentWithDetails) {
    try {
      // The enrollment's own sequence (joined by getEnrollmentsDueForProcessing)
      // names the organization every step below runs within.
      const orgId = enrollment.sequence.organizationId;
      // The due list can be most of a minute old by now. Where the enrollment
      // stands is read again with the steps: an edit may have moved both, and a
      // person or a reply may have stopped it.
      const place = await readEnrollmentPlace(orgId, enrollment.id);
      if (place?.status !== "active") return;
      const tcpaCheck = checkTcpaConsentFromLead(enrollment.lead);
      if (tcpaCheck.blocked) {
        await storage.pauseEnrollment(orgId, enrollment.id, `TCPA blocked: ${tcpaCheck.reason}`);
        logger.info("[sequence-processor] Pausing enrollment", { metadata: { enrollmentId: enrollment.id, reason: tcpaCheck.reason } });
        return;
      }

      const nextStep = place.steps.find(s => s.stepNumber > place.currentStep);

      if (!nextStep) {
        await storage.completeEnrollment(orgId, enrollment.id);
        logger.info("[sequence-processor] Enrollment completed (no more steps)", { metadata: { enrollmentId: enrollment.id } });
        return;
      }

      const channelCheck = canSendViaChannel(enrollment.lead, nextStep.channel as 'email' | 'sms' | 'direct_mail');
      if (!channelCheck.allowed) {
        logger.info("[sequence-processor] Skipping step", { metadata: { stepNumber: nextStep.stepNumber, enrollmentId: enrollment.id, reason: channelCheck.reason } });
        
        await this.advancePast(orgId, enrollment, nextStep);
        return;
      }

      const shouldSend = await this.evaluateCondition(enrollment, nextStep);

      if (shouldSend) {
        // A step whose words cannot be filled for this lead waits for a person
        // instead of going out with a hole or literal braces in it.
        const unfillable = this.unfillableReason(nextStep, enrollment.lead);
        if (unfillable) {
          await storage.pauseEnrollment(orgId, enrollment.id, unfillable);
          logger.info("[sequence-processor] Pausing enrollment", { metadata: { enrollmentId: enrollment.id, reason: unfillable } });
          return;
        }

        const outcome = await this.sendStep(enrollment, nextStep);

        // DEFERRED (contact-frequency cap, quiet hours): the step is NOT
        // consumed. currentStep stays put and the enrollment is rescheduled
        // for the moment the refusal clears, so the drip resumes instead of
        // silently losing a touch. The reason is recorded, not swallowed.
        if (outcome.status === "deferred") {
          const retryAt = this.clampRetryAt(outcome.retryAt);
          await storage.updateSequenceEnrollment(orgId, enrollment.id, {
            nextStepScheduledAt: retryAt,
          });
          logger.info("[sequence-processor] Step deferred — will retry", {
            metadata: {
              enrollmentId: enrollment.id,
              stepNumber: nextStep.stepNumber,
              channel: nextStep.channel,
              reason: outcome.reason,
              retryAt: retryAt.toISOString(),
            },
          });
          return;
        }

        // FAILED (no connected identity, provider rejection): the step is not
        // consumed either. Advancing would walk the lead through the whole
        // sequence and mark it "completed" with nothing ever sent, and nobody
        // would be told. Pausing puts the reason where the customer can read
        // it, and Resume retries this same step.
        if (outcome.status === "failed") {
          await storage.pauseEnrollment(
            orgId,
            enrollment.id,
            `Step ${nextStep.stepNumber} did not send: ${outcome.reason ?? "the send failed"}`,
          );
          return;
        }

        await this.advancePast(orgId, enrollment, nextStep, outcome);
      } else {
        await this.advancePast(orgId, enrollment, nextStep);
      }
    } catch (error) {
      logger.error("[sequence-processor] Error processing enrollment", error, { metadata: { enrollmentId: enrollment.id } });
    }
  }

  /**
   * The step is dealt with: on to the one after it, or done. The steps are read
   * again, because sending takes seconds and a save in that time may have
   * renumbered them; the step just handled is found by its id. If that step was
   * removed, the save has already put the enrollment in its new place.
   */
  private async advancePast(orgId: number, enrollment: EnrollmentWithDetails, step: SequenceStep, outcome?: StepSendResult): Promise<void> {
    const place = await readEnrollmentPlace(orgId, enrollment.id);
    if (!place) return;
    const currentStep = place.steps.find((s) => s.id === step.id)?.stepNumber ?? place.currentStep;
    const furtherStep = place.steps.find((s) => s.stepNumber > currentStep);
    if (!furtherStep) {
      await storage.completeEnrollment(orgId, enrollment.id);
      logger.info("[sequence-processor] Enrollment completed", { metadata: { enrollmentId: enrollment.id } });
      return;
    }
    const nextStepScheduledAt = clock.now();
    nextStepScheduledAt.setDate(nextStepScheduledAt.getDate() + furtherStep.delayDays);
    await storage.updateSequenceEnrollment(orgId, enrollment.id, {
      currentStep,
      // Only stamp lastStepSentAt when something was ACTUALLY sent.
      // A skipped/failed step must not look like a delivered one.
      ...(outcome?.status === "sent" ? { lastStepSentAt: clock.now() } : {}),
      nextStepScheduledAt,
    });
    // An "if responded" step only runs for a lead who has replied, so what
    // follows it is subject to stop-on-reply again. (No outcome: it was passed
    // over, because there was no reply or the lead cannot be reached that way.)
    if (step.conditionType === "responded" && outcome) {
      await this.settleAfterReply(orgId, { ...enrollment, currentStep }, place.steps);
    }
  }

  async evaluateCondition(enrollment: EnrollmentWithDetails, step: SequenceStep): Promise<boolean> {
    switch (step.conditionType) {
      case "always":
        return true;

      case "no_response": {
        const hasResponded = await this.checkLeadResponded(
          enrollment.lead.id,
          enrollment.sequence.organizationId,
          step.conditionDays || 3
        );
        return !hasResponded;
      }

      // The step the customer wrote FOR a lead who replied: it sends when there
      // is a reply on file since the lead was enrolled, and is passed over when
      // there is none. (It used to pause and answer "no" on a reply and "no"
      // without one, so it could never send.)
      case "responded":
        return enrollment.enrolledAt
          ? this.leadRespondedSince(enrollment.lead.id, enrollment.sequence.organizationId, new Date(enrollment.enrolledAt))
          : this.checkLeadResponded(enrollment.lead.id, enrollment.sequence.organizationId, step.conditionDays || 3);

      default:
        return true;
    }
  }

  async checkLeadResponded(leadId: number, orgId: number, withinDays: number): Promise<boolean> {
    const cutoffDate = clock.now();
    cutoffDate.setDate(cutoffDate.getDate() - withinDays);
    return this.leadRespondedSince(leadId, orgId, cutoffDate);
  }

  private async leadRespondedSince(leadId: number, orgId: number, cutoffDate: Date): Promise<boolean> {
    try {
      const activities = await storage.getLeadActivities(orgId, leadId);
      const responseActivities = activities.filter(
        a => 
          isResponseActivityType(a.type) &&
          a.createdAt && new Date(a.createdAt) > cutoffDate
      );
      
      return responseActivities.length > 0;
    } catch (error) {
      logger.error("[sequence-processor] Error checking lead response", error);
      return false;
    }
  }

  /** Never let a bad/absent next-eligible time turn a deferral into a hot loop. */
  clampRetryAt(retryAt?: Date): Date {
    const floor = clock.nowMs() + MIN_DEFER_MS;
    if (!retryAt || Number.isNaN(retryAt.getTime()) || retryAt.getTime() < floor) {
      return new Date(floor);
    }
    return retryAt;
  }

  /**
   * Send one sequence step.
   *
   * GATE ORDER (never reordered, never bypassed):
   *   0. Pax controls (the one reader; pause folded in) — a paused org's step
   *      is DEFERRED as `deferred_paused`, never consumed; checked first
   *      because it is a customer's explicit "stop", and a stopped machine
   *      has no business evaluating consent for a send it will not make.
   *      The stance does NOT gate a sequence (rules the customer turned on
   *      run at either stance — stated on the Pax page); it is read here
   *      only so the receipt can say under what.
   *   1. TCPA consent / doNotContact  — canSendViaChannel
   *   2. Recipient-local quiet hours  — SMS only, DST-correct
   *   3. Contact-frequency cap        — the fatigue detector's `suppress`
   *      verdict, now enforced rather than merely reported
   * Frequency is only ever an ADDITIONAL refusal; it is reached only when the
   * gates above have already allowed the send.
   *
   * Returns what ACTUALLY happened. Only a "sent" outcome writes a
   * status:"sent" delivery event and a contact-touch row.
   */
  async sendStep(enrollment: EnrollmentWithDetails, step: SequenceStep): Promise<StepSendResult> {
    const lead = enrollment.lead;
    const channel = step.channel as ContactChannel;

    // ── Gate 0: Pax controls (pause folded in) ───────────────────────────
    // Sequences send unattended, so the one red button must hold here. A
    // paused step is DEFERRED: the caller keeps currentStep put and
    // reschedules for the pause expiry (or MIN_DEFER_MS out when the expiry
    // is unknown — including a failed read, which fails CLOSED). Recorded on
    // the delivery timeline as `deferred_paused` with the glossary reason —
    // deferred, never dropped: on resume the frequency cap and quiet hours
    // below still meter every deferred touch.
    const controls = await getPaxControls(enrollment.sequence.organizationId);
    if (controls.paused) {
      const reason = paxControlsRefusalMessage(controls);
      const retryAt = controls.pausedUntil ?? new Date(clock.nowMs() + MIN_DEFER_MS);
      logger.info("[sequence-processor] Step deferred — Pax is paused for this org", {
        metadata: {
          enrollmentId: enrollment.id,
          organizationId: enrollment.sequence.organizationId,
          leadId: lead.id,
          channel: step.channel,
          stepNumber: step.stepNumber,
          pausedUntil: controls.pausedUntil?.toISOString() ?? null,
          checkFailed: controls.checkFailed,
          retryAt: retryAt.toISOString(),
        },
      });
      await this.recordStepSkip(enrollment, step, reason, STEP_SKIP_DEFERRED_PAUSED);
      return { status: "deferred", reason, retryAt };
    }

    // The due list already leaves a read-only account out. This is the account
    // that went read-only after the list was read: the step is not used up, and
    // the list leaves it out from here until the account is back.
    if (controls.accountHold) {
      return { status: "deferred", reason: SCHEDULED_WORK_HOLD_MESSAGE[controls.accountHold] };
    }

    // ── Gate 1: consent ──────────────────────────────────────────────────
    const channelCheck = canSendViaChannel(lead, step.channel as 'email' | 'sms' | 'direct_mail');
    if (!channelCheck.allowed) {
      logger.warn("[sequence-processor] TCPA blocked channel", { metadata: { channel: step.channel, leadId: lead.id, reason: channelCheck.reason } });
      await this.recordStepSkip(enrollment, step, `TCPA: ${channelCheck.reason ?? "consent missing"}`);
      return { status: "skipped", reason: channelCheck.reason };
    }

    // ── Gate 2: quiet hours (SMS) ────────────────────────────────────────
    // Hoisted ahead of the frequency check so quiet hours keeps precedence:
    // a night-time send is deferred as a quiet-hours refusal, with its own
    // honest reason, exactly as before.
    if (step.channel === "sms") {
      const quiet = isWithinQuietHoursForLead(lead);
      if (quiet.blocked) {
        logger.info("[sequence-processor] SMS deferred — quiet hours", {
          metadata: { leadId: lead.id, zone: quiet.zone, reason: quiet.reason },
        });
        return { status: "deferred", reason: `quiet hours: ${quiet.reason ?? "recipient-local quiet hours"}` };
      }
    }

    // ── Gate 3: contact-frequency cap ────────────────────────────────────
    const orgId = lead.organizationId;
    if (orgId) {
      const frequency = await frequencyGateForLead(orgId, lead.id);
      if (!frequency.allowed) {
        const reason = describeFrequencySkip(frequency);
        logger.warn("[sequence-processor] Step deferred — contact-frequency cap", {
          metadata: {
            enrollmentId: enrollment.id,
            leadId: lead.id,
            channel: step.channel,
            stepNumber: step.stepNumber,
            reason,
          },
        });
        await this.recordStepSkip(enrollment, step, reason);
        return { status: "deferred", reason, retryAt: frequency.nextEligibleAt };
      }
    }

    const personalizedContent = this.personalizeContent(step.content, lead);
    const personalizedSubject = step.subject ? this.personalizeContent(step.subject, lead) : undefined;

    try {
      let result: StepSendResult;
      switch (step.channel) {
        case "email":
          result = await this.sendEmail(lead, personalizedSubject || "Follow-up", personalizedContent);
          break;

        case "sms":
          result = await this.sendSms(lead, personalizedContent);
          break;

        case "direct_mail":
          result = await this.sendDirectMail(lead, personalizedSubject || "Follow-up", personalizedContent);
          break;

        default:
          result = { status: "skipped", reason: `unknown channel "${step.channel}"` };
      }

      if (result.status !== "sent") {
        // Refuse-not-fabricate: no "Sent message" log, no status:"sent"
        // delivery row. The operator sees the real outcome and its reason.
        logger.info("[sequence-processor] Step not sent", {
          metadata: { channel: step.channel, leadId: lead.id, enrollmentId: enrollment.id, stepNumber: step.stepNumber, status: result.status, reason: result.reason },
        });
        if (result.status !== "deferred") {
          await this.recordStepSkip(enrollment, step, result.reason ?? result.status, result.status);
        }
        return result;
      }

      logger.info("[sequence-processor] Sent message", { metadata: { channel: step.channel, leadId: lead.id, enrollmentId: enrollment.id, stepNumber: step.stepNumber } });

      // "What Pax did" (spec §4.7): a rule the customer turned on sent a
      // message from their own connected account. Written only on a real
      // send; never throws into the send path.
      await recordPaxEffect({
        orgId: enrollment.sequence.organizationId,
        actor: "rule",
        origin: "engine",
        engine: "sequences",
        stance: controls.checkFailed ? null : controls.stance,
        action: "sequence_step_sent",
        entityType: "lead",
        entityId: lead.id,
        description: `${String(step.channel).toUpperCase()} sent — sequence "${enrollment.sequence.name}" step ${step.stepNumber}`,
        after: { channel: step.channel, stepNumber: step.stepNumber, sequenceId: enrollment.sequenceId },
        enrollmentId: enrollment.id,
        witnessed: false,
      });

      // Contact-frequency ledger. SMS records its own touch inside the send
      // choke point (sendOrgSMS), so recording it again here would
      // double-count one message; email and direct mail have no choke point
      // of their own, so the touch is recorded here — after a real send.
      if (orgId && step.channel !== "sms") {
        await recordContactTouch({
          organizationId: orgId,
          leadId: lead.id,
          channel,
          description: `${String(step.channel).toUpperCase()} sent (sequence step ${step.stepNumber})`,
          metadata: { enrollmentId: enrollment.id, stepNumber: step.stepNumber, source: "sequence" },
        });
      }

      // Track delivery event
      try {
        const campaignId = lead.sourceCampaignId || lead.campaignId;
        if (campaignId) {
          await db.insert(campaignDeliveryEvents).values({
            campaignId,
            leadId: lead.id,
            channel: step.channel,
            status: "sent",
            sentAt: clock.now(),
            statusUpdatedAt: clock.now(),
            metadata: { enrollmentId: enrollment.id, stepNumber: step.stepNumber },
          });
        }
      } catch (trackErr) {
        logger.warn("[sequence-processor] Failed to track delivery event", { metadata: { error: String(trackErr) } });
      }
      return result;
    } catch (error) {
      logger.error("[sequence-processor] Failed to send message", error, { metadata: { channel: step.channel, enrollmentId: enrollment.id } });
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Surface a non-send to the operator on the SAME timeline the sends appear
   * on (campaign delivery events), with the honest reason attached. Status is
   * "skipped"/"deferred"/"failed" — never "sent".
   */
  async recordStepSkip(
    enrollment: EnrollmentWithDetails,
    step: SequenceStep,
    reason: string,
    status: StepSkipStatus = "deferred",
  ): Promise<void> {
    try {
      const campaignId = enrollment.lead.sourceCampaignId || enrollment.lead.campaignId;
      if (!campaignId) return;
      await db.insert(campaignDeliveryEvents).values({
        campaignId,
        leadId: enrollment.lead.id,
        channel: step.channel,
        status,
        sentAt: null,
        statusUpdatedAt: clock.now(),
        metadata: {
          enrollmentId: enrollment.id,
          stepNumber: step.stepNumber,
          skipReason: reason,
        },
      });
    } catch (trackErr) {
      logger.warn("[sequence-processor] Failed to record step skip", { metadata: { error: String(trackErr) } });
    }
  }

  personalizeContent(content: string, lead: Lead): string {
    return content
      .replace(/\{\{firstName\}\}/g, salutationName(lead))
      .replace(/\{\{lastName\}\}/g, lead.lastName || "")
      .replace(/\{\{email\}\}/g, lead.email || "")
      .replace(/\{\{phone\}\}/g, lead.phone || "")
      .replace(/\{\{address\}\}/g, lead.address || "")
      // The PROPERTY's address. `lead.address` is where the owner gets mail.
      .replace(/\{\{propertyAddress\}\}/g, lead.propertyAddress || "")
      .replace(/\{\{city\}\}/g, lead.city || "")
      .replace(/\{\{state\}\}/g, lead.state || "");
  }

  /**
   * Why this step cannot be written for this lead, or null when it can. A
   * missing property address would read "your land at ." and a token sequences
   * do not fill would arrive as literal braces, on mail nobody can recall.
   */
  unfillableReason(step: SequenceStep, lead: Lead): string | null {
    const text = `${step.subject ?? ""}\n${step.content}`;
    if (text.includes("{{propertyAddress}}") && !lead.propertyAddress?.trim()) {
      return `Step ${step.stepNumber} uses {{propertyAddress}} and this lead has no property address. Add it to the lead, then resume.`;
    }
    const left = this.personalizeContent(text, lead).match(/\{\{[^{}]*\}\}/);
    return left
      ? `Step ${step.stepNumber} contains ${left[0]}, which RangeMeridian cannot fill. Edit the step, then resume.`
      : null;
  }

  async sendEmail(lead: Lead, subject: string, content: string): Promise<StepSendResult> {
    if (!lead.email) {
      logger.warn("[sequence-processor] Lead has no email address", { metadata: { leadId: lead.id } });
      return { status: "skipped", reason: "lead has no email address" };
    }

    const channelCheck = canSendViaChannel(lead, 'email');
    if (!channelCheck.allowed) {
      logger.warn("[sequence-processor] Email blocked for lead", { metadata: { leadId: lead.id, reason: channelCheck.reason } });
      return { status: "skipped", reason: channelCheck.reason };
    }

    try {
      const { emailService } = await import("./emailService");
      const configured = await emailService.isConfigured();
      if (configured) {
        const sendResult = await emailService.sendEmail({
          to: lead.email,
          subject,
          html: customerCopyToHtml(content),
          // Typed words are their own text version; HTML's is made by the email service.
          text: isHtmlCopy(content) ? undefined : content,
          // Thread the reply back through the inbound seam: it resolves to the
          // lead, lands on the timeline and (slice 1) stops this sequence.
          replyTo: await leadReplyToAddress(lead.id, lead.organizationId),
          // Deal mail: sequence outreach to a lead — org identity required.
          organizationId: lead.organizationId,
          purpose: 'counterparty',
        });
        if (!sendResult.success) {
          logger.warn("[sequence-processor] Email refused/failed", {
            metadata: { leadId: lead.id, error: sendResult.error },
          });
          // A daily sending limit clears on its own: wait for it, as the SMS
          // rate limit below does. Every other refusal needs a person.
          return {
            status: sendResult.errorType === "quota_exceeded" ? "deferred" : "failed",
            reason: sendResult.error ?? "email send failed",
          };
        }
        return { status: "sent" };
      }
      logger.info("[sequence-processor] Email service not available", { metadata: { wouldSendTo: lead.email } });
      return { status: "skipped", reason: "email service not configured" };
    } catch (error) {
      logger.error("[sequence-processor] Email send failed", error);
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  async sendSms(lead: Lead, content: string): Promise<StepSendResult> {
    if (!lead.phone) {
      logger.warn("[sequence-processor] Lead has no phone number", { metadata: { leadId: lead.id } });
      return { status: "skipped", reason: "lead has no phone number" };
    }

    // ── TCPA gate #1: consent + DNC + STOP history ──────────────────────
    const channelCheck = canSendViaChannel(lead, 'sms');
    if (!channelCheck.allowed) {
      logger.warn("[sequence-processor] SMS blocked for lead", { metadata: { leadId: lead.id, reason: channelCheck.reason } });
      return { status: "skipped", reason: channelCheck.reason };
    }

    // ── TCPA gate #2: quiet hours in recipient's local time ─────────────
    // Lifecycle sequences fire on a schedule the founder didn't manually
    // pick — a 9:00 AM batch in the org's TZ might be 6:00 AM for a
    // Pacific lead. Block now and let the next scheduler tick retry.
    // (Also checked in sendStep ahead of the frequency cap so quiet hours
    // keeps precedence; kept here because this method must stand alone.)
    const quiet = isWithinQuietHoursForLead(lead);
    if (quiet.blocked) {
      logger.info("[sequence-processor] SMS deferred — quiet hours", {
        metadata: { leadId: lead.id, zone: quiet.zone, reason: quiet.reason },
      });
      return { status: "deferred", reason: `quiet hours: ${quiet.reason ?? "recipient-local quiet hours"}` };
    }

    // ── TCPA gate #3: autonomy guardrails (daily rate cap + DNC double-
    // check at send-site). For sequenced sends this is "supervised"
    // autonomy — guardrails enforce per-org daily limits.
    try {
      const { checkSendRateLimit, recordAutonomousSend, checkTcpaBeforeSend } =
        await import("./autonomyGuardrails");
      // 2026-06-10 (T0-5): checkTcpaBeforeSend is now org-scoped, so resolve
      // the org BEFORE the guard. A lead without an orgId never sent anyway
      // (the send was already inside `if (orgId)`) — now it's explicit.
      const orgId = lead.organizationId;
      if (!orgId) {
        logger.warn("[sequence-processor] SMS skipped — lead has no organizationId", {
          metadata: { leadId: lead.id },
        });
        return { status: "skipped", reason: "lead has no organizationId" };
      }
      const tcpaGuard = await checkTcpaBeforeSend(orgId, lead.id, "sms");
      if (!tcpaGuard.allowed) {
        logger.warn("[sequence-processor] SMS blocked by guardrail", {
          metadata: { leadId: lead.id, reason: tcpaGuard.reason },
        });
        return { status: "skipped", reason: tcpaGuard.reason };
      }
      const rate = await checkSendRateLimit(orgId, "sms");
      if (!rate.allowed) {
        logger.warn("[sequence-processor] SMS deferred — rate limit", {
          metadata: { leadId: lead.id, reason: rate.reason },
        });
        return { status: "deferred", reason: rate.reason };
      }
      // Actually send via org-aware SMS path (handles BYOK + ledger, and
      // re-runs the full consent → quiet-hours → DNC → frequency chain at
      // the choke point; a refusal there comes back as !success with the
      // named reason and is NEVER reported as sent).
      const { sendOrgSMS, isSmsGateRefusal } = await import("./smsService");
      const result = await sendOrgSMS({
        organizationId: orgId,
        to: lead.phone,
        message: content,
        purpose: "prospecting",
        leadId: lead.id,
      });
      if (!result.success) {
        logger.warn("[sequence-processor] SMS send failed", {
          metadata: { leadId: lead.id, error: result.error },
        });
        // A choke-point refusal (TCPA gate, incl. the frequency cap) is a
        // deferral, not a permanent failure — the step should be retried,
        // not consumed.
        const refused = isSmsGateRefusal(result.error);
        return { status: refused ? "deferred" : "failed", reason: result.error };
      }
      await recordAutonomousSend(orgId, "sms", lead.id, content);
      logger.info("[sequence-processor] SMS sent", {
        metadata: { phone: lead.phone, contentPreview: content.substring(0, 50), messageId: result.messageId },
      });
      return { status: "sent" };
    } catch (err: any) {
      logger.error("[sequence-processor] SMS send pipeline error", err, { metadata: { leadId: lead.id } });
      return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async sendDirectMail(lead: Lead, subject: string, content: string): Promise<StepSendResult> {
    if (!lead.address || !lead.city || !lead.state || !lead.zip) {
      logger.warn("[sequence-processor] Lead has incomplete address for direct mail", { metadata: { leadId: lead.id } });
      return { status: "skipped", reason: "incomplete mailing address" };
    }

    const channelCheck = canSendViaChannel(lead, 'direct_mail');
    if (!channelCheck.allowed) {
      logger.warn("[sequence-processor] Direct mail blocked for lead", { metadata: { leadId: lead.id, reason: channelCheck.reason } });
      return { status: "skipped", reason: channelCheck.reason };
    }

    // REAL SEND (product-truth audit): this step was a log-only stub —
    // "Direct mail sent" with no Lob call — so automated cadences silently
    // dropped their mail touch. Route through the same governed MailRouter →
    // Lob path the campaign blast uses (handles provider choice + the ledger).
    // Honest failure logging on missing config / sender identity, mirroring the
    // email/SMS steps above (never a fake success).
    const orgId = lead.organizationId;
    if (!orgId) {
      logger.warn("[sequence-processor] Direct mail skipped — lead has no organizationId", { metadata: { leadId: lead.id } });
      return { status: "skipped", reason: "lead has no organizationId" };
    }
    try {
      const { MailRouter } = await import("./mail/router");
      const route = await new MailRouter().route({
        customerId: orgId,
        organizationId: orgId,
        pieces: [
          {
            recipient: {
              firstName: lead.firstName ?? undefined,
              lastName: lead.lastName ?? undefined,
              address1: lead.address,
              city: lead.city,
              state: lead.state,
              zip: lead.zip,
            },
            pieceType: "letter_10",
            vars: { htmlContent: customerLetterToHtml(content) },
          },
        ],
        speed: "standard",
        personalizationRequired: false,
        feature: "sequence_cadence",
      });
      logger.info("[sequence-processor] Direct mail SENT", {
        metadata: { leadId: lead.id, provider: route.chosenProvider, pieceId: route.result.pieces[0]?.providerPieceId },
      });
      return { status: "sent" };
    } catch (err: any) {
      logger.warn("[sequence-processor] Direct mail send unavailable/failed", {
        metadata: { leadId: lead.id, error: err instanceof Error ? err.message : String(err) },
      });
      return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async pauseEnrollmentOnResponse(orgId: number, leadId: number) {
    try {
      const enrollments = await storage.getLeadEnrollments(orgId, leadId);
      const activeEnrollments = enrollments.filter(e => e.status === "active");
      
      for (const enrollment of activeEnrollments) {
        await this.settleAfterReply(orgId, enrollment);
      }
    } catch (error) {
      logger.error("[sequence-processor] Error pausing enrollments for lead", error, { metadata: { leadId } });
    }
  }

  /**
   * Stop-on-reply, for one enrollment. A lead who has replied gets nothing more
   * from the sequence EXCEPT a step the customer wrote for exactly that case:
   * when the next step that could apply is "if responded", the enrollment moves
   * to it (past any "if no response" steps, which no longer apply) and stays
   * active. Anything else, including a failed read of the steps, pauses.
   */
  private async settleAfterReply(orgId: number, enrollment: SequenceEnrollment, known?: SequenceStep[]): Promise<void> {
    let next: SequenceStep | undefined;
    try {
      const steps = known ?? (await storage.getSequenceSteps(orgId, enrollment.sequenceId));
      next = steps
        .filter((s) => s.stepNumber > enrollment.currentStep && s.conditionType !== "no_response")
        .sort((a, b) => a.stepNumber - b.stepNumber)[0];
    } catch (error) {
      logger.warn("[sequence-processor] Could not read the steps after a reply; pausing", {
        metadata: { enrollmentId: enrollment.id, error: String(error) },
      });
    }

    if (next?.conditionType !== "responded") {
      await storage.pauseEnrollment(orgId, enrollment.id, LEAD_RESPONDED);
      logger.info("[sequence-processor] Paused enrollment due to lead response", { metadata: { enrollmentId: enrollment.id } });
      return;
    }

    if (next.stepNumber > enrollment.currentStep + 1) {
      const nextScheduledAt = clock.now();
      nextScheduledAt.setDate(nextScheduledAt.getDate() + next.delayDays);
      await storage.updateSequenceEnrollment(orgId, enrollment.id, {
        currentStep: next.stepNumber - 1,
        nextStepScheduledAt: nextScheduledAt,
      });
    }
    logger.info("[sequence-processor] Lead responded; moving to the 'if responded' step", {
      metadata: { enrollmentId: enrollment.id, stepNumber: next.stepNumber },
    });
  }
}

export const sequenceProcessorService = new SequenceProcessorService();
