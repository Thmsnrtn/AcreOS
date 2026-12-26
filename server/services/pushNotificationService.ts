/**
 * Web Push Notification Service (T61)
 *
 * Sends Web Push API notifications to subscribed users.
 * Requires VAPID keys (generate once and set as env vars):
 *   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:contact@acreos.io)
 *
 * Uses the `web-push` npm package for VAPID signing.
 * If the package is not installed, operations are logged but skipped gracefully.
 *
 * Subscription storage: `push_subscriptions` table (created by the org routes).
 */

import { db } from "../db";
import { BRAND_EMAIL } from "@shared/brand";
import { sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import { isFounderUserId } from "./founder";

interface PushSubscription {
  id: number;
  organizationId: number;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  url?: string;
  tag?: string;
  data?: Record<string, any>;
  actions?: Array<{ action: string; title: string }>;
}

// ---------------------------------------------------------------------------
// VAPID setup
// ---------------------------------------------------------------------------

let webPush: any = null;
let vapidConfigured = false;

async function getWebPush(): Promise<any> {
  if (webPush) return webPush;
  try {
    // `web-push` is now a declared dependency, but the import stays indirected on
    // purpose: (1) it has no bundled types and `@types/web-push` may not be in the
    // type graph, so a static import risks TS7016 under strict; (2) the try/catch
    // keeps the "unconfigured/absent → logged no-op, never throws" contract.
    const webPushModule = "web-push";
    // Structural shape of the loaded module: just the two places
    // `setVapidDetails` can live (named export, or `.default` on the CJS
    // namespace). Typed structurally so no `any` annotation is needed for an
    // untyped package.
    interface WebPushModuleLike {
      setVapidDetails?: unknown;
      default?: { setVapidDetails?: unknown } | null;
    }
    const loaded: WebPushModuleLike = await import(webPushModule);
    // `web-push` is CommonJS. Depending on the runtime/bundler its methods are
    // either named exports on the namespace or live on `.default`. Probe the
    // named export first (never touch `.default` unless needed — a strict test
    // mock throws on an undefined `default`).
    webPush = typeof loaded.setVapidDetails === "function" ? loaded : loaded.default;
    if (!webPush || typeof webPush.setVapidDetails !== "function") {
      webPush = null;
      throw new Error("web-push module has no setVapidDetails");
    }
    const subject = process.env.VAPID_SUBJECT || `mailto:${process.env.SENDGRID_FROM_EMAIL || BRAND_EMAIL.noReply}`;
    const publicKey = process.env.VAPID_PUBLIC_KEY;
    const privateKey = process.env.VAPID_PRIVATE_KEY;

    if (publicKey && privateKey) {
      webPush.setVapidDetails(subject, publicKey, privateKey);
      vapidConfigured = true;
      logger.info("[PushNotifications] VAPID keys configured");
    } else {
      logger.warn("[PushNotifications] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set — push disabled");
    }
    return webPush;
  } catch (err) {
    logger.warn("[PushNotifications] web-push package not installed — push disabled");
    return null;
  }
}

// ---------------------------------------------------------------------------
// Subscription queries
// ---------------------------------------------------------------------------

async function getSubscriptionsForUser(
  organizationId: number,
  userId: string
): Promise<PushSubscription[]> {
  try {
    const rows = await db.execute(
      sql`SELECT * FROM push_subscriptions
          WHERE organization_id = ${organizationId} AND user_id = ${userId}`
    );
    return (rows as any).rows ?? [];
  } catch {
    return [];
  }
}

async function getSubscriptionsForOrg(
  organizationId: number
): Promise<PushSubscription[]> {
  try {
    const rows = await db.execute(
      sql`SELECT * FROM push_subscriptions WHERE organization_id = ${organizationId}`
    );
    return (rows as any).rows ?? [];
  } catch {
    return [];
  }
}

async function deleteSubscription(endpoint: string): Promise<void> {
  try {
    await db.execute(sql`DELETE FROM push_subscriptions WHERE endpoint = ${endpoint}`);
  } catch (err) {
    logger.error("[PushNotifications] Failed to delete subscription", err);
  }
}

// ---------------------------------------------------------------------------
// Core send
// ---------------------------------------------------------------------------

async function sendToSubscription(
  subscription: PushSubscription,
  payload: PushPayload
): Promise<boolean> {
  const wp = await getWebPush();
  if (!wp || !vapidConfigured) return false;

  const pushSubscription = {
    endpoint: subscription.endpoint,
    keys: {
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    },
  };

  try {
    await wp.sendNotification(
      pushSubscription,
      JSON.stringify({
        title: payload.title,
        body: payload.body,
        icon: payload.icon || "/pwa-192x192.png",
        badge: payload.badge || "/favicon.png",
        url: payload.url || "/",
        tag: payload.tag || "acreos",
        data: payload.data,
        actions: payload.actions,
      })
    );
    return true;
  } catch (err: any) {
    if (err.statusCode === 410 || err.statusCode === 404) {
      // Subscription expired — remove it
      await deleteSubscription(subscription.endpoint);
    } else {
      logger.error("[PushNotifications] Send failed", err);
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// Dispatch outcome
// ---------------------------------------------------------------------------

/**
 * What actually happened to a push.
 *
 * ── WHY THIS IS NOT JUST `{ sent, failed }` ─────────────────────────────────
 * `{ sent: 0, failed: 0 }` meant four different things and read as success in
 * all of them: nobody had a device registered, the platform had no VAPID keys,
 * the recipient was not someone we may notify, or nothing was attempted. The
 * atlas nudger consumed exactly that ambiguity — it stamped `pushedAt` on any
 * call that did not THROW, so a founder who was never reachable was recorded as
 * nudged and never nudged again. A zero-recipient send is not a delivery.
 *
 * The counts are kept alongside the status, so existing callers that destructure
 * `{ sent, failed }` are unaffected. Nothing here is invented for symmetry —
 * each status below distinguishes a case a real caller in this repository
 * behaves differently about.
 */
export type PushDispatchStatus =
  /** At least one endpoint accepted the notification, and none failed. */
  | "delivered"
  /** Some endpoints accepted, some failed — the person probably saw it. */
  | "partial"
  /** The recipient has no registered device. Nothing to retry against. */
  | "no_destination"
  /** Web push is unconfigured (no VAPID keys / package). OUR problem, not theirs. */
  | "not_configured"
  /** The recipient is not someone this channel is allowed to reach. */
  | "not_permitted"
  /** Destinations existed and every attempt failed. Worth retrying. */
  | "failed";

export interface PushResult {
  status: PushDispatchStatus;
  sent: number;
  failed: number;
}

/** True when web push can actually leave the building. */
async function pushConfigured(): Promise<boolean> {
  const wp = await getWebPush();
  return Boolean(wp) && vapidConfigured;
}

/** Classify a completed fan-out. Pure. */
function classify(sent: number, failed: number): PushDispatchStatus {
  if (sent === 0 && failed === 0) return "no_destination";
  if (sent === 0) return "failed";
  return failed === 0 ? "delivered" : "partial";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Send a push notification to a specific user.
 */
export async function sendPushToUser(
  organizationId: number,
  userId: string,
  payload: PushPayload
): Promise<PushResult> {
  if (!(await pushConfigured())) return { status: "not_configured", sent: 0, failed: 0 };

  const subscriptions = await getSubscriptionsForUser(organizationId, userId);
  let sent = 0;
  let failed = 0;

  for (const sub of subscriptions) {
    const ok = await sendToSubscription(sub, payload);
    ok ? sent++ : failed++;
  }

  return { status: classify(sent, failed), sent, failed };
}

/**
 * Send a push to a specific PERSON, wherever their devices are registered.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 * Two founder-plane jobs need to reach one human and genuinely do not have an
 * organization id to hand: `atlasPendingConfirmationNudger` and
 * `founderChatBackgroundTaskRunner` run off a chat thread, not a tenant. Both
 * passed `0` — one of them as `0 as any` — with a comment saying the service
 * "will skip delivery if it can't resolve a subscription for the user".
 *
 * It could never resolve one. Subscriptions are stored under the subscriber's
 * REAL org (`routes-organization.ts` inserts `${org.id}`), and
 * `organizations.id` is a serial that starts at 1, so
 * `WHERE organization_id = 0` matched nothing on every call. Both jobs returned
 * `{ sent: 0, failed: 0 }` — indistinguishable from success — and the founder
 * never received a single one of these notifications. A comment describing a
 * total failure as graceful degradation is how it survived.
 *
 * ── WHY DROPPING THE ORG FILTER IS SAFE HERE ────────────────────────────────
 * This is not a tenant query. A push subscription belongs to a PERSON and a
 * device; `user_id` already identifies exactly one human, and the endpoint is
 * unique. Matching on user id alone reaches that human's own devices and
 * nobody else's — there is no other tenant's data to leak, because the only
 * thing returned is the subscriber's own browser endpoint.
 *
 * It is deliberately a SEPARATE function rather than making the org optional on
 * `sendPushToUser`, so an ordinary customer-facing caller cannot reach it by
 * omitting an argument. Org-scoped callers must stay org-scoped.
 */
export async function sendPushToPerson(
  userId: string,
  payload: PushPayload,
): Promise<PushResult> {
  // THE RECIPIENT IS NOT TAKEN ON TRUST.
  //
  // A person id is a GLOBAL identity — `team_members` is keyed
  // (organization_id, user_id), so one human belongs to many orgs — and this
  // function deliberately ignores org scope. That makes the recipient argument
  // the whole security boundary: whoever this names gets a notification on
  // their own phone. "A caller cannot declare its own safety" applies exactly
  // here, and this channel exists only for the founder plane, so the founder
  // registry is the check. An arbitrary user id gets `not_permitted`, not a
  // silent zero.
  if (!isFounderUserId(userId)) {
    logger.warn("[PushNotifications] refused a person-global push to a non-founder", {
      metadata: { userId },
    });
    return { status: "not_permitted", sent: 0, failed: 0 };
  }

  if (!(await pushConfigured())) return { status: "not_configured", sent: 0, failed: 0 };

  let subscriptions: PushSubscription[] = [];
  try {
    const rows = await db.execute(
      sql`SELECT * FROM push_subscriptions WHERE user_id = ${userId}`,
    );
    subscriptions = (rows as any).rows ?? [];
  } catch (err) {
    logger.warn("[PushNotifications] subscription lookup failed", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
    return { status: "failed", sent: 0, failed: 0 };
  }

  let sent = 0;
  let failed = 0;
  for (const sub of subscriptions) {
    const ok = await sendToSubscription(sub, payload);
    ok ? sent++ : failed++;
  }
  return { status: classify(sent, failed), sent, failed };
}

export interface SendPushToOrgOptions {
  /**
   * Per-recipient gate, consulted once per fan-out with every subscribed
   * user id. A user the gate resolves to `false` for is skipped — their
   * devices are not attempted and count as neither sent nor failed. A user
   * ABSENT from the map is not refused (the caller that owns the preference
   * semantics decides what absence means). If the gate itself throws, the
   * fan-out proceeds ungated and logs: a broken preference read must not
   * silently mute an org (and the org fan-out's contract is never-throw).
   */
  mayPushToUser?: (userIds: string[]) => Promise<Map<string, boolean>>;
}

/**
 * Send a push notification to all users in an org.
 */
export async function sendPushToOrg(
  organizationId: number,
  payload: PushPayload,
  options?: SendPushToOrgOptions
): Promise<PushResult> {
  // Unconfigured is a clean no-op: no subscription query, nothing counted as a
  // failed delivery. (Org-scoped by construction: the lookup filters on
  // organization_id.)
  if (!(await pushConfigured())) return { status: "not_configured", sent: 0, failed: 0 };

  let subscriptions = await getSubscriptionsForOrg(organizationId);

  if (options?.mayPushToUser && subscriptions.length > 0) {
    try {
      const eligibility = await options.mayPushToUser([
        ...new Set(subscriptions.map((s) => s.userId)),
      ]);
      subscriptions = subscriptions.filter((s) => eligibility.get(s.userId) !== false);
    } catch (err) {
      logger.warn("[PushNotifications] recipient gate failed — sending ungated", {
        metadata: { error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  let sent = 0;
  let failed = 0;

  await Promise.allSettled(
    subscriptions.map(async (sub) => {
      const ok = await sendToSubscription(sub, payload);
      ok ? sent++ : failed++;
    })
  );

  return { status: classify(sent, failed), sent, failed };
}

// ---------------------------------------------------------------------------
// Convenience notification types
// ---------------------------------------------------------------------------

export async function notifyDealAccepted(
  organizationId: number,
  userId: string,
  dealId: number,
  propertyAddress: string
): Promise<void> {
  await sendPushToUser(organizationId, userId, {
    title: "Deal Accepted! 🎉",
    body: `Your offer on ${propertyAddress} was accepted.`,
    url: `/deals/${dealId}`,
    tag: `deal-accepted-${dealId}`,
  });
}

export async function notifyPaymentReceived(
  organizationId: number,
  userId: string,
  noteId: number,
  amountDollars: number
): Promise<void> {
  await sendPushToUser(organizationId, userId, {
    title: "Payment Received 💰",
    body: `$${amountDollars.toLocaleString()} payment received on note #${noteId}.`,
    url: `/finance`,
    tag: `payment-${noteId}`,
  });
}

export async function notifyNoteDelinquent(
  organizationId: number,
  userId: string,
  noteId: number,
  borrowerName: string
): Promise<void> {
  await sendPushToUser(organizationId, userId, {
    title: "Overdue Payment Alert 🚨",
    body: `${borrowerName}'s note #${noteId} has a missed payment.`,
    url: `/finance`,
    tag: `delinquent-${noteId}`,
  });
}

export async function notifyLeadCampaignResponse(
  organizationId: number,
  userId: string,
  leadId: number,
  leadName: string,
  channel: string
): Promise<void> {
  await sendPushToUser(organizationId, userId, {
    title: "Lead Responded! 📬",
    body: `${leadName} replied via ${channel}.`,
    url: `/leads/${leadId}`,
    tag: `lead-response-${leadId}`,
  });
}

export async function notifyColdLeadAlert(
  organizationId: number,
  userId: string,
  leadId: number,
  leadName: string
): Promise<void> {
  await sendPushToUser(organizationId, userId, {
    title: "Cold Lead Alert ❄️",
    body: `${leadName} is going cold. Time to re-engage.`,
    url: `/leads/${leadId}`,
    tag: `cold-lead-${leadId}`,
  });
}

/**
 * Generate a new set of VAPID keys (call once during setup, store in env).
 */
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string } | null> {
  const wp = await getWebPush();
  if (!wp) return null;
  return wp.generateVAPIDKeys();
}

export { type PushPayload };
