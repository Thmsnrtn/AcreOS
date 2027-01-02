/**
 * T113 — Notification Preferences Service
 *
 * Per-user, per-org notification preferences.
 * Controls which events trigger email, SMS, and in-app notifications.
 *
 * NOTIFICATION_SCHEMA below is every event a stored choice may name. The
 * settings screen draws only the pairs a sender checks: LIVE_NOTIFICATIONS in
 * notificationLivePairs.ts.
 *
 * Exposed via:
 *   GET  /api/notifications/preferences        — get preferences
 *   PUT  /api/notifications/preferences        — update preferences
 *   GET  /api/notifications/preferences/schema — the switches that do something
 */

import { db } from "../db";
import { eq, inArray } from "drizzle-orm";
import { users, type AppearancePreferences, type UserNotificationPrefsShape } from "@shared/models/auth";
import { clock } from "../utils/clock";
import { hourIn, isQuietAt, quietWindow } from "../utils/quietHours";
import { LIVE_NOTIFICATIONS, type ChannelId } from "./notificationLivePairs";

export interface NotificationChannel {
  email: boolean;
  sms: boolean;
  push: boolean;
  inApp: boolean;
}

export interface NotificationCategory {
  id: string;
  label: string;
  description: string;
  events: NotificationEvent[];
}

export interface NotificationEvent {
  id: string;
  label: string;
  description: string;
  defaultChannels: NotificationChannel;
}

/** One row on the settings screen: an alert, and the channels its sender checks. */
interface NotificationRow extends NotificationEvent {
  channels: ChannelId[];
}

export interface UserNotificationPreferences {
  userId: string;
  organizationId: number;
  // Map from event ID to channel preferences (overrides default)
  overrides: Record<string, Partial<NotificationChannel>>;
  // Global mute
  globalMute: boolean;
  // Digest settings
  weeklyDigest: boolean;
  digestDay: "monday" | "tuesday" | "wednesday" | "thursday" | "friday";
  digestHour: number; // 0-23 UTC
  updatedAt: Date;
}

// Schema of all notification events
export const NOTIFICATION_SCHEMA: NotificationCategory[] = [
  {
    id: "deals",
    label: "Deals",
    description: "Deadlines on what you hold",
    events: [
      {
        id: "deal.offer_sent",
        label: "An offer goes out",
        description: "When an offer letter is sent to a seller",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "deal.status_changed",
        label: "A deal moves forward",
        description: "When one of your deals moves to a new stage",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "deal.closing_reminder",
        label: "A tax certificate's redemption deadline is near",
        description: "Once a day, from 7 days before the redemption deadline on a certificate you hold",
        defaultChannels: { email: true, sms: true, push: true, inApp: true },
      },
      {
        id: "deal.counter_received",
        label: "A seller counters your offer",
        description: "When a seller comes back with a different number",
        defaultChannels: { email: true, sms: true, push: true, inApp: true },
      },
    ],
  },
  {
    id: "leads",
    label: "Leads",
    description: "Sellers replying, and imports finishing",
    events: [
      {
        id: "lead.imported",
        label: "New leads finish importing",
        description: "One summary when a large file finishes importing in the background, not one alert per lead",
        defaultChannels: { email: false, sms: false, push: false, inApp: true },
      },
      {
        id: "lead.high_intent",
        label: "A seller looks ready to sell",
        description: "When the AI thinks a seller is ready to act — the ones to call first",
        defaultChannels: { email: true, sms: true, push: true, inApp: true },
      },
      {
        id: "lead.aged_out",
        label: "A lead goes quiet",
        description: "When a lead has had no activity for 60+ days",
        defaultChannels: { email: false, sms: false, push: false, inApp: true },
      },
      {
        id: "lead.responded",
        label: "A seller replies",
        description: "When a lead texts or emails you back. At most one email an hour for each lead",
        defaultChannels: { email: true, sms: true, push: true, inApp: true },
      },
    ],
  },
  {
    id: "campaigns",
    label: "Campaigns",
    description: "Your letters, texts, and emails going out — and how they're doing",
    events: [
      {
        id: "campaign.send_complete",
        label: "A campaign finishes sending",
        description: "When a round of letters, texts, or emails has all gone out",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "campaign.mail_failed",
        label: "A mailing didn't go out",
        description: "When letters or postcards you queued could not be mailed, or only some of them were",
        defaultChannels: { email: true, sms: false, push: false, inApp: true },
      },
      {
        id: "campaign.low_performance",
        label: "A campaign is underperforming",
        description: "When far fewer people than usual are opening or replying",
        defaultChannels: { email: true, sms: false, push: false, inApp: true },
      },
    ],
  },
  {
    id: "finance",
    label: "Finance",
    description: "Payments on the notes you hold",
    events: [
      {
        id: "finance.payment_due",
        label: "A payment is due in 7 days",
        description: "A heads-up one week before a note payment is due to you",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "finance.payment_missed",
        label: "A payment is missed",
        description: "When a payment on a note you hold is past due and past any grace period",
        defaultChannels: { email: true, sms: true, push: true, inApp: true },
      },
      {
        id: "finance.note_paid_off",
        label: "A note is paid off",
        description: "When a payment brings the balance of a note you hold to zero",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "finance.statement_not_sent",
        label: "A borrower's statement wasn't emailed",
        description: "When a borrower's monthly statement couldn't be emailed, and why",
        defaultChannels: { email: true, sms: false, push: false, inApp: true },
      },
      {
        // S-05 (P1-4b): borrower portal messages were a dead letter — the
        // lender was never told. This event is the per-user toggle the
        // borrower-message notification (push + in-app) consults; a stored
        // refusal (global mute or this event's push/inApp off) is honoured.
        id: "finance.borrower_message",
        label: "A borrower messages you",
        description: "When a borrower sends a message through their portal on a note you hold",
        defaultChannels: { email: false, sms: false, push: true, inApp: true },
      },
      {
        // B-2 (founder autopilot, 2026-11-16): a borrower's chargeback on the
        // lender's own Stripe account was invisible to RangeMeridian — the lender
        // was never told their books were under dispute. This event is the
        // per-user toggle the dispute notification (push + in-app) consults;
        // a stored refusal (global mute or this event's push/inApp off) is
        // honoured, exactly as for borrower messages.
        id: "finance.borrower_dispute",
        label: "A borrower's payment is disputed or returned",
        description: "When a borrower opens a chargeback on a payment for a note you hold, as its response deadline approaches, and when the bank declines or takes back an autopay payment",
        defaultChannels: { email: false, sms: false, push: true, inApp: true },
      },
      {
        id: "finance.rent_late",
        label: "Rent is late",
        description: "When rent on one of your leases is past due and past any grace period",
        defaultChannels: { email: true, sms: false, push: false, inApp: true },
      },
      {
        // 2026-12-29: its own switch, not the borrower's. A landlord with no
        // notes has no reason to look under a borrower's dispute.
        id: "finance.rent_dispute",
        label: "A tenant disputes a rent payment",
        description: "When a tenant disputes a card rent payment with their bank, and how the dispute ended",
        defaultChannels: { email: false, sms: false, push: true, inApp: true },
      },
      {
        // B-7 (founder autopilot, 2026-11-19): a lender's Stripe onboarding
        // can sit in `currentlyDue` for days with nobody told — P3-4's
        // settlement leg failed three times at that wall. This event is
        // the per-user toggle the 7-day stall notice (push + in-app)
        // consults; a stored refusal (global mute or this event's
        // push/inApp off) is honoured, exactly as for borrower disputes.
        // No email/SMS channel: a lender-facing reminder sent that way is
        // a customer send and goes through the outward-action rail, not
        // this notice.
        id: "finance.onboarding_stall",
        label: "Your Stripe onboarding is stalled",
        description: "When your Stripe account has been stuck in onboarding for 7 days and still needs details before you can take payments",
        defaultChannels: { email: false, sms: false, push: true, inApp: true },
      },
    ],
  },
  {
    id: "billing",
    label: "Billing",
    description: "Your RangeMeridian subscription and card",
    events: [
      {
        // Phase 3 W10 — SMS leg of the RangeMeridian subscription dunning sequence.
        // Defaults ON because a declined card is high-stakes and customers
        // usually want a heads-up. Owners can flip sms → false to opt out.
        // Throttled to one SMS per dunning sequence regardless of preference.
        id: "billing.dunning_sms",
        label: "Your card is declined — one text",
        description: "If your card fails, we text the account once, 3 days in, so it doesn't lapse. The account owner's switch decides",
        defaultChannels: { email: false, sms: true, push: false, inApp: false },
      },
    ],
  },
  {
    id: "pax",
    label: "Pax",
    description: "What Pax is waiting on you for",
    events: [
      {
        // Customer autonomy clarity program (AUTONOMY_SPEC.md §4.5). In-app +
        // email for an ask. Push is the urgent card (paxNudges.ts), which has
        // gone out by default since 2026-11: this said `false`, so the screen
        // showed a switch as off while the pushes arrived.
        id: "pax.needs_you",
        label: "Pax is waiting for your tap",
        description: "When Pax has drafted something that will not go out until you approve it",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
      {
        id: "pax.ask_expiring",
        label: "An ask expires in 2 hours",
        description: "A heads-up two hours before something waiting for your tap expires unanswered",
        defaultChannels: { email: false, sms: false, push: false, inApp: true },
      },
      {
        id: "pax.ask_expired",
        label: "An ask expired unanswered",
        description: "When something waiting for your tap expired — ask Pax to draft it again",
        defaultChannels: { email: false, sms: false, push: false, inApp: true },
      },
      {
        id: "pax.prompt_stopped",
        label: "A scheduled prompt stopped running",
        description: "When a plan limit stops your scheduled prompts, or one is turned off because the person who set it up left your team",
        defaultChannels: { email: true, sms: false, push: false, inApp: true },
      },
    ],
  },
  {
    id: "summaries",
    label: "Summary emails",
    description: "How your business is doing, sent to the account owner",
    events: [
      {
        id: "summary.daily_briefing",
        label: "Your daily email",
        description: "Every morning: your open deals, leads to call and what to do first. Sent to the account owner",
        defaultChannels: { email: true, sms: false, push: false, inApp: false },
      },
      {
        id: "summary.monthly_letter",
        label: "Your monthly letter from Pax",
        description: "On the 1st: what happened last month, and one thing to do next. Sent to the account owner",
        defaultChannels: { email: true, sms: false, push: false, inApp: false },
      },
    ],
  },
  {
    id: "system",
    label: "System",
    description: "Notices from the workflows you set up",
    events: [
      {
        id: "system.weekly_digest",
        label: "Your week in one email",
        description: "A weekly summary of your deals, leads, and money",
        defaultChannels: { email: true, sms: false, push: false, inApp: false },
      },
      {
        id: "system.ai_insight",
        label: "The AI spots an opportunity",
        description: "When the AI finds a market opening worth a look",
        defaultChannels: { email: false, sms: false, push: true, inApp: true },
      },
      {
        // The workflow engine's "Send Notification" step. In-app only: the
        // step writes a notification and sends no email, text or push.
        id: "system.workflow_notice",
        label: "One of your workflows posts a notice",
        description: "When a workflow in your account reaches a Send Notification step. It appears in RangeMeridian only",
        defaultChannels: { email: false, sms: false, push: false, inApp: true },
      },
      {
        id: "system.integration_error",
        label: "Something you rely on breaks",
        description: "When a connected service fails — payments, texting — and needs attention",
        defaultChannels: { email: true, sms: false, push: true, inApp: true },
      },
    ],
  },
];

// JC#11 — persist to users.notification_prefs (jsonb). Replaces the prior
// in-memory store. orgId is no longer part of the storage key because the
// matrix is per-user, not per-(user, org); the route layer still accepts
// it for API stability.
const DEFAULTS: Omit<UserNotificationPreferences, "userId" | "organizationId" | "updatedAt"> = {
  overrides: {},
  globalMute: false,
  weeklyDigest: true,
  digestDay: "monday",
  digestHour: 9,
};

export const notificationPrefsService = {
  /** The settings screen's rows: only alerts with a sender, only the channels it checks. */
  getSchema(): Array<Omit<NotificationCategory, "events"> & { events: NotificationRow[] }> {
    return NOTIFICATION_SCHEMA.map((category) => ({
      ...category,
      events: category.events.flatMap((event) =>
        LIVE_NOTIFICATIONS.filter((live) => live.eventId === event.id).map((live) => ({ ...event, ...live.alert, channels: live.channels })),
      ),
    })).filter((category) => category.events.length > 0);
  },

  /**
   * Resolve the push channel for MANY users at once (org fan-out).
   *
   * Returns a Map keyed by userId: `true` = push allowed for `eventId`,
   * `false` = push refused. A user with no stored row, or whose preferences
   * cannot be read, gets NO entry — absence is not a refusal, and the caller
   * decides what absence means (notification fan-out SENDS on absence: a user
   * who never opened the settings page lives on the event's schema defaults,
   * and a transient read failure must not silently mute an org).
   *
   * The per-user rules themselves are not re-implemented here: globalMute
   * refuses everything, and so do the person's quiet hours; an explicit per-event push override wins; otherwise
   * the event's `defaultChannels.push` from NOTIFICATION_SCHEMA decides.
   * Unknown event ids resolve against the schema only (no override can name
   * them), so an event with no schema row gets entries of `false`.
   *
   * `options.defaultWhenNoOverride`, when provided, replaces the schema
   * default in the no-override case (globalMute and explicit overrides are
   * unaffected). It exists for callers whose shipped behaviour predates the
   * schema default for their event — see orgPushFanout's family map for the
   * one deliberate use.
   */
  async getPushEligibility(
    userIds: string[],
    eventId: string,
    options?: { defaultWhenNoOverride?: boolean }
  ): Promise<Map<string, boolean>> {
    const eligibility = new Map<string, boolean>();
    const uniqueIds = [...new Set(userIds.filter((id) => typeof id === "string" && id.length > 0))];
    if (uniqueIds.length === 0) return eligibility;

    let schemaDefault: boolean | undefined;
    for (const category of NOTIFICATION_SCHEMA) {
      for (const event of category.events) {
        if (event.id === eventId) schemaDefault = event.defaultChannels.push;
      }
    }

    let rows: Array<{ id: string; notificationPrefs: unknown; appearancePreferences?: AppearancePreferences | null }> = [];
    try {
      rows = await db
        .select({ id: users.id, notificationPrefs: users.notificationPrefs, appearancePreferences: users.appearancePreferences })
        .from(users)
        .where(inArray(users.id, uniqueIds));
    } catch {
      // No rows read → every caller sees absence. A broken prefs read must
      // never masquerade as a mute (see the contract above).
      return eligibility;
    }

    for (const row of rows) {
      const stored = (row.notificationPrefs ?? {}) as UserNotificationPrefsShape;
      const saved = row.appearancePreferences?.notificationQuietHours;
      const quiet = quietWindow(saved);
      // A window saved before the zone was kept reads in the zone a new organization starts in.
      const isQuiet = quiet !== null && isQuietAt(quiet, hourIn(saved?.timezone ?? "America/New_York", clock.now()));
      if (stored.globalMute || isQuiet) {
        eligibility.set(row.id, false);
        continue;
      }
      const override = stored.overrides?.[eventId];
      if (override && override.push !== undefined) {
        eligibility.set(row.id, override.push);
        continue;
      }
      const fallback = options?.defaultWhenNoOverride ?? schemaDefault;
      if (fallback !== undefined) eligibility.set(row.id, fallback);
    }
    return eligibility;
  },

  async getPreferences(userId: string, orgId: number): Promise<UserNotificationPreferences> {
    const [row] = await db
      .select({ notificationPrefs: users.notificationPrefs, updatedAt: users.updatedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    const stored = row?.notificationPrefs ?? {};
    return {
      userId,
      organizationId: orgId,
      overrides: stored.overrides ?? DEFAULTS.overrides,
      globalMute: stored.globalMute ?? DEFAULTS.globalMute,
      weeklyDigest: stored.weeklyDigest ?? DEFAULTS.weeklyDigest,
      digestDay: stored.digestDay ?? DEFAULTS.digestDay,
      digestHour: stored.digestHour ?? DEFAULTS.digestHour,
      updatedAt: row?.updatedAt ?? clock.now(),
    };
  },

  async updatePreferences(
    userId: string,
    orgId: number,
    updates: Partial<UserNotificationPreferences>
  ): Promise<UserNotificationPreferences> {
    const current = await this.getPreferences(userId, orgId);
    const merged = {
      overrides: updates.overrides ?? current.overrides,
      globalMute: updates.globalMute ?? current.globalMute,
      weeklyDigest: updates.weeklyDigest ?? current.weeklyDigest,
      digestDay: updates.digestDay ?? current.digestDay,
      digestHour: updates.digestHour ?? current.digestHour,
    };

    await db
      .update(users)
      .set({ notificationPrefs: merged, updatedAt: clock.now() })
      .where(eq(users.id, userId));

    return {
      userId,
      organizationId: orgId,
      ...merged,
      updatedAt: clock.now(),
    };
  },

  /**
   * Check if a specific event should trigger a channel for a user.
   * Async because preferences live in the DB now.
   */
  async shouldNotify(
    userId: string,
    orgId: number,
    eventId: string,
    channel: keyof NotificationChannel
  ): Promise<boolean> {
    const prefs = await this.getPreferences(userId, orgId);
    if (prefs.globalMute) return false;

    const override = prefs.overrides[eventId];
    if (override && override[channel] !== undefined) {
      return override[channel] as boolean;
    }

    for (const category of NOTIFICATION_SCHEMA) {
      for (const event of category.events) {
        if (event.id === eventId) {
          return event.defaultChannels[channel];
        }
      }
    }

    return false;
  },
};
