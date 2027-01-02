import crypto from "crypto";
import { db } from "../storage";
import { leadEmails, leads, leadActivities, inboxMessages } from "@shared/schema";
import { eq, and } from "drizzle-orm";
import { logger } from "../utils/logger";
import { activityLogger } from "./activityLogger";
import { wsServer } from "../websocket";
import { clock } from "../utils/clock";
import { inboundMailDomain } from "../utils/inboundMailDomain";
import { unsubscribeByEmail } from "./unsubscribeByEmail";
import { pauseSequencesOnResponse } from "./leadResponse";
import { tellTeamSellerReplied } from "./teamNotices";
import { channelStopRequests, emailStopRequest, ownHtml, type ChannelStops } from "./emailStopRequest";
import { recordChannelStops } from "./channelStop";
import { recordEmailedStop } from "./emailOptOut";
import { mayMoveToResponded } from "./leadRespondedStatus";
import { aboutLeadInScope, type AssignedLeadScope } from "../storage/leadScope";

const HMAC_SECRET = process.env.INBOUND_EMAIL_HMAC_SECRET
  || process.env.SESSION_SECRET
  || (process.env.NODE_ENV === 'production'
    ? (() => { throw new Error('Missing required secret: INBOUND_EMAIL_HMAC_SECRET (or SESSION_SECRET)'); })()
    : 'dev-fallback-not-for-production');

/**
 * Generate a reply-to address for a specific lead.
 * Format: inbox+{leadId}-{hash}@replies.acreos.io
 */
export function generateReplyToAddress(leadId: number, orgId: number): string {
  const hash = generateHash(leadId, orgId);
  return `inbox+${leadId}-${hash}@${inboundMailDomain()}`;
}

/**
 * Generate a short HMAC hash for lead address verification.
 */
function generateHash(leadId: number, orgId: number): string {
  return crypto
    .createHmac("sha256", HMAC_SECRET)
    .update(`${leadId}:${orgId}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * Parse a reply-to address to extract leadId and hash.
 * Supports: inbox+{leadId}-{hash}@domain and lead-{leadId}-{hash}@domain
 */
export function parseReplyToAddress(toAddress: string): { leadId: number; hash: string } | null {
  // Match inbox+{leadId}-{hash}@domain or lead-{leadId}-{hash}@domain
  const match = toAddress.match(/(?:inbox\+|lead-)(\d+)-([a-f0-9]+)@/i);
  if (!match) return null;
  return { leadId: parseInt(match[1], 10), hash: match[2] };
}

/**
 * Verify the hash matches a given leadId + orgId.
 */
export function verifyReplyHash(leadId: number, orgId: number, hash: string): boolean {
  const expected = generateHash(leadId, orgId);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(hash));
}

export interface InboundEmailPayload {
  from: string;
  to: string | string[];
  subject?: string;
  textBody?: string;
  htmlBody?: string;
  messageId?: string;
  inReplyTo?: string;
}

/** The words in which this email asks us to stop, for each channel. Many programs send HTML alone. */
async function stopRequestsIn(payload: InboundEmailPayload): Promise<{ email: string | null; others: ChannelStops }> {
  let text = payload.textBody ?? "";
  if (!text.trim() && payload.htmlBody) {
    const { htmlToPlainText } = await import("./esign/sealedDocumentPdf");
    text = htmlToPlainText(ownHtml(payload.htmlBody));
  }
  const read = { from: payload.from, subject: payload.subject, text };
  return { email: emailStopRequest(read), others: channelStopRequests(read) };
}

/**
 * Process an inbound email received via webhook (SES → SNS → HTTPS).
 * Extracts the lead from the to-address, verifies the hash, stores the email,
 * and updates the lead status.
 */
export async function processInboundEmail(payload: InboundEmailPayload): Promise<{
  success: boolean;
  leadId?: number;
  error?: string;
}> {
  const toAddresses = Array.isArray(payload.to) ? payload.to : [payload.to];

  const unsubscribed = await unsubscribeByEmail(toAddresses, payload);
  if (unsubscribed) return unsubscribed;

  for (const toAddr of toAddresses) {
    const parsed = parseReplyToAddress(toAddr);
    if (!parsed) continue;

    const { leadId, hash } = parsed;

    // Look up the lead to get orgId for hash verification
    const [lead] = await db.select().from(leads).where(eq(leads.id, leadId)).limit(1);
    if (!lead) {
      logger.warn("Inbound email for unknown lead", { leadId });
      return { success: false, error: "Lead not found" };
    }

    if (!verifyReplyHash(leadId, lead.organizationId, hash)) {
      logger.warn("Inbound email hash verification failed", { leadId });
      return { success: false, error: "Invalid hash" };
    }

    // Asked us to stop. Written before anything else is stored: if it cannot be
    // written this throws, the webhook answers 500, and the delivery comes again.
    const asked = await stopRequestsIn(payload);
    if (asked.email) {
      await recordEmailedStop({
        organizationId: lead.organizationId,
        lead,
        from: payload.from,
        words: asked.email,
        messageId: payload.messageId,
      });
      logger.info("Inbound email asked to stop; address opted out of email", { leadId });
    }
    if (asked.others.phone || asked.others.mail) {
      await recordChannelStops({ organizationId: lead.organizationId, lead, stops: asked.others, messageId: payload.messageId });
      logger.info("Inbound email asked to stop calls, texts or letters", { leadId });
    }

    // Store the email
    const [stored] = await db.insert(leadEmails).values({
      organizationId: lead.organizationId,
      leadId,
      direction: "inbound",
      fromEmail: payload.from,
      toEmail: toAddr,
      subject: payload.subject || null,
      bodyText: payload.textBody || null,
      bodyHtml: payload.htmlBody || null,
      messageId: payload.messageId || null,
      inReplyTo: payload.inReplyTo || null,
    }).returning();

    // Surface the reply in the Inbox door. lead_emails is the per-lead
    // thread (DealInbox); the Inbox page's email tab reads GET /api/inbox →
    // inbox_messages, so without this row the reply is invisible in the one
    // place customers are told to watch for it.
    await db.insert(inboxMessages).values({
      organizationId: lead.organizationId,
      senderEmail: payload.from,
      senderName: [lead.firstName, lead.lastName].filter(Boolean).join(" ") || null,
      recipientEmail: toAddr,
      subject: payload.subject || null,
      bodyText: payload.textBody || null,
      bodyHtml: payload.htmlBody || null,
      leadId,
      messageId: payload.messageId || null,
      inReplyToMessageId: payload.inReplyTo || null,
    });

    // Cohesion Wave-1: nudge the org's inbox unread badge to refetch live
    // instead of waiting on its slow fallback poll. Org-scoped (the inbox is
    // per-org, not per-user). Fail-safe: the row is already persisted; a WS
    // failure just means the badge updates on the next poll.
    try {
      wsServer.broadcastToOrg(lead.organizationId, "inbox.unread", { channel: "email" });
    } catch (err) {
      logger.error(
        "[inbound-email] failed to publish inbox.unread over WebSocket (poll fallback remains)",
        err instanceof Error ? err : undefined,
      );
    }

    // Mark lead as responded, unless it is already past that stage.
    await db.update(leads).set({
      status: "responded",
      updatedAt: clock.now(),
    }).where(
      and(eq(leads.id, leadId), eq(leads.organizationId, lead.organizationId), mayMoveToResponded())
    );

    // TTFM companion metric — the org's first seller response. Idempotent
    // FIRST-occurrence on (org, eventName); fire-and-forget.
    try {
      const { recordActivationEventAsync } = await import("./activation");
      recordActivationEventAsync({
        orgId: lead.organizationId,
        userId: null,
        eventName: "first_seller_response",
        eventValue: { channel: "email", leadId },
      });
    } catch { /* non-fatal */ }

    // Log activity
    await activityLogger.logEmailSent(
      lead.organizationId,
      "lead",
      leadId,
      payload.from,
      payload.subject || "(no subject)",
    );

    // Log to lead activities
    await db.insert(leadActivities).values({
      leadId,
      organizationId: lead.organizationId,
      type: "email_received",
      description: `Inbound email from ${payload.from}: ${payload.subject || "(no subject)"}`,
      metadata: { emailId: stored.id, from: payload.from, subject: payload.subject },
    });

    // Stop-on-reply (gap slice 1): `email_received` is a RESPONSE_SOURCES
    // member, so the row above is what checkLeadResponded reads; pausing the
    // lead's active drip enrollments is what actually stops the next step.
    await pauseSequencesOnResponse(lead.organizationId, leadId);

    // Not awaited: the reply is stored, and the webhook must not wait on email.
    // A request to stop email is not a reply. One about calls or letters is: they still read email.
    if (!asked.email) {
      void tellTeamSellerReplied({
        orgId: lead.organizationId,
        lead,
        via: { channel: "email", emailId: stored.id, messageId: stored.messageId },
      });
    }

    logger.info("Inbound email processed", { leadId, emailId: stored.id });
    return { success: true, leadId };
  }

  return { success: false, error: "No valid recipient address found" };
}

/**
 * Store an outbound email record for thread continuity.
 */
export async function storeOutboundEmail(params: {
  organizationId: number;
  leadId: number;
  fromEmail: string;
  toEmail: string;
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  messageId?: string;
}): Promise<void> {
  // A reply sent again after a lost answer carries the first one's id: it is on the thread already.
  if (params.messageId) {
    const [stored] = await db.select({ id: leadEmails.id }).from(leadEmails)
      .where(and(eq(leadEmails.organizationId, params.organizationId), eq(leadEmails.leadId, params.leadId), eq(leadEmails.messageId, params.messageId)))
      .limit(1);
    if (stored) return;
  }
  await db.insert(leadEmails).values({
    ...params,
    direction: "outbound",
  });
}

/**
 * Get the email thread for a lead, ordered chronologically.
 */
export async function getLeadEmailThread(leadId: number, organizationId: number) {
  return db.select()
    .from(leadEmails)
    .where(and(
      eq(leadEmails.leadId, leadId),
      eq(leadEmails.organizationId, organizationId),
    ))
    .orderBy(leadEmails.receivedAt);
}

/** Mark emails on ONE lead's thread as read. */
export async function markEmailsRead(emailIds: number[], organizationId: number, leadId: number): Promise<void> {
  for (const id of emailIds) {
    await db.update(leadEmails).set({ readAt: clock.now() }).where(
      and(eq(leadEmails.id, id), eq(leadEmails.organizationId, organizationId), eq(leadEmails.leadId, leadId))
    );
  }
}

/**
 * Count unread inbound emails for an organization, or on one person's leads.
 */
export async function getUnreadEmailCount(organizationId: number, scope?: AssignedLeadScope): Promise<number> {
  const results = await db.select()
    .from(leadEmails)
    .where(and(
      eq(leadEmails.organizationId, organizationId),
      eq(leadEmails.direction, "inbound"),
      aboutLeadInScope(organizationId, scope, leadEmails.leadId),
    ));
  return results.filter(e => !e.readAt).length;
}
