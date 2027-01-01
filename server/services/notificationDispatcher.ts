/**
 * Notification Dispatcher — Phase D
 *
 * Routes events to the correct notification channel based on:
 * 1. Event type → channel mapping (defaults)
 * 2. Founder preferences (overrides defaults)
 *
 * Delivery honesty (Wave A, "Nothing lies"):
 * - Every notification is persisted to the `notifications` table (write-through)
 *   so the tray survives restarts/deploys — the in-memory array is only a cache.
 * - Channels without a real delivery rail (SMS / email / push — Wave C wires
 *   them) record `channel_unavailable`, NEVER `sent`. The in-app leg (WebSocket
 *   toast + persisted tray row) is the honest fallback that always carries the
 *   notification.
 */

import { wsServer } from "../websocket";
import { broadcastToOrgAbout } from "./orgBroadcast";
import { logger } from "../utils/logger";
import { appOrigin } from "../utils/appOrigin";
import { longDate } from "@shared/dates/calendar";
import { formatCents } from "@shared/finance/cents";
import { formatPaxTime, PAX_LABELS } from "@shared/pax-glossary";
import {
  arbitrateFounderInterrupt,
  recordDeferredInterrupt,
  type ArbiterDecision,
} from "./founderInterruptArbiter";
import { clock } from "../utils/clock";
import type { NoticeSubject } from "./noticeLeadScope";

// ─── Types ───────────────────────────────────────────────────────────────────

interface NotificationEvent {
  eventType: string;
  channel: string;
  payload: Record<string, any>;
  priority: number;
  orgId?: number;
  timestamp?: Date | string;
}

interface ChannelConfig {
  defaultChannel: "in_app" | "email" | "sms" | "push";
  urgentChannel?: "sms" | "push";
  label: string;
  /**
   * Jarvis 2.2 — constitutional decision class of the FOUNDER-facing legs
   * (founder broadcast + SMS + email), mapped EXPLICITLY per event: events
   * with an urgentChannel (escalation / approval / conflict) are Class B;
   * everything else is Class C (never interrupts the founder). The org
   * broadcast is customer-facing and never arbitrated.
   */
  founderClass: "B" | "C";
}

/**
 * Honest per-channel delivery status (Wave A):
 * - `sent`                — the leg actually executed against a real rail
 * - `failed`              — the leg was attempted and errored
 * - `channel_unavailable` — no real delivery rail exists for this channel yet
 *                           (SMS/email/push until Wave C); nothing was sent
 * - `suppressed`          — the interrupt arbiter deliberately held the
 *                           founder-facing leg (deferral/suppression/failure)
 */
export type ChannelDeliveryStatus = "sent" | "failed" | "channel_unavailable" | "suppressed";

// ─── Event → Channel Mapping ─────────────────────────────────────────────────

const EVENT_CHANNEL_MAP: Record<string, ChannelConfig> = {
  "deal:discovered": { defaultChannel: "in_app", label: "New Deal Found", founderClass: "C" },
  "deal:closed": { defaultChannel: "email", label: "Deal Closed", founderClass: "C" },
  "agent:escalation": { defaultChannel: "in_app", urgentChannel: "sms", label: "Agent Escalation", founderClass: "B" },
  "agent:decision": { defaultChannel: "in_app", label: "Agent Decision", founderClass: "C" },
  "approval:requested": { defaultChannel: "in_app", urgentChannel: "sms", label: "Approval Needed", founderClass: "B" },
  "job:failed": { defaultChannel: "in_app", label: "Job Failed", founderClass: "C" },
  "revenue:milestone": { defaultChannel: "email", label: "Revenue Milestone", founderClass: "C" },
  "briefing:ready": { defaultChannel: "in_app", label: "Daily Briefing Ready", founderClass: "C" },
  "agent:conflict": { defaultChannel: "in_app", urgentChannel: "sms", label: "Agent Conflict", founderClass: "B" },
  "market:alert": { defaultChannel: "in_app", label: "Market Alert", founderClass: "C" },
  "rent:late": { defaultChannel: "in_app", label: "Rent is past due", founderClass: "C" },
  "note:payment_overdue": { defaultChannel: "in_app", label: "A note payment is past due", founderClass: "C" },
  // Customer autonomy clarity program (AUTONOMY_SPEC.md §4.5): the three
  // Pax ask events. CUSTOMER-facing — dispatched through dispatchPaxAskEvent
  // below (org members' own trays + email by their own preferences), never
  // through dispatch()'s founder tray, and never through the founder
  // `approval:requested` stub above. Class C: a customer's ask is not a
  // founder interrupt.
  "pax:needs_you": { defaultChannel: "in_app", label: PAX_LABELS.queue, founderClass: "C" },
  "pax:ask_expiring": { defaultChannel: "in_app", label: "An ask expires soon", founderClass: "C" },
  "pax:ask_expired": { defaultChannel: "in_app", label: PAX_LABELS.expiredAsk, founderClass: "C" },
};

// ── Customer-facing Pax ask events ───────────────────────────────────────────

export type PaxAskEventType = "pax:needs_you" | "pax:ask_expiring" | "pax:ask_expired";

/** NOTIFICATION_SCHEMA event id (the per-user preference key) for each Pax event. */
const PAX_EVENT_PREFERENCE: Record<PaxAskEventType, string> = {
  "pax:needs_you": "pax.needs_you",
  "pax:ask_expiring": "pax.ask_expiring",
  "pax:ask_expired": "pax.ask_expired",
};

/** Where every Pax ask notification deep-links: Today's queue renders the same card. */
const PAX_ASK_ACTION_URL = "/today";

/** A path is a link inside the app and nothing at all inside an email. */
const absoluteUrl = (path: string) => `${appOrigin()}${path}`;

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The one email send in this file: the platform writing to its own user, never to a counterparty. */
async function emailTeammate(
  orgId: number,
  { idempotencyKey: key, ...mail }: { to: string; subject: string; text: string; html: string; idempotencyKey?: string; transactional?: boolean },
) {
  const { emailService } = await import("./emailService");
  return emailService.sendEmail({ ...mail, purpose: "system", organizationId: orgId, idempotencyKey: key });
}

export interface PaxAskEvent {
  type: PaxAskEventType;
  orgId: number;
  /** Live asks waiting after this event (needs_you). */
  count?: number;
  pendingActionId?: number;
  /** The card's verb line ("Text Bill Thompson"), when the caller has it. */
  summary?: string | null;
  expiresAt?: Date | null;
  /** IANA zone for the expiry line; the org's. */
  timeZone?: string;
}

export interface PaxAskDelivery {
  /** Members who got a persisted in-app row. */
  inApp: number;
  /** Members whose email the provider ACCEPTED. */
  email: number;
  /** Members skipped by their own preferences, or with no address. */
  skipped: number;
  /** Legs attempted and errored (never counted as delivered). */
  failed: number;
}

function paxAskCopy(event: PaxAskEvent): { title: string; message: string } {
  const summary = typeof event.summary === "string" && event.summary.trim() ? event.summary.trim() : null;
  switch (event.type) {
    case "pax:needs_you": {
      const n = typeof event.count === "number" ? event.count : null;
      const title = n !== null ? `${PAX_LABELS.queue} (${n})` : PAX_LABELS.queue;
      return { title, message: summary ?? PAX_LABELS.queue };
    }
    case "pax:ask_expiring": {
      const when = event.expiresAt ? ` — expires ${formatPaxTime(event.expiresAt, event.timeZone)}` : "";
      return { title: "An ask expires soon", message: `${summary ?? "Something waiting for your tap"}${when}` };
    }
    case "pax:ask_expired":
      return { title: PAX_LABELS.expiredAsk, message: summary ?? PAX_LABELS.expiredAsk };
  }
}


// ─── Notification Storage (in-app history) ───────────────────────────────────

export interface StoredNotification {
  id: string;
  eventType: string;
  title: string;
  message: string;
  priority: number;
  channel: string;
  read: boolean;
  createdAt: string;
  payload: Record<string, any>;
  /** Honest per-leg delivery record (Wave A). */
  delivery: Record<string, ChannelDeliveryStatus>;
  /** True once the row is in the `notifications` table (survives restart). */
  persisted: boolean;
  /** DB row id in the `notifications` table, when persisted. */
  dbId?: number;
}

const MAX_NOTIFICATIONS = 200;
/** Tray reads older than this trigger a background DB reconcile. */
const REFRESH_INTERVAL_MS = 15_000;
/** Marker so hydration only pulls rows this dispatcher wrote. */
const METADATA_SOURCE = "notification_dispatcher";

// ─── Service ─────────────────────────────────────────────────────────────────

export class NotificationDispatcher {
  /**
   * Write-through cache over the `notifications` table. The DB row is the
   * source of truth (survives restart/deploy — module-state pin, audit
   * 2026-07-07, resolved Wave A); this array only serves the sync tray API.
   */
  private store: StoredNotification[] = [];
  private lastRefreshAt = 0;
  private recipient: { orgId: number; userId: string } | null = null;
  private readonly hydration: Promise<void>;

  constructor() {
    // Hydrate the tray cache from the DB so a restart loses nothing that was
    // persisted. Fail-open with a logged error: the tray degrades to
    // memory-only, it never blocks startup.
    this.hydration = this.refreshFromDb("hydrate");
  }

  /** Resolves when initial DB hydration has completed (success or logged failure). */
  whenReady(): Promise<void> {
    return this.hydration;
  }

  /**
   * Dispatch a notification event to the appropriate channels.
   */
  async dispatch(event: NotificationEvent): Promise<void> {
    const config = EVENT_CHANNEL_MAP[event.eventType];
    const channel = config?.defaultChannel ?? "in_app";
    const label = config?.label ?? event.eventType;
    const isUrgent = event.priority <= 2;

    // Build notification
    const notification: StoredNotification = {
      id: `notif_${clock.nowMs()}_${Math.random().toString(36).slice(2, 8)}`,
      eventType: event.eventType,
      title: label,
      message: this.buildMessage(event),
      priority: event.priority,
      channel: event.channel,
      read: false,
      createdAt: clock.now().toISOString(),
      payload: event.payload,
      delivery: {},
      persisted: false,
    };

    // Store in the tray cache (pull-based in-app leg — always available)
    this.store.unshift(notification);
    if (this.store.length > MAX_NOTIFICATIONS) {
      this.store.length = MAX_NOTIFICATIONS;
    }
    notification.delivery.in_app = "sent";

    // Jarvis 2.2 — the FOUNDER-facing legs (founder broadcast + SMS + email)
    // route through the interrupt arbiter. The org broadcast (customer-facing)
    // and the in-app history store (pull-based tray) are untouched. Fails
    // CLOSED-quiet: an arbiter failure suppresses the founder legs with a
    // log — it never blocks the customer-facing path and never spams.
    const founderClass = config?.founderClass ?? "C"; // unmapped events → C
    let founderLegsAllowed = false;
    try {
      const decision: ArbiterDecision = await arbitrateFounderInterrupt({
        source: "notification_dispatcher",
        interruptClass: founderClass,
        channel: "founder_broadcast",
        subject: label,
        body: notification.message,
        metadata: {
          eventType: event.eventType,
          priority: event.priority,
          organizationId: event.orgId,
        },
      });
      founderLegsAllowed = decision.outcome === "deliver";
      if (decision.outcome === "defer_next_pulse" || decision.outcome === "defer_to_letter") {
        await recordDeferredInterrupt(
          {
            source: "notification_dispatcher",
            interruptClass: founderClass,
            channel: "founder_broadcast",
            subject: label,
            body: notification.message,
            metadata: { eventType: event.eventType, priority: event.priority, organizationId: event.orgId },
          },
          decision,
        );
      }
    } catch (err) {
      logger.error(
        `[notification-dispatcher] interrupt arbiter threw for ${event.eventType} — founder legs fail CLOSED-quiet`,
        err instanceof Error ? err : undefined,
      );
      founderLegsAllowed = false;
    }

    // Route to channels, recording an HONEST status per leg. A channel with
    // no real rail is `channel_unavailable`, never `sent` — the in-app leg
    // above is the degrade path that actually carries the notification.
    try {
      // Customer-facing org broadcast — always, never arbitrated.
      const orgStatus = await this.sendInAppOrg(event, notification);
      if (orgStatus) notification.delivery.in_app_org = orgStatus;

      const wantsSms = isUrgent && config?.urgentChannel === "sms";
      const wantsPush = isUrgent && config?.urgentChannel === "push";
      const wantsEmail = channel === "email" || (isUrgent && channel !== "sms");

      if (founderLegsAllowed) {
        notification.delivery.in_app_founder = await this.sendInAppFounder(event, notification);

        if (wantsSms) notification.delivery.sms = this.recordChannelUnavailable("sms", notification);
        if (wantsPush) notification.delivery.push = this.recordChannelUnavailable("push", notification);
        if (wantsEmail) notification.delivery.email = this.recordChannelUnavailable("email", notification);
        // Defensive: a default channel pointing at an unwired rail degrades
        // to the in-app leg with honest status, same as above.
        if ((channel === "sms" || channel === "push") && !notification.delivery[channel]) {
          notification.delivery[channel] = this.recordChannelUnavailable(channel, notification);
        }
      } else {
        // Arbiter held the founder legs — record the hold, don't pretend.
        notification.delivery.in_app_founder = "suppressed";
        if (wantsSms) notification.delivery.sms = "suppressed";
        if (wantsPush) notification.delivery.push = "suppressed";
        if (wantsEmail) notification.delivery.email = "suppressed";
      }
    } catch (err) {
      logger.error(`[notification-dispatcher] Error dispatching ${event.eventType}`, err);
    }

    // Persist with the final delivery record so the tray (and the honest
    // statuses) survive restart. Fail-open with a loud log: a DB outage
    // degrades to memory-only, it never blocks dispatch.
    await this.persist(event, notification);
  }

  /**
   * In-app notification via WebSocket toast — customer-facing org broadcast.
   */
  private async sendInAppOrg(
    event: NotificationEvent,
    notification: StoredNotification,
  ): Promise<ChannelDeliveryStatus | undefined> {
    if (!event.orgId) return undefined;
    try {
      const said = [event.payload, notification.title, notification.message];
      const sent = await broadcastToOrgAbout(event.orgId, { kind: "payload", data: said }, "notification", {
        id: notification.id,
        title: notification.title,
        message: notification.message,
        priority: event.priority,
        eventType: event.eventType,
        actionUrl: this.getActionUrl(event),
        createdAt: notification.createdAt,
      });
      return sent ? "sent" : "failed";
    } catch (err) {
      logger.error(
        `[notification-dispatcher] org broadcast failed for ${event.eventType}`,
        err instanceof Error ? err : undefined,
      );
      return "failed";
    }
  }

  /**
   * In-app notification via WebSocket toast — founder-facing broadcast
   * (arbitrated; Jarvis 2.2).
   */
  private async sendInAppFounder(
    event: NotificationEvent,
    notification: StoredNotification,
  ): Promise<ChannelDeliveryStatus> {
    try {
      wsServer.broadcast("founder:activity", "notification", {
        id: notification.id,
        title: notification.title,
        message: notification.message,
        priority: event.priority,
        eventType: event.eventType,
        actionUrl: this.getActionUrl(event),
      });
      return "sent";
    } catch (err) {
      logger.error(
        `[notification-dispatcher] founder broadcast failed for ${event.eventType}`,
        err instanceof Error ? err : undefined,
      );
      return "failed";
    }
  }

  /**
   * SMS / email / push have NO delivery rail wired here yet (Wave C owns the
   * rails). Record `channel_unavailable` honestly — never claim `sent`,
   * never log "queued". The in-app leg carries the notification instead.
   */
  private recordChannelUnavailable(
    channel: "sms" | "email" | "push",
    notification: StoredNotification,
  ): ChannelDeliveryStatus {
    logger.warn(
      `[notification-dispatcher] ${channel} rail not wired — recording channel_unavailable for "${notification.title}"; nothing was sent on ${channel}, the in-app leg carries this notification`,
    );
    return "channel_unavailable";
  }

  // ─── Persistence (notifications table — source of truth) ──────────────────

  /**
   * Resolve the founder recipient the dispatcher tray persists under. The
   * tray is the founder's pull-based surface, so rows are keyed to the
   * founder's primary org + user id; the originating customer org (if any)
   * rides along in metadata.sourceOrgId.
   */
  private async resolveRecipient(): Promise<{ orgId: number; userId: string }> {
    if (this.recipient) return this.recipient;
    const { getFounderPrimaryOrgId, getFounderUserIds } = await import("./founder");
    const orgId = await getFounderPrimaryOrgId();
    const userIds = await getFounderUserIds();
    this.recipient = { orgId, userId: userIds[0] ?? "founder" };
    return this.recipient;
  }

  private async persist(event: NotificationEvent, notification: StoredNotification): Promise<void> {
    try {
      const { storage } = await import("../storage");
      const recipient = await this.resolveRecipient();
      const row = await storage.createNotification({
        organizationId: recipient.orgId,
        userId: recipient.userId,
        type: notification.eventType,
        title: notification.title,
        message: notification.message,
        metadata: {
          source: METADATA_SOURCE,
          trayId: notification.id,
          priority: notification.priority,
          channel: notification.channel,
          payload: notification.payload,
          delivery: notification.delivery,
          sourceOrgId: event.orgId ?? null,
        },
      });
      notification.dbId = row.id;
      notification.persisted = true;
    } catch (err) {
      notification.persisted = false;
      logger.error(
        `[notification-dispatcher] failed to persist ${event.eventType} to the notifications table — this notification will NOT survive a restart`,
        err instanceof Error ? err : undefined,
      );
    }
  }

  /**
   * Reconcile the tray cache from the `notifications` table. Local-only
   * (unpersisted) items are kept; a locally-set read flag wins over a stale
   * DB row (the read write-back is fire-and-forget).
   */
  private async refreshFromDb(reason: string): Promise<void> {
    try {
      const { storage } = await import("../storage");
      const recipient = await this.resolveRecipient();
      const rows = await storage.getNotifications(recipient.orgId, recipient.userId, false);

      const fromDb: StoredNotification[] = rows
        .filter((r) => (r.metadata as any)?.source === METADATA_SOURCE)
        .map((r) => {
          const m = (r.metadata ?? {}) as Record<string, any>;
          return {
            id: typeof m.trayId === "string" ? m.trayId : String(r.id),
            dbId: r.id,
            eventType: r.type,
            title: r.title,
            message: r.message ?? "",
            priority: typeof m.priority === "number" ? m.priority : 3,
            channel: typeof m.channel === "string" ? m.channel : "in_app",
            read: !!r.isRead,
            createdAt:
              r.createdAt instanceof Date
                ? r.createdAt.toISOString()
                : String(r.createdAt ?? clock.now().toISOString()),
            payload: (m.payload as Record<string, any>) ?? {},
            delivery: (m.delivery as Record<string, ChannelDeliveryStatus>) ?? {},
            persisted: true,
          };
        });

      const byId = new Map<string, StoredNotification>(fromDb.map((n) => [n.id, n]));
      for (const local of this.store) {
        const dbItem = byId.get(local.id);
        if (!dbItem) {
          byId.set(local.id, local);
        } else if (local.read && !dbItem.read) {
          dbItem.read = true;
        }
      }

      this.store = [...byId.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_NOTIFICATIONS);
      this.lastRefreshAt = clock.nowMs();
    } catch (err) {
      logger.error(
        `[notification-dispatcher] ${reason}: failed to load persisted notifications — serving the in-memory view only`,
        err instanceof Error ? err : undefined,
      );
    }
  }

  // ─── Message / URL builders ────────────────────────────────────────────────

  /**
   * Build human-readable notification message from event payload
   */
  private buildMessage(event: NotificationEvent): string {
    const p = event.payload ?? {};

    switch (event.eventType) {
      case "deal:discovered":
        return `New deal found: ${p.address ?? p.propertyAddress ?? "Unknown"} — $${p.price?.toLocaleString() ?? "N/A"}`;
      case "deal:closed":
        return `Deal closed: ${p.address ?? "Unknown"} for $${p.amount?.toLocaleString() ?? p.price?.toLocaleString() ?? "N/A"}`;
      case "agent:escalation":
        return `${p.agent ?? "Agent"} needs your input: ${p.reason ?? p.description ?? "Review required"}`;
      case "agent:decision":
        return `${p.agent ?? "Agent"} decided: ${p.decision ?? p.description ?? "Action taken"}`;
      case "approval:requested":
        return `Approval needed: ${p.description ?? p.action ?? "Review request"}`;
      case "job:failed":
        return `Job failed: ${p.jobName ?? "Unknown"} — ${p.error ?? "Check logs"}`;
      case "revenue:milestone":
        return `Revenue milestone: $${p.amount?.toLocaleString() ?? "N/A"} — ${p.description ?? ""}`;
      case "briefing:ready":
        return `Your daily briefing is ready. ${p.highlights ?? ""}`;
      case "agent:conflict":
        return `Agents disagree: ${p.topic ?? p.description ?? "Needs resolution"}`;
      case "market:alert":
        return `Market alert for ${p.county ?? p.market ?? "your area"}: ${p.description ?? p.message ?? ""}`;
      // No names here: this line also goes to the operator's own tray. The
      // notice in the bell says who (teamNotices.ts).
      case "rent:late":
        return `${formatCents(p.outstandingCents)} was due ${longDate(p.dueDate)}. Open Rent Roll to see which lease.`;
      case "note:payment_overdue":
        return `It was due ${longDate(p.dueDate)}. Open Finance to see which note.`;
      case "pax:needs_you":
      case "pax:ask_expiring":
      case "pax:ask_expired":
        return paxAskCopy({ ...p, type: event.eventType as PaxAskEventType, orgId: event.orgId ?? 0 }).message;
      default:
        return p.message ?? p.description ?? `${event.eventType} event occurred`;
    }
  }

  /**
   * Map events to action URLs in the frontend
   */
  private getActionUrl(event: NotificationEvent): string {
    switch (event.eventType) {
      case "deal:discovered":
      case "deal:closed":
        return "/deals";
      case "agent:escalation":
      case "agent:decision":
      case "agent:conflict":
        return "/board-of-directors";
      case "approval:requested":
        // The decision queue lives on Today (DEFECT-0148).
        return "/today";
      case "job:failed":
        return "/job-health";
      case "revenue:milestone":
        return "/agent-performance";
      case "briefing:ready":
        return "/today";
      case "market:alert":
        return "/market-intelligence";
      case "rent:late":
        return "/rent-roll";
      case "note:payment_overdue":
        return "/finance";
      case "pax:needs_you":
      case "pax:ask_expiring":
      case "pax:ask_expired":
        return PAX_ASK_ACTION_URL;
      default:
        return "/sovereign";
    }
  }

  // ─── Tray API (sync — served from the write-through cache) ────────────────

  /**
   * Get stored in-app notifications (for notification tray). Served from the
   * cache; a throttled background reconcile keeps the cache converging on
   * the DB (other machines' writes appear within one tray poll).
   */
  getNotifications(limit: number = 50): StoredNotification[] {
    if (clock.nowMs() - this.lastRefreshAt > REFRESH_INTERVAL_MS) {
      this.lastRefreshAt = clock.nowMs();
      void this.refreshFromDb("tray-read");
    }
    return this.store.slice(0, limit);
  }

  /**
   * Mark a notification as read. Updates the cache synchronously and writes
   * the read flag back to the DB fire-and-forget (poll/refresh reconciles).
   */
  markAsRead(notificationId: string): boolean {
    const notif = this.store.find((n) => n.id === notificationId);
    if (!notif) return false;
    notif.read = true;
    if (notif.dbId != null) {
      const dbId = notif.dbId;
      void import("../storage")
        .then(({ storage }) => storage.markNotificationRead(dbId))
        .catch((err) =>
          logger.error(
            `[notification-dispatcher] failed to persist read state for notification ${notificationId}`,
            err instanceof Error ? err : undefined,
          ),
        );
    }
    return true;
  }

  /**
   * Get unread count
   */
  getUnreadCount(): number {
    return this.store.filter((n) => !n.read).length;
  }
}

export const notificationDispatcher = new NotificationDispatcher();

/**
 * Deliver a Pax ask event to the CUSTOMER org (AUTONOMY_SPEC.md §4.5).
 *
 * Three honest legs, none of them the founder tray:
 *   1. a persisted `notifications` row per ACTIVE member whose own
 *      preferences allow the in-app leg for this event;
 *   2. a WebSocket "notification" toast (the same event the inbox badge and
 *      the tray already listen to);
 *   3. a system-lane email per member whose preferences allow email — the
 *      platform sender talking to its own user (BYO rule intact) — counted
 *      only when the provider accepted it.
 * A member limited to their own assigned leads is left out of all three when
 * the ask is about someone else's lead (noticeLeadScope.ts).
 * Push is never attempted here: the push under `pax.needs_you` is the urgent
 * card's (paxNudges.ts), a different alert with its own switch.
 *
 * Never throws into the caller: an ask that was proposed or expired is a
 * fact already; a notification that failed is logged and counted `failed`.
 *
 * Callers (wave 1): the kernel on a genuinely NEW pending_actions row
 * (proposePendingAction → needs_you), and the expiry sweep
 * (server/jobs/pendingActionExpiryJob.ts → ask_expired / ask_expiring).
 */
export async function dispatchPaxAskEvent(event: PaxAskEvent): Promise<PaxAskDelivery> {
  const delivery: PaxAskDelivery = { inApp: 0, email: 0, skipped: 0, failed: 0 };
  const preferenceId = PAX_EVENT_PREFERENCE[event.type];
  // The count is the organization's. A member limited to their own leads sees
  // fewer asks than that, so they are told one is waiting and not how many.
  const copyFor = (member: { limited: boolean }) => paxAskCopy(member.limited ? { ...event, count: undefined } : event);

  // Leg 1 — persisted in-app row per active member, by their own preference.
  // Lazy: the preferences service opens the db module; this dispatcher is
  // imported at boot by modules that must stay off the db graph.
  const about: NoticeSubject =
    event.pendingActionId != null ? { kind: "pax_ask", pendingActionId: event.pendingActionId } : { kind: "no_record" };
  const { notificationPrefsService } = await import("./notificationPreferences");
  const { notifyActiveMembersInApp } = await import("./orgMemberNotices");
  const { members, withheld, membersRead, ...inAppLeg } = await notifyActiveMembersInApp(event.orgId, preferenceId, about, (member) => ({
    type: preferenceId,
    ...copyFor(member),
    entityType: event.pendingActionId != null ? "pending_action" : null,
    entityId: event.pendingActionId ?? null,
    metadata: {
      source: "pax_ask",
      eventType: event.type,
      actionUrl: PAX_ASK_ACTION_URL,
      count: member.limited ? null : (event.count ?? null),
      pendingActionId: event.pendingActionId ?? null,
    },
  }));
  delivery.inApp += inAppLeg.inApp;
  delivery.skipped += inAppLeg.skipped;
  delivery.failed += inAppLeg.failed;

  // Leg 2 — WebSocket toast (best-effort; a WS failure never fails the event).
  // The whole org at once when everyone may be told, one member at a time when
  // someone was left out. With no member list there is no telling who is
  // limited, so an ask about a record goes to nobody by this leg.
  try {
    const toast = (member: { limited: boolean }) => ({
      id: `pax_${event.type}_${event.pendingActionId ?? "count"}_${clock.nowMs()}`,
      ...copyFor(member),
      priority: 3,
      eventType: event.type,
      actionUrl: PAX_ASK_ACTION_URL,
      createdAt: clock.now().toISOString(),
    });
    if (membersRead ? withheld === 0 : about.kind === "no_record") {
      const limited = new Set(members.filter((m) => m.limited).map((m) => m.userId));
      if (limited.size === 0) wsServer.broadcastToOrg(event.orgId, "notification", toast({ limited: !membersRead }));
      else {
        wsServer.broadcastToOrg(event.orgId, "notification", toast({ limited: false }), (userId) => !limited.has(userId));
        wsServer.broadcastToOrg(event.orgId, "notification", toast({ limited: true }), (userId) => limited.has(userId));
      }
    } else {
      for (const member of members) wsServer.sendToUser(event.orgId, member.userId, "notification", toast(member));
    }
  } catch (err) {
    logger.warn(
      `[notification-dispatcher] live toast for ${event.type} failed (tray rows still written)`,
      err instanceof Error ? err : undefined,
    );
  }

  for (const member of members) {
    // Leg 3 — system-lane email, by the member's own preference. Counted
    // ONLY when the provider accepted it; no address or no rail → skipped.
    try {
      if (!(await notificationPrefsService.shouldNotify(member.userId, event.orgId, preferenceId, "email"))) {
        continue;
      }
      if (!member.email) {
        delivery.skipped++;
        continue;
      }
      const { title, message } = copyFor(member);
      const result = await emailTeammate(event.orgId, {
        to: member.email,
        subject: title,
        text: `${message}\n\nOpen Today: ${absoluteUrl(PAX_ASK_ACTION_URL)}`,
        html: `<p>${escapeHtml(message)}</p><p><a href="${absoluteUrl(PAX_ASK_ACTION_URL)}">Open Today</a></p>`,
        ...(event.pendingActionId != null
          ? { idempotencyKey: `pax-ask:${event.type}:${event.pendingActionId}:${member.userId}` }
          : {}),
      });
      if (result.success) delivery.email++;
      else {
        delivery.failed++;
        logger.warn(
          `[notification-dispatcher] email for ${event.type} NOT delivered to user ${member.userId}: ${result.error ?? "no email provider configured"}`,
        );
      }
    } catch (err) {
      delivery.failed++;
      logger.error(
        `[notification-dispatcher] email leg for ${event.type} threw for user ${member.userId}`,
        err instanceof Error ? err : undefined,
      );
    }
  }

  return delivery;
}

/** One thing that happened, as the bell and the email both tell it. */
export interface TeamNoticeItem {
  about: NoticeSubject;
  title: string;
  message: string;
  /** Where the record opens: a path in the app. */
  path: string;
  entityType: string;
  /** Null for a record whose id is not an integer; `path` still opens it. */
  entityId: number | null;
}

interface TeamNotice {
  orgId: number;
  /** NOTIFICATION_SCHEMA event id: each person's switch for it decides. */
  eventId: string;
  /** What happened, once: a second dispatch with this key sends no second email. */
  key: string;
  /** Set for something that comes in bursts: at most one email an hour per person for this subject. */
  hourlySubject?: string;
  items: TeamNoticeItem[];
  /** The email's subject line when it carries several items. */
  summary?: (count: number) => string;
}

/** More than this in one email is a list nobody reads; the rest are in the app. */
const EMAIL_ITEM_LIMIT = 25;
const HOUR_MS = 60 * 60 * 1000;

/** True when this person was emailed about this subject within the last hour. */
async function emailedWithinTheHour(orgId: number, keyPrefix: string): Promise<boolean> {
  const { db } = await import("../db");
  const { outwardActions } = await import("@shared/schema");
  const { and, eq, gt, ne, sql } = await import("drizzle-orm");
  const [row] = await db
    .select({ id: outwardActions.id })
    .from(outwardActions)
    .where(
      and(
        eq(outwardActions.organizationId, orgId),
        eq(outwardActions.actionKind, "email.system"),
        sql`starts_with(${outwardActions.idempotencyKey}, ${keyPrefix})`,
        ne(outwardActions.status, "failed"),
        gt(outwardActions.claimedAt, new Date(clock.nowMs() - HOUR_MS)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Tell the customer's own team that something happened: a row in the bell for
 * each item, and one email per person carrying every item they may know about.
 * Each person's switches decide each channel, and a member limited to their own
 * leads hears about those only (noticeLeadScope.ts).
 *
 * The email is the platform writing to its own user (system lane), never a
 * message to a counterparty. Never throws: what happened has already happened,
 * and a notice that failed must not undo it.
 */
export async function dispatchTeamNotice(notice: TeamNotice): Promise<void> {
  const inbox = new Map<string, { email: string; items: TeamNoticeItem[] }>();
  try {
    const { notificationPrefsService } = await import("./notificationPreferences");
    const { notifyActiveMembersInApp } = await import("./orgMemberNotices");
    for (const item of notice.items) {
      const { members } = await notifyActiveMembersInApp(notice.orgId, notice.eventId, item.about, {
        type: notice.eventId,
        title: item.title,
        message: item.message,
        entityType: item.entityType,
        entityId: item.entityId,
        metadata: { source: "team_notice", actionUrl: item.path },
      });
      for (const { userId, email } of members) {
        if (!email) continue;
        const mine = inbox.get(userId) ?? { email, items: [] };
        mine.items.push(item);
        inbox.set(userId, mine);
      }
    }

    for (const [userId, { email, items }] of inbox) {
      try {
        if (!(await notificationPrefsService.shouldNotify(userId, notice.orgId, notice.eventId, "email"))) continue;
        let key = `${notice.eventId}:${notice.key}:${userId}`;
        if (notice.hourlySubject) {
          const prefix = `${notice.eventId}:${notice.hourlySubject}:${userId}:`;
          if (await emailedWithinTheHour(notice.orgId, prefix)) continue;
          // The hour in the key makes two replies landing together claim the same send.
          key = `${prefix}${Math.floor(clock.nowMs() / HOUR_MS)}`;
        }
        const shown = items.slice(0, EMAIL_ITEM_LIMIT);
        const more = items.length - shown.length;
        const moreLine = more > 0 ? `And ${more} more, in your notifications.` : null;
        const settings = absoluteUrl("/settings#notifications");
        const result = await emailTeammate(notice.orgId, {
          to: email,
          subject: items.length > 1 && notice.summary ? notice.summary(items.length) : items[0].title,
          text: [
            ...shown.map((i) => `${i.title}\n${i.message}\n${absoluteUrl(i.path)}`),
            ...(moreLine ? [moreLine] : []),
            `Choose which emails you get: ${settings}`,
          ].join("\n\n"),
          html: [
            ...shown.map(
              (i) =>
                `<p><strong>${escapeHtml(i.title)}</strong><br>${escapeHtml(i.message)}<br><a href="${escapeHtml(absoluteUrl(i.path))}">Open it</a></p>`,
            ),
            ...(moreLine ? [`<p>${moreLine}</p>`] : []),
            `<p><a href="${settings}">Choose which emails you get</a></p>`,
          ].join(""),
          transactional: true,
          idempotencyKey: key,
        });
        if (!result.success) {
          logger.warn(`[notification-dispatcher] email for ${notice.eventId} NOT delivered to user ${userId}: ${result.error ?? "no email provider configured"}`);
        }
      } catch (err) {
        logger.error(`[notification-dispatcher] email for ${notice.eventId} threw for user ${userId}`, err instanceof Error ? err : undefined);
      }
    }
  } catch (err) {
    logger.error(`[notification-dispatcher] team notice ${notice.eventId} failed for org ${notice.orgId}`, err instanceof Error ? err : undefined);
  }
}
