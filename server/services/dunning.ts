import type Stripe from "stripe";
import { MAIN_DOMAIN } from "@shared/brand";
import { appOrigin } from "../utils/appOrigin";
import { storage } from "../storage";
import { db, withTransaction } from "../db";
import { eq, and, or, desc, sql, count, isNotNull, notInArray } from "drizzle-orm";
import {
  DUNNING_CONFIG,
  DUNNING_STAGES,
  dunningEvents,
  organizations,
  type DunningStage,
  type DunningEvent,
  type InsertDunningEvent,
  type InsertSystemAlert,
  type Organization
} from "@shared/schema";
import { users } from "@shared/models/auth";
import { logActivity } from "./systemActivityLogger";
import { logger } from "../utils/logger";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";

// retryPayment / cancelCase / resolveCase serve the founder dunning console
// (`/api/dunning`, requireFounder) and the autopilot dunning hand. Dunning
// chases subscription payments TO RangeMeridian, so the queue belongs to no single
// organization and these methods address an event by its id across all of
// them — stated here through the sanctioned hatch rather than implied.
const DUNNING_CONSOLE_REASON =
  "founder dunning console: platform subscription-billing queue, one dunning event addressed by id";
import { closeOpenDunningEvents, closePaymentAlerts, planEndedPatch, planHasEnded, planHasEndedFilter } from "./planEnd";
import { pendingWriteOffs, recordBillsOfEndedPlan, unpaidInvoiceIds, writeOffUnpaidBills } from "./planEndWriteOff";
import { cancelSubscriptionNow, isResourceMissing, payInvoice, TERMINAL_SUBSCRIPTION_STATUSES } from "./platformBilling";
import { subscriptionIsPaidUp } from "./stripeSubscriptionState";
import { clock } from "../utils/clock";

const APP_URL = appOrigin();

// ---------------------------------------------------------------------------
// Dunning email templates
// ---------------------------------------------------------------------------

function dunningEmailTemplates(org: Organization, amountDue: string, updatePaymentUrl: string) {
  return {
    payment_failed: {
      subject: "Your RangeMeridian payment didn't go through",
      html: `
        <h2>Hi ${org.name},</h2>
        <p>We tried to charge your card for <strong>${amountDue}</strong> but the payment didn't go through.</p>
        <p>This can happen when a card expires or your bank flags the charge — it's usually easy to fix.</p>
        <p><a href="${updatePaymentUrl}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">Update Payment Method</a></p>
        <p>Your account is fully active — no action is needed right away, but please update your payment within a few days to avoid any interruption.</p>
        <p>— The RangeMeridian Team</p>
      `,
      text: `Hi ${org.name},\n\nWe tried to charge your card for ${amountDue} but the payment didn't go through.\n\nPlease update your payment method: ${updatePaymentUrl}\n\nYour account is fully active for now.\n\n— The RangeMeridian Team`,
    },
    reminder: {
      subject: "Reminder: please update your payment method",
      html: `
        <h2>Hi ${org.name},</h2>
        <p>Just a friendly reminder — your payment of <strong>${amountDue}</strong> is still outstanding.</p>
        <p>To keep your account running smoothly, please update your payment method:</p>
        <p><a href="${updatePaymentUrl}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">Update Payment Method</a></p>
        <p>If you've already updated it, you can ignore this email — we'll retry automatically.</p>
        <p>— The RangeMeridian Team</p>
      `,
      text: `Hi ${org.name},\n\nFriendly reminder: your payment of ${amountDue} is still outstanding.\n\nUpdate your payment method: ${updatePaymentUrl}\n\nIf you've already updated, we'll retry automatically.\n\n— The RangeMeridian Team`,
    },
    warning: {
      subject: "Action needed: your RangeMeridian account will be restricted soon",
      html: `
        <h2>Hi ${org.name},</h2>
        <p>Your payment of <strong>${amountDue}</strong> has been outstanding for a week. We'll need to restrict some features on your account soon if we can't process payment.</p>
        <p><strong>What happens next:</strong></p>
        <ul>
          <li>Day 8-14: Limited access (read-only for some features)</li>
          <li>Day 15+: Account suspended</li>
          <li>Day 21: Subscription cancelled (your data is preserved)</li>
        </ul>
        <p><a href="${updatePaymentUrl}" style="display:inline-block;padding:12px 24px;background:#dc2626;color:#fff;text-decoration:none;border-radius:6px;">Update Payment Now</a></p>
        <p>If you're having trouble or want to discuss your plan, reply to this email — we're happy to help.</p>
        <p>— The RangeMeridian Team</p>
      `,
      text: `Hi ${org.name},\n\nYour payment of ${amountDue} has been outstanding for a week.\n\nDay 8-14: Limited access\nDay 15+: Account suspended\nDay 21: Subscription cancelled (data preserved)\n\nUpdate now: ${updatePaymentUrl}\n\n— The RangeMeridian Team`,
    },
    final_notice: {
      subject: "Final notice: your RangeMeridian subscription will be cancelled in 7 days",
      html: `
        <h2>Hi ${org.name},</h2>
        <p>This is your final notice. Your payment of <strong>${amountDue}</strong> has been outstanding for two weeks, and your account features are currently restricted.</p>
        <p><strong>Your subscription will be cancelled in 7 days</strong> if we can't process payment. Your data will be preserved, and you can re-subscribe at any time.</p>
        <p><a href="${updatePaymentUrl}" style="display:inline-block;padding:12px 24px;background:#dc2626;color:#fff;text-decoration:none;border-radius:6px;">Update Payment Now</a></p>
        <p>— The RangeMeridian Team</p>
      `,
      text: `Hi ${org.name},\n\nFinal notice: your payment of ${amountDue} has been outstanding for two weeks.\n\nYour subscription will be cancelled in 7 days if we can't process payment. Your data will be preserved.\n\nUpdate now: ${updatePaymentUrl}\n\n— The RangeMeridian Team`,
    },
    recovery_success: {
      subject: "You're all set — payment received!",
      html: `
        <h2>Hi ${org.name},</h2>
        <p>Great news — we've successfully processed your payment of <strong>${amountDue}</strong>. Your account is fully active again.</p>
        <p><a href="${APP_URL}" style="display:inline-block;padding:12px 24px;background:#16a34a;color:#fff;text-decoration:none;border-radius:6px;">Go to Dashboard</a></p>
        <p>Thanks for being a RangeMeridian customer!</p>
        <p>— The RangeMeridian Team</p>
      `,
      text: `Hi ${org.name},\n\nGreat news — your payment of ${amountDue} was processed successfully. Your account is fully active.\n\nGo to your dashboard: ${APP_URL}\n\n— The RangeMeridian Team`,
    },
  };
}

// ---------------------------------------------------------------------------
// Helper: resolve billing email for an organization
// ---------------------------------------------------------------------------

async function getOrgBillingEmail(org: Organization): Promise<string | null> {
  // Try org settings.companyEmail first
  const settings = org.settings as Record<string, unknown> | null;
  if (settings?.companyEmail && typeof settings.companyEmail === "string") {
    return settings.companyEmail;
  }

  // Fall back to owner's email from users table
  try {
    const [owner] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, org.ownerId))
      .limit(1);
    return owner?.email ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// DunningService
// ---------------------------------------------------------------------------

class DunningService {
  private readonly HIGH_VALUE_THRESHOLD_CENTS = 10000; // $100+ = high value customer

  // -------------------------------------------------------------------
  // Core handlers (existing, enhanced with email dispatch)
  // -------------------------------------------------------------------

  async handlePaymentFailed(
    organizationId: number,
    stripeInvoiceId: string,
    /** null when the invoice has no subscription parent — never '' . */
    stripeSubscriptionId: string | null,
    amountDueCents: number,
    attemptNumber: number
  ): Promise<void> {
    try {
      logger.info(`[Dunning] Handling payment failure for org ${organizationId}, invoice ${stripeInvoiceId}, attempt ${attemptNumber}`);

      const org = await storage.getOrganization(organizationId);
      if (!org) {
        logger.error(`[Dunning] Organization ${organizationId} not found`);
        return;
      }

      if (planHasEnded(org)) {
        logger.info(`[Dunning] Org ${organizationId}'s plan has ended — invoice ${stripeInvoiceId} is not chased`);
        return;
      }
      // Stripe delivers late and out of order: by now the invoice may be paid.
      // A read that fails throws, so the event is delivered again.
      const settled = await this.invoiceSettledAtStripe(stripeInvoiceId);
      if (settled) {
        logger.info(`[Dunning] Invoice ${stripeInvoiceId} is ${settled} at Stripe — not starting dunning for org ${organizationId}`);
        return;
      }

      const now = clock.now();
      const isFirstFailure = !org.dunningStartedAt;
      const dunningStartDate = isFirstFailure ? now : new Date(org.dunningStartedAt!);
      const daysSinceFailure = Math.floor((now.getTime() - dunningStartDate.getTime()) / (1000 * 60 * 60 * 24));

      const newStage = this.calculateDunningStage(daysSinceFailure);
      const nextRetryAt = this.calculateNextRetryDate(attemptNumber);

      const scheduledNotification = this.getScheduledNotification(daysSinceFailure);

      // One failed attempt of one invoice is one dunning event (risk-money
      // audit M7). The webhook now fails, and Stripe redelivers, when a write
      // here fails; the redelivery finds the event this attempt already
      // recorded and neither emails the customer again nor records a second
      // event — it only finishes the org update below.
      const [prior] = await db
        .select({ id: dunningEvents.id })
        .from(dunningEvents)
        .where(
          and(
            eq(dunningEvents.organizationId, organizationId),
            eq(dunningEvents.stripeInvoiceId, stripeInvoiceId),
            eq(dunningEvents.eventType, "payment_failed"),
            eq(dunningEvents.attemptNumber, attemptNumber),
          ),
        )
        .limit(1);

      if (!prior) {
        // The event is written before the email, and the email onto it after
        // it goes out, so the ledger records only what actually went out and
        // a redelivery cannot send it twice.
        const dunningEvent: InsertDunningEvent = {
          organizationId,
          stripeSubscriptionId,
          stripeInvoiceId,
          stripeCustomerId: org.stripeCustomerId || undefined,
          eventType: "payment_failed",
          attemptNumber,
          amountDueCents,
          status: nextRetryAt ? "scheduled_retry" : "pending",
          dunningStage: newStage,
          nextRetryAt,
          retryCount: attemptNumber - 1,
          maxRetries: DUNNING_CONFIG.retryScheduleDays.length,
          notificationsSent: [],
          metadata: {
            daysSinceFailure,
            previousStage: org.dunningStage || "none",
          },
        };
        const event = await storage.createDunningEvent(dunningEvent);
        if (scheduledNotification) {
          const sent = await this.sendDunningEmail(org, scheduledNotification.type, amountDueCents);
          if (sent) {
            await db
              .update(dunningEvents)
              .set({
                notificationsSent: [{
                  type: scheduledNotification.type,
                  sentAt: now.toISOString(),
                  channel: scheduledNotification.channel,
                }],
              })
              .where(and(eq(dunningEvents.id, event.id), eq(dunningEvents.organizationId, organizationId)));
          }
        }
      } else {
        logger.info(`[Dunning] Attempt ${attemptNumber} of invoice ${stripeInvoiceId} already recorded for org ${organizationId}; finishing the org update only`);
      }

      const orgUpdates: Partial<Organization> = {
        dunningStage: newStage,
        lastPaymentFailedAt: now,
      };

      if (isFirstFailure) {
        orgUpdates.dunningStartedAt = now;
      }

      await storage.updateOrganization(organizationId, orgUpdates);

      if (amountDueCents >= this.HIGH_VALUE_THRESHOLD_CENTS) {
        await this.createRevenueAtRiskAlert(
          organizationId,
          amountDueCents,
          `Payment failed (attempt ${attemptNumber}) - ${newStage} stage`
        );
      }

      logger.info(`[Dunning] Updated org ${organizationId} to stage: ${newStage}, next retry: ${nextRetryAt?.toISOString() || 'none'}`);
      logActivity({
        orgId: organizationId,
        job: "dunning",
        action: "dunning_stage_advanced",
        summary: `Payment failure (attempt ${attemptNumber}): org advanced to dunning stage "${newStage}"`,
        metadata: { newStage, amountDueCents, attemptNumber },
      }).catch(() => {});
    } catch (error) {
      logger.error(`[Dunning] Error handling payment failure for org ${organizationId}`, error);
      throw error;
    }
  }

  async handlePaymentSucceeded(
    organizationId: number,
    stripeInvoiceId: string,
    amountPaidCents: number
  ): Promise<void> {
    try {
      logger.info(`[Dunning] Handling payment success for org ${organizationId}, invoice ${stripeInvoiceId}`);

      const org = await storage.getOrganization(organizationId);
      if (!org) {
        logger.error(`[Dunning] Organization ${organizationId} not found`);
        return;
      }

      if (org.dunningStage === "none" || !org.dunningStage) {
        logger.info(`[Dunning] Org ${organizationId} not in dunning, skipping resolution`);
        return;
      }

      await storage.resolveDunningEvents(organizationId, stripeInvoiceId, "auto_recovered");

      await storage.updateOrganization(organizationId, {
        dunningStage: "none",
        dunningStartedAt: null,
        lastPaymentFailedAt: null,
      });

      await closePaymentAlerts(organizationId);

      // "Your account is fully active" is not true of a plan that has ended,
      // and the old overdue invoice can still be paid after it did.
      if (!planHasEnded(org)) {
        await this.sendDunningEmail(org, "recovery_success", amountPaidCents);
      }

      logger.info(`[Dunning] Resolved dunning for org ${organizationId}, payment of ${amountPaidCents} cents received`);
      logActivity({
        orgId: organizationId,
        job: "dunning",
        action: "payment_recovered",
        summary: `Payment recovered: dunning cleared for org after receiving ${(amountPaidCents / 100).toFixed(2)} payment`,
        metadata: { amountPaidCents, stripeInvoiceId },
      }).catch(() => {});
    } catch (error) {
      logger.error(`[Dunning] Error handling payment success for org ${organizationId}`, error);
      throw error;
    }
  }

  // -------------------------------------------------------------------
  // Email dispatch
  // -------------------------------------------------------------------

  private async sendDunningEmail(
    org: Organization,
    templateType: string,
    amountCents: number
  ): Promise<boolean> {
    try {
      const recipientEmail = await getOrgBillingEmail(org);
      if (!recipientEmail) {
        logger.warn(`[Dunning] No billing email found for org ${org.id}, skipping ${templateType} email`);
        return false;
      }

      const amountDue = `$${(amountCents / 100).toFixed(2)}`;
      // W-sweep 2026-07-04: settings tabs are HASH-routed — ?tab=billing was
      // silently ignored and dumped a failing payer on the Account tab. The
      // #billing hash also auto-opens the plan/payment panel.
      const updatePaymentUrl = `${APP_URL}/settings#billing`;
      const templates = dunningEmailTemplates(org, amountDue, updatePaymentUrl);
      const template = templates[templateType as keyof typeof templates];
      if (!template) {
        logger.warn(`[Dunning] Unknown email template type: ${templateType}`);
        return false;
      }

      const { emailService } = await import("./emailService");
      const result = await emailService.sendEmail({
        to: recipientEmail,
        subject: template.subject,
        html: template.html,
        text: template.text,
        transactional: true, // billing/payment-failure notice — not commercial
      });
      if (result && result.success === false) {
        logger.warn(`[Dunning] ${templateType} email to org ${org.id} was not delivered: ${result.error ?? "unknown"}`);
        return false;
      }

      logger.info(`[Dunning] Sent ${templateType} email to ${recipientEmail} for org ${org.id}`);
      return true;
    } catch (error) {
      logger.error(`[Dunning] Failed to send ${templateType} email for org ${org.id}`, error);
      return false;
    }
  }

  // -------------------------------------------------------------------
  // SMS dispatch (Phase 3 Week 10 — Part B)
  // -------------------------------------------------------------------
  //
  // Sends one SMS per dunning sequence on day-3 (the last grace-period day)
  // when:
  //   1. The org has a phone on file (settings.companyPhone or owner phone).
  //   2. The org has not opted out of SMS dunning in /settings/notifications
  //      (notification-prefs key: "billing.dunning_sms").
  //   3. dunning_events.sms_sent_at is null (one-SMS-per-sequence throttle).
  //
  // Returns true on dispatch, false on opt-out/throttle/missing-phone so the
  // caller knows whether to record the notification.
  private async sendDunningSMS(
    org: Organization,
    dunningEventId: number,
    amountCents: number,
  ): Promise<boolean> {
    try {
      // Throttle: at most one SMS per dunning sequence.
      const [event] = await db
        .select({ smsSentAt: dunningEvents.smsSentAt })
        .from(dunningEvents)
        .where(and(eq(dunningEvents.id, dunningEventId), eq(dunningEvents.organizationId, org.id)))
        .limit(1);
      if (event?.smsSentAt) {
        logger.info(`[Dunning] SMS already sent for event ${dunningEventId}, skipping`, {
          metadata: { orgId: org.id, dunningEventId },
        });
        return false;
      }

      // Per-org opt-out: respect notification-prefs override on the owner's
      // user record. If the owner has set billing.dunning_sms → sms = false,
      // we never dispatch. Defaults from the schema (sms: true on this event)
      // apply otherwise.
      const optedOut = await this.isDunningSMSOptedOut(org);
      if (optedOut) {
        logger.info(`[Dunning] Org ${org.id} has opted out of SMS dunning`);
        return false;
      }

      // Resolve phone — org settings first, then fall back to org.taxAddress.phone.
      const phone = this.resolveOrgPhone(org);
      if (!phone) {
        logger.info(`[Dunning] No phone on file for org ${org.id}, skipping SMS`);
        return false;
      }

      const amountDue = `$${(amountCents / 100).toFixed(2)}`;
      const message =
        `Hi ${org.name}, RangeMeridian — your card was declined for ${amountDue}. ` +
        `Update at ${MAIN_DOMAIN}/settings#billing to keep service running.`;

      const { smsService } = await import("./smsService");
      const result = await smsService.sendSMS({ to: phone, message });

      if (!result.success) {
        logger.warn(`[Dunning] SMS dispatch failed for org ${org.id}`, {
          metadata: { error: result.error },
        });
        return false;
      }

      // Record the dispatch — sets the throttle.
      await db
        .update(dunningEvents)
        .set({ smsSentAt: clock.now() })
        .where(and(eq(dunningEvents.id, dunningEventId), eq(dunningEvents.organizationId, org.id)));

      logger.info(`[Dunning] Sent dunning SMS to ${phone} for org ${org.id}`, {
        metadata: { messageId: result.messageId, dunningEventId },
      });
      return true;
    } catch (error) {
      logger.error(`[Dunning] sendDunningSMS error for org ${org.id}`, error);
      return false;
    }
  }

  /**
   * True when the org's owner has set billing.dunning_sms → sms = false in
   * /settings/notifications. The schema-level default for this event is
   * sms: true, so the absence of an override means SMS is enabled.
   */
  private async isDunningSMSOptedOut(org: Organization): Promise<boolean> {
    try {
      const { notificationPrefsService } = await import("./notificationPreferences");
      const allowed = await notificationPrefsService.shouldNotify(
        org.ownerId,
        org.id,
        "billing.dunning_sms",
        "sms",
      );
      return !allowed;
    } catch (err) {
      // If prefs lookup fails, default to sending (SMS is opt-out, not opt-in)
      // — the customer's card just got declined, the message is high-value.
      logger.warn(`[Dunning] Could not load notification prefs for org ${org.id}, defaulting to send`, {
        metadata: { error: (err as Error).message },
      });
      return false;
    }
  }

  /**
   * Resolves a phone number for the org. Order:
   *   1. settings.companyPhone (admin-configured org-level phone)
   *   2. taxAddress.phone (captured in the 1099 onboarding step)
   * Returns null when neither is set or both are blank.
   */
  private resolveOrgPhone(org: Organization): string | null {
    const settings = org.settings as Record<string, unknown> | null;
    const companyPhone = settings?.companyPhone;
    if (typeof companyPhone === "string" && companyPhone.trim().length > 0) {
      return companyPhone.trim();
    }
    const taxAddress = org.taxAddress as { phone?: string } | null;
    if (taxAddress?.phone && taxAddress.phone.trim().length > 0) {
      return taxAddress.phone.trim();
    }
    return null;
  }

  // -------------------------------------------------------------------
  // Stage calculations
  // -------------------------------------------------------------------

  calculateDunningStage(daysSinceFailure: number): DunningStage {
    if (daysSinceFailure <= DUNNING_CONFIG.gracePeriodDays) return "grace_period";
    if (daysSinceFailure <= DUNNING_CONFIG.warningPeriodDays) return "warning";
    if (daysSinceFailure <= DUNNING_CONFIG.restrictedPeriodDays) return "restricted";
    if (daysSinceFailure <= DUNNING_CONFIG.finalCancellationDays) return "suspended";
    return "cancelled";
  }

  hasRestrictedAccess(dunningStage: DunningStage): boolean {
    const stageInfo = DUNNING_STAGES[dunningStage];
    return stageInfo.accessLevel !== "full";
  }

  async getActiveDunningOrgs(): Promise<Organization[]> {
    try {
      return await storage.getOrganizationsInDunning();
    } catch (error) {
      logger.error("[Dunning] Error fetching organizations in dunning", error);
      return [];
    }
  }

  // -------------------------------------------------------------------
  // D1 (founder decision 2026-07-11): unattended auto-retry ladder.
  //
  // The sweeper itself attempts payment of the outstanding invoice on
  // days 1/3/7 after the initial failure (DUNNING_CONFIG.autoRetryScheduleDays)
  // — previously retries only happened when a human clicked "retry" in the
  // dunning panel. Rules:
  //   - Skips entirely (one log line) while Stripe is unconfigured, so the
  //     ladder isn't burned before keys exist; goes live with the keys.
  //   - One attempt per ladder day, tracked in the event's
  //     notificationsSent array (type "auto_retry_d<N>", channel "stripe")
  //     so a 6-hourly sweep can't double-fire a day.
  //   - Every attempt — success or failure — is Letter/Story-visible via
  //     logActivity(job: "dunning").
  //   - Success resolves the event (resolutionType "auto_recovered") and
  //     clears the org's dunning state, same as the webhook path.
  // -------------------------------------------------------------------

  async processAutoRetries(now: Date = clock.now()): Promise<void> {
    let stripe: Stripe; // audit F-06-1: typed the money SDK client (was untyped)
    try {
      const { getUncachableStripeClient } = await import("../stripeClient");
      stripe = await getUncachableStripeClient();
    } catch {
      logger.info("[Dunning] Auto-retry ladder idle — Stripe not configured yet (D1 goes live with keys)");
      return;
    }

    const orgsInDunning = await this.getActiveDunningOrgs();
    for (const org of orgsInDunning) {
      try {
        if (!org.dunningStartedAt) continue;
        const daysSinceFailure = Math.floor(
          (now.getTime() - new Date(org.dunningStartedAt).getTime()) / (1000 * 60 * 60 * 24),
        );

        const allEvents = await storage.getDunningEvents(org.id);
        const latestEvent = allEvents.filter(
          (e) => (e.status === "pending" || e.status === "scheduled_retry") && e.stripeInvoiceId,
        )[0];
        if (!latestEvent) continue;

        const sent = latestEvent.notificationsSent || [];
        const attemptedDays = new Set(
          sent
            .filter((n: any) => typeof n.type === "string" && n.type.startsWith("auto_retry_d"))
            .map((n: any) => Number(n.type.slice("auto_retry_d".length))),
        );
        const dueDay = DUNNING_CONFIG.autoRetryScheduleDays.find(
          (d) => daysSinceFailure >= d && !attemptedDays.has(d),
        );
        if (dueDay === undefined) continue;

        const attemptMarker = {
          type: `auto_retry_d${dueDay}`,
          sentAt: now.toISOString(),
          channel: "stripe",
        };

        try {
          const paid = await payInvoice(stripe, latestEvent.stripeInvoiceId!);
          if (paid === "already_paid") {
            await this.applyPaidUpSubscription(stripe, org.stripeSubscriptionId);
          }

          await storage.updateDunningEvent(org.id, latestEvent.id, {
            status: "resolved",
            resolvedAt: now,
            resolutionType: "auto_recovered",
            // An invoice found already paid was not charged by this pass.
            ...(paid === "paid_now"
              ? { retryCount: (latestEvent.retryCount ?? 0) + 1, notificationsSent: [...sent, attemptMarker] }
              : {}),
          } as any);
          await storage.updateOrganization(org.id, {
            dunningStage: "none",
            dunningStartedAt: null,
            lastPaymentFailedAt: null,
          });
          await closePaymentAlerts(org.id);

          logger.info(`[Dunning] Auto-retry day ${dueDay} SUCCEEDED for org ${org.id} (invoice ${latestEvent.stripeInvoiceId}, ${paid})`);
          logActivity({
            orgId: org.id,
            job: "dunning",
            action: "auto_retry_succeeded",
            summary: paid === "already_paid"
              ? `Dunning auto-retry (day ${dueDay}) found the outstanding invoice already paid`
              : `Dunning auto-retry (day ${dueDay}) recovered the outstanding invoice`,
            metadata: { day: dueDay, invoiceId: latestEvent.stripeInvoiceId, eventId: latestEvent.id },
          }).catch(() => {});
        } catch (payErr: any) {
          const reason = (payErr?.message || String(payErr)).slice(0, 200);
          await storage.updateDunningEvent(org.id, latestEvent.id, {
            retryCount: (latestEvent.retryCount ?? 0) + 1,
            notificationsSent: [...sent, attemptMarker],
          } as any);

          logger.warn(`[Dunning] Auto-retry day ${dueDay} failed for org ${org.id}: ${reason}`);
          logActivity({
            orgId: org.id,
            job: "dunning",
            action: "auto_retry_failed",
            summary: `Dunning auto-retry (day ${dueDay}) failed — ${reason}`,
            metadata: { day: dueDay, invoiceId: latestEvent.stripeInvoiceId, eventId: latestEvent.id, reason },
          }).catch(() => {});
        }
      } catch (orgErr) {
        logger.error(`[Dunning] Auto-retry processing error for org ${org.id}`, undefined, { metadata: { detail: orgErr } });
      }
    }
  }

  // -------------------------------------------------------------------
  // The end of a plan
  // -------------------------------------------------------------------

  /** The platform Stripe client, or null when Stripe is not configured on this server. */
  private async stripeIfConfigured(): Promise<Stripe | null> {
    try {
      const { getUncachableStripeClient } = await import("../stripeClient");
      return await getUncachableStripeClient();
    } catch {
      return null;
    }
  }

  /** How the invoice was settled when there is nothing left to chase on it; null when there is, or Stripe is not configured. */
  private async invoiceSettledAtStripe(invoiceId: string): Promise<"paid" | "void" | "uncollectible" | null> {
    const stripe = await this.stripeIfConfigured();
    if (!stripe) return null;
    const { status } = await stripe.invoices.retrieve(invoiceId);
    return status === "paid" || status === "void" || status === "uncollectible" ? status : null;
  }

  /**
   * Make sure Stripe will not bill this organization's subscription again.
   *  - "ended": cancelled now, or Stripe says it is already over.
   *  - "running": Stripe shows an organization we were chasing as paid up.
   *    Nothing is cancelled for a debt that no longer exists.
   *  - "not_configured": this server has no Stripe key.
   *  - "unreachable": Stripe did not confirm. Nothing may be called cancelled.
   *
   * `unpaid` names the bills that were unpaid just before the cancellation.
   */
  private async endSubscriptionAtStripe(
    org: Organization,
  ): Promise<{ state: "ended" | "running" | "not_configured" | "unreachable"; unpaid: string[] }> {
    const subscriptionId = org.stripeSubscriptionId;
    if (!subscriptionId) return { state: "ended", unpaid: [] };
    const stripe = await this.stripeIfConfigured();
    if (!stripe) return { state: "not_configured", unpaid: [] };
    try {
      const subscription = await stripe.subscriptions.retrieve(subscriptionId).catch((err: unknown) => {
        if (isResourceMissing(err)) return null;
        throw err;
      });
      if (!subscription || TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status)) return { state: "ended", unpaid: [] };
      if (org.dunningStartedAt && subscriptionIsPaidUp(subscription.status)) {
        await this.restorePaidUpPlan(org.id, subscription);
        return { state: "running", unpaid: [] };
      }
      const unpaid = await unpaidInvoiceIds(stripe, subscriptionId);
      await cancelSubscriptionNow(stripe, subscriptionId);
      return { state: "ended", unpaid };
    } catch (err) {
      logger.error(`[Dunning] Stripe did not confirm that subscription ${subscriptionId} of org ${org.id} has ended — trying again at the next sweep`, err);
      return { state: "unreachable", unpaid: [] };
    }
  }

  /**
   * Paid without us hearing of it. A charge we make now is followed by
   * Stripe's own event; this payment's event is already lost, and an
   * organization suspended meanwhile would stay on Free after paying.
   */
  private async applyPaidUpSubscription(stripe: Stripe, subscriptionId: string | null | undefined): Promise<void> {
    if (!subscriptionId) return;
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (!subscriptionIsPaidUp(subscription.status)) return;
    const { WebhookHandlers } = await import("../webhookHandlers");
    await WebhookHandlers.processSubscriptionUpdated(subscription);
  }

  /** The event that said the debt was settled never reached us: apply Stripe's state and stop chasing. */
  private async restorePaidUpPlan(organizationId: number, subscription: Stripe.Subscription): Promise<void> {
    logger.warn(`[Dunning] Subscription ${subscription.id} of org ${organizationId} is ${subscription.status} at Stripe — not cancelling it`);
    const { WebhookHandlers } = await import("../webhookHandlers");
    await WebhookHandlers.processSubscriptionUpdated(subscription);
    await withTransaction(async (tx) => {
      await tx
        .update(organizations)
        .set({ dunningStage: "none", dunningStartedAt: null, lastPaymentFailedAt: null, updatedAt: clock.now() })
        .where(eq(organizations.id, organizationId));
      await closeOpenDunningEvents(tx, organizationId, "auto_recovered");
    });
    await closePaymentAlerts(organizationId);
  }

  /**
   * Write the end of the plan and close its dunning, in one transaction, then
   * write off what is unpaid on it. Answers false, moving nobody, when the row
   * has moved on since `seen` was read: a new subscription, or a payment that
   * ended the dunning.
   */
  private async recordPlanEnd(seen: Organization, atStripe: "ended" | "not_configured", unpaid: string[]): Promise<boolean> {
    const subscriptionId = seen.stripeSubscriptionId;
    const recorded = await withTransaction(async (tx) => {
      // Over at Stripe is over, even when the customer has moved on to a new subscription.
      if (subscriptionId && atStripe === "ended") {
        await recordBillsOfEndedPlan(tx, { organizationId: seen.id, subscriptionId, unpaidInvoiceIds: unpaid });
      }
      const [org] = await tx.select().from(organizations).where(eq(organizations.id, seen.id)).for("update");
      const sameSubscription = !org?.stripeSubscriptionId || org.stripeSubscriptionId === seen.stripeSubscriptionId;
      if (!org || !sameSubscription || !(planHasEnded(org) || org.dunningStartedAt)) return false;
      await tx
        .update(organizations)
        .set({
          subscriptionTier: "free",
          subscriptionStatus: "cancelled",
          // Without Stripe's word the id is kept: it is the only way back to the subscription.
          ...(atStripe === "ended" ? { stripeSubscriptionId: null } : {}),
          ...planEndedPatch(org),
          updatedAt: clock.now(),
        })
        .where(eq(organizations.id, org.id));
      await closeOpenDunningEvents(tx, org.id);
      return true;
    });
    if (recorded) await closePaymentAlerts(seen.id);
    if (subscriptionId) await writeOffUnpaidBills(seen.id, subscriptionId);
    return recorded;
  }

  /** The last step for an unpaid plan, once DUNNING_CONFIG.finalCancellationDays have passed. */
  private async endPlanForNonPayment(org: Organization): Promise<void> {
    const { state: atStripe, unpaid } = await this.endSubscriptionAtStripe(org);
    if (atStripe === "unreachable" || atStripe === "running") return;
    if (!(await this.recordPlanEnd(org, atStripe, unpaid))) return;
    logger.info(`[Dunning] Ended org ${org.id}'s plan for non-payment (Stripe: ${atStripe})`);

    await this.createRevenueAtRiskAlert(org.id, 0, "Subscription cancelled due to non-payment after dunning period");
    logActivity({
      orgId: org.id,
      job: "dunning",
      action: "account_downgraded",
      summary: "Account auto-downgraded to free tier (dunning stage: cancelled)",
      metadata: { stage: "cancelled" },
    }).catch(() => {});
  }

  /**
   * Organizations whose plan has ended but whose row still says otherwise: a
   * dunning clock or stage left behind (they were chased as if still
   * subscribed), or a Stripe subscription still named, because its
   * cancellation was never confirmed.
   */
  async getEndedPlansToSettle(): Promise<Organization[]> {
    return db
      .select()
      .from(organizations)
      .where(
        and(
          planHasEndedFilter(),
          or(
            isNotNull(organizations.dunningStartedAt),
            notInArray(organizations.dunningStage, ["none", "cancelled"]),
            isNotNull(organizations.stripeSubscriptionId),
          ),
        ),
      );
  }

  /** Stop the chasing for each of those, and try an unconfirmed cancellation again. */
  async settleEndedPlans(): Promise<void> {
    for (const org of await this.getEndedPlansToSettle()) {
      try {
        const { state: atStripe, unpaid } = await this.endSubscriptionAtStripe(org);
        // Unconfirmed: left as it is (the lists above no longer chase it), and tried again next time.
        if (atStripe !== "ended") continue;
        // While our row still names the subscription: was it paid after a guarantee refund, with no event reaching us?
        if (org.stripeSubscriptionId) {
          const { noticeChargeAfterGuaranteeRefund } = await import("./refunds/openCorrections");
          await noticeChargeAfterGuaranteeRefund(org, org.stripeSubscriptionId);
        }
        if (await this.recordPlanEnd(org, atStripe, unpaid)) {
          logger.info(`[Dunning] Org ${org.id}'s plan has ended — dunning stopped, nothing left running in Stripe`);
        }
      } catch (err) {
        logger.error(`[Dunning] Could not settle the ended plan of org ${org.id}`, err);
      }
    }
  }

  /** Write-offs Stripe has not confirmed yet. */
  async getPendingWriteOffs(): Promise<Array<{ organizationId: number; subscriptionId: string }>> {
    return pendingWriteOffs();
  }

  // -------------------------------------------------------------------
  // Scheduled task processor (wired into server startup interval)
  // -------------------------------------------------------------------

  async processScheduledTasks(): Promise<void> {
    try {
      logger.info("[Dunning] Processing scheduled dunning tasks...");

      // Before anything is charged or sent: a plan that has ended is not chased.
      await this.settleEndedPlans().catch((err) =>
        logger.error("[Dunning] Settling ended plans failed (continuing)", err),
      );
      try {
        for (const { organizationId, subscriptionId } of await this.getPendingWriteOffs()) {
          await writeOffUnpaidBills(organizationId, subscriptionId);
        }
      } catch (err) {
        logger.error("[Dunning] The pending write-offs could not be read (continuing)", err);
      }

      // D1: attempt the unattended retry ladder first, so a recovered org
      // drops out of dunning before this cycle sends it another notice.
      await this.processAutoRetries().catch((err) =>
        logger.error("[Dunning] Auto-retry pass failed (continuing with notifications)", err),
      );

      const orgsInDunning = await this.getActiveDunningOrgs();
      const now = clock.now();

      for (const org of orgsInDunning) {
        try {
          if (!org.dunningStartedAt) continue;

          const dunningStartDate = new Date(org.dunningStartedAt);
          const daysSinceFailure = Math.floor((now.getTime() - dunningStartDate.getTime()) / (1000 * 60 * 60 * 24));
          const expectedStage = this.calculateDunningStage(daysSinceFailure);

          if (expectedStage !== org.dunningStage) {
            // The end of the plan is Stripe's to confirm first; until it is,
            // the organization stays as it was and the next sweep tries again.
            if (expectedStage === "cancelled") {
              await this.endPlanForNonPayment(org);
              continue;
            }

            logger.info(`[Dunning] Advancing org ${org.id} from ${org.dunningStage} to ${expectedStage}`);

            await storage.updateOrganization(org.id, {
              dunningStage: expectedStage,
            });

            // Auto-downgrade to free tier when reaching suspended
            if (expectedStage === "suspended") {
              logger.info(`[Dunning] Auto-downgrading org ${org.id} to free tier (stage: ${expectedStage})`);
              await storage.updateOrganization(org.id, {
                subscriptionTier: "free",
                // A suspension is a billing problem, not an end: it does not
                // start the 90-day borrower wind-down.
                subscriptionStatus: "suspended",
              });

              await this.createRevenueAtRiskAlert(
                org.id,
                0,
                "Account suspended due to non-payment — downgraded to free tier"
              );

              logActivity({
                orgId: org.id,
                job: "dunning",
                action: "account_downgraded",
                summary: `Account auto-downgraded to free tier (dunning stage: ${expectedStage})`,
                metadata: { stage: expectedStage, previousTier: org.subscriptionTier },
              }).catch(() => {});
            }
          }

          // Send scheduled notifications (email + SMS legs).
          //
          // The schedule entry's `channel` selects the dispatcher:
          //   - "email" → sendDunningEmail
          //   - "sms"   → sendDunningSMS (Phase 3 W10), guarded by per-org
          //               opt-out and a one-SMS-per-sequence throttle so a
          //               flapping sequence can't spam the customer.
          const notification = this.getScheduledNotification(daysSinceFailure);
          if (notification) {
            // Roadmap W1.1 (2026-07 audit): the reminder ladder was DEAD for
            // exactly the recoverable accounts. handlePaymentFailure() parks
            // events at "scheduled_retry" whenever Stripe set a next retry
            // (the normal case), but this selector only fetched "pending" —
            // so latestEvent was undefined and the day-3/7/14 reminder →
            // warning → final-notice emails never sent. Select the latest
            // OPEN event (pending OR scheduled_retry), mirroring
            // getActiveCases' definition of open.
            const allEvents = await storage.getDunningEvents(org.id);
            const openEvents = allEvents.filter(
              (e) => e.status === "pending" || e.status === "scheduled_retry",
            );
            const latestEvent = openEvents[0];

            if (latestEvent) {
              const sentNotifications = latestEvent.notificationsSent || [];
              const alreadySent = sentNotifications.some((n: any) => n.type === notification.type);

              if (!alreadySent) {
                let dispatched = false;

                if (notification.channel === "sms") {
                  dispatched = await this.sendDunningSMS(
                    org,
                    latestEvent.id,
                    latestEvent.amountDueCents || 0,
                  );
                } else {
                  logger.info(`[Dunning] Sending ${notification.type} notification for org ${org.id}`);
                  dispatched = await this.sendDunningEmail(org, notification.type, latestEvent.amountDueCents || 0);
                }

                if (dispatched) {
                  await storage.updateDunningEvent(org.id, latestEvent.id, {
                    notificationsSent: [
                      ...sentNotifications,
                      {
                        type: notification.type,
                        sentAt: now.toISOString(),
                        channel: notification.channel,
                      }
                    ],
                  });
                }
              }
            }
          }
        } catch (orgError) {
          logger.error(`[Dunning] Error processing org ${org.id}`, undefined, { metadata: { detail: orgError } });
        }
      }

      logger.info(`[Dunning] Processed ${orgsInDunning.length} organizations`);
    } catch (error) {
      logger.error("[Dunning] Error processing scheduled tasks", error);
      throw error;
    }
  }

  // -------------------------------------------------------------------
  // API methods (used by routes-dunning.ts)
  // -------------------------------------------------------------------

  async getSummary(): Promise<{
    totalActive: number;
    byStage: Record<string, number>;
    totalAmountAtRiskCents: number;
    recoveredLast30Days: number;
  }> {
    const orgs = await this.getActiveDunningOrgs();
    const byStage: Record<string, number> = {};
    for (const org of orgs) {
      const stage = org.dunningStage || "none";
      byStage[stage] = (byStage[stage] || 0) + 1;
    }

    // Sum amount at risk from active dunning events
    let totalAmountAtRiskCents = 0;
    for (const org of orgs) {
      const events = await storage.getDunningEvents(org.id);
      const pending = events.filter(e => e.status === "pending" || e.status === "scheduled_retry");
      for (const ev of pending) {
        totalAmountAtRiskCents += ev.amountDueCents || 0;
      }
    }

    // Count recovered in last 30 days
    const thirtyDaysAgo = clock.now();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const [recoveredResult] = await db
      .select({ count: count() })
      .from(dunningEvents)
      .where(and(
        eq(dunningEvents.resolutionType, "auto_recovered"),
        sql`${dunningEvents.resolvedAt} >= ${thirtyDaysAgo}`
      ));
    const recoveredLast30Days = Number(recoveredResult?.count ?? 0);

    return {
      totalActive: orgs.length,
      byStage,
      totalAmountAtRiskCents,
      recoveredLast30Days,
    };
  }

  async getActiveCases(statusFilter?: string): Promise<DunningEvent[]> {
    if (statusFilter) {
      return await db
        .select()
        .from(dunningEvents)
        .where(eq(dunningEvents.status, statusFilter))
        .orderBy(desc(dunningEvents.createdAt))
        .limit(100);
    }
    return await db
      .select()
      .from(dunningEvents)
      .where(or(
        eq(dunningEvents.status, "pending"),
        eq(dunningEvents.status, "scheduled_retry")
      ))
      .orderBy(desc(dunningEvents.createdAt))
      .limit(100);
  }

  /**
   * One dunning case, by id — the single platform read behind the founder's
   * dunning console (retry / cancel / resolve) and the founder approval card
   * that summarizes a pending dunning action. A dunning event is RangeMeridian's own
   * subscription billing of an org; the caller holds only the event id.
   */
  async getCaseForConsole(eventId: number): Promise<DunningEvent | undefined> {
    const [event] = await unscopedForPlatformOps(DUNNING_CONSOLE_REASON)
      .select()
      .from(dunningEvents)
      .where(eq(dunningEvents.id, eventId))
      .limit(1);
    return event;
  }

  async retryPayment(eventId: number): Promise<{ success: boolean; message: string }> {
    const event = await this.getCaseForConsole(eventId);

    if (!event) {
      return { success: false, message: "Dunning event not found" };
    }

    if (!event.stripeInvoiceId) {
      return { success: false, message: "No Stripe invoice associated with this event" };
    }

    const chased = await storage.getOrganization(event.organizationId);
    if (chased && planHasEnded(chased)) {
      return { success: false, message: "This customer's plan has ended, so its unpaid bill is written off, not collected." };
    }

    try {
      const { getUncachableStripeClient } = await import("../stripeClient");
      const stripe = await getUncachableStripeClient();
      const paid = await payInvoice(stripe, event.stripeInvoiceId);
      if (paid === "already_paid" && event.organizationId) {
        await this.applyPaidUpSubscription(stripe, (await storage.getOrganization(event.organizationId))?.stripeSubscriptionId);
      }

      await unscopedForPlatformOps(DUNNING_CONSOLE_REASON)
        .update(dunningEvents)
        .set({ status: "resolved", resolvedAt: clock.now(), resolutionType: "manual_payment", updatedAt: clock.now() })
        .where(eq(dunningEvents.id, eventId));

      if (event.organizationId) {
        await storage.updateOrganization(event.organizationId, {
          dunningStage: "none",
          dunningStartedAt: null,
          lastPaymentFailedAt: null,
        });
        await closePaymentAlerts(event.organizationId);
      }

      return { success: true, message: paid === "already_paid" ? "This invoice was already paid" : "Payment retry successful" };
    } catch (err: any) {
      logger.error(`[Dunning] Manual retry failed for event ${eventId}`, err);
      return { success: false, message: err.message || "Payment retry failed" };
    }
  }

  async cancelCase(eventId: number): Promise<{ success: boolean; message: string }> {
    const event = await this.getCaseForConsole(eventId);

    if (!event) {
      return { success: false, message: "Dunning event not found" };
    }

    await unscopedForPlatformOps(DUNNING_CONSOLE_REASON)
      .update(dunningEvents)
      .set({ status: "resolved", resolvedAt: clock.now(), resolutionType: "subscription_cancelled", updatedAt: clock.now() })
      .where(eq(dunningEvents.id, eventId));

    if (event.organizationId) {
      await storage.updateOrganization(event.organizationId, {
        dunningStage: "none",
        dunningStartedAt: null,
        lastPaymentFailedAt: null,
      });
      await closePaymentAlerts(event.organizationId);
    }

    return { success: true, message: "Dunning case cancelled" };
  }

  async resolveCase(eventId: number, notes?: string): Promise<{ success: boolean; message: string }> {
    const event = await this.getCaseForConsole(eventId);

    if (!event) {
      return { success: false, message: "Dunning event not found" };
    }

    await unscopedForPlatformOps(DUNNING_CONSOLE_REASON)
      .update(dunningEvents)
      .set({
        status: "resolved",
        resolvedAt: clock.now(),
        resolutionType: "escalated",
        metadata: { ...(event.metadata as Record<string, unknown> || {}), resolutionNotes: notes },
        updatedAt: clock.now(),
      })
      .where(eq(dunningEvents.id, eventId));

    if (event.organizationId) {
      await storage.updateOrganization(event.organizationId, {
        dunningStage: "none",
        dunningStartedAt: null,
        lastPaymentFailedAt: null,
      });
      await closePaymentAlerts(event.organizationId);
    }

    return { success: true, message: "Dunning case resolved manually" };
  }

  async getHistory(limit: number = 50): Promise<DunningEvent[]> {
    return await db
      .select()
      .from(dunningEvents)
      .where(or(
        eq(dunningEvents.status, "resolved"),
        eq(dunningEvents.status, "failed_final")
      ))
      .orderBy(desc(dunningEvents.resolvedAt))
      .limit(limit);
  }

  // -------------------------------------------------------------------
  // Alerts
  // -------------------------------------------------------------------

  async createRevenueAtRiskAlert(
    organizationId: number,
    amountAtRisk: number,
    reason: string
  ): Promise<void> {
    try {
      let severity: "info" | "warning" | "critical" = "info";
      if (amountAtRisk >= 50000) {
        severity = "critical";
      } else if (amountAtRisk >= 10000) {
        severity = "warning";
      }

      const formattedAmount = (amountAtRisk / 100).toFixed(2);

      const alert: InsertSystemAlert = {
        type: "revenue_at_risk",
        severity,
        title: `Revenue at Risk: $${formattedAmount}`,
        message: reason,
        organizationId,
        relatedEntityType: "organization",
        relatedEntityId: organizationId,
        status: "new",
        autoResolvable: true,
        autoResolveAction: "payment_received",
        metadata: {
          amountAtRiskCents: amountAtRisk,
          createdAt: clock.now().toISOString(),
        },
      };

      await storage.createSystemAlert(alert);
      logger.info(`[Dunning] Created revenue at risk alert for org ${organizationId}: $${formattedAmount}`);
    } catch (error) {
      logger.error(`[Dunning] Error creating revenue at risk alert for org ${organizationId}`, error);
    }
  }

  // -------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------

  private calculateNextRetryDate(attemptNumber: number): Date | null {
    const retryIndex = attemptNumber - 1;
    if (retryIndex >= DUNNING_CONFIG.retryScheduleDays.length) {
      return null;
    }

    const daysUntilRetry = DUNNING_CONFIG.retryScheduleDays[retryIndex];
    const nextRetry = clock.now();
    nextRetry.setDate(nextRetry.getDate() + daysUntilRetry);
    return nextRetry;
  }

  private getScheduledNotification(daysSinceFailure: number): { type: string; channel: string } | null {
    for (const notification of DUNNING_CONFIG.notificationSchedule) {
      if (daysSinceFailure === notification.dayOffset) {
        return {
          type: notification.type,
          channel: notification.channel,
        };
      }
    }
    return null;
  }
}

export const dunningService = new DunningService();
