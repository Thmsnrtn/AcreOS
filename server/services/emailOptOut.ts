/**
 * Someone asked an organization to stop emailing them: by the unsubscribe link,
 * or in a reply. One path for both, so both mean the same.
 *
 * It writes the suppression list, which every email send path reads, and says
 * so on the timeline of each of the organization's leads at that address. It
 * never touches a lead's do-not-contact or texting consent: those are separate
 * (founder decision 2026-10-20).
 */
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { activityEvents, leads, teamMembers, type InsertActivityEvent, type Lead } from "@shared/schema";
import { users } from "@shared/models/auth";
import { db } from "../db";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { suppress } from "./emailSuppressions";
import { notificationPrefsService } from "./notificationPreferences";
import { markTokenUsed, resolveToken } from "./unsubscribeTokens";

interface EmailOptOut {
  /** The addresses to stop writing to. */
  emails: string[];
  organizationId: number | null;
  /** The lead they answered as, shown even if the address on it has since changed. */
  leadId?: number;
  /** Kept on the suppression row. */
  reason: string;
  /** How they asked, as the start of the timeline line. */
  how: string;
  /** The email they asked in. A second delivery of the same one adds nothing. */
  messageId?: string;
}

/**
 * Throws when an address could not be put on the list, so the caller fails its
 * request and it is sent again. The timeline line is best-effort.
 */
async function recordEmailOptOut(optOut: EmailOptOut): Promise<void> {
  const { organizationId, messageId } = optOut;
  const emails = Array.from(new Set(optOut.emails.map((e) => e.trim().toLowerCase()).filter(Boolean)));
  for (const email of emails) {
    await suppress(email, optOut.reason, "unsubscribe", {
      bounceCategory: "unsubscribe",
      organizationId: organizationId ?? undefined,
    });
  }
  if (organizationId === null || emails.length === 0) return;
  try {
    const theirs = await db
      .select({ id: leads.id })
      .from(leads)
      .where(
        and(
          eq(leads.organizationId, organizationId),
          isNull(leads.deletedAt),
          or(
            inArray(sql`lower(trim(${leads.email}))`, emails),
            optOut.leadId === undefined ? undefined : eq(leads.id, optOut.leadId),
          ),
        ),
      );
    if (theirs.length === 0) return;
    if (messageId) {
      const [told] = await db
        .select({ id: activityEvents.id })
        .from(activityEvents)
        .where(
          and(
            eq(activityEvents.organizationId, organizationId),
            eq(activityEvents.eventType, "email_opted_out"),
            eq(activityEvents.entityType, "lead"),
            inArray(activityEvents.entityId, theirs.map((l) => l.id)),
            sql`${activityEvents.metadata}->>'messageId' = ${messageId}`,
          ),
        )
        .limit(1);
      if (told) return;
    }
    await db.insert(activityEvents).values(
      theirs.map((lead): InsertActivityEvent => ({
        organizationId,
        entityType: "lead",
        entityId: lead.id,
        eventType: "email_opted_out",
        description: `${optOut.how} No more email goes to ${emails.join(" or ")}. Texts, calls and letters are not affected.`,
        metadata: messageId ? { messageId } : null,
        eventDate: clock.now(),
      })),
    );
  } catch (err) {
    logger.error("[email-opt-out] recorded, but not shown on the lead", err instanceof Error ? err : undefined, { metadata: { organizationId } });
  }
}

/**
 * A lead replied to an email asking to stop. They hold the reply address that
 * was sent to the lead, so the lead's address stops. When they wrote from
 * another address, that one stops too: replying to them goes there. Unless it
 * belongs to an AcreOS account: a sender's address can be faked, and the list
 * also covers the sign-in and billing email AcreOS sends its own customers.
 */
export async function recordEmailedStop(reply: {
  organizationId: number;
  lead: Pick<Lead, "id" | "email">;
  from: string;
  words: string;
  messageId?: string;
}): Promise<void> {
  const from = reply.from.trim().toLowerCase();
  const leadEmail = reply.lead.email?.trim().toLowerCase() ?? "";
  const emails = [leadEmail];
  if (from !== leadEmail) {
    const [account] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${from}`).limit(1);
    if (!account) emails.push(from);
  }
  const words = reply.words.length > 160 ? `${reply.words.slice(0, 160)}...` : reply.words;
  await recordEmailOptOut({
    emails,
    organizationId: reply.organizationId,
    leadId: reply.lead.id,
    reason: "emailed_stop_request",
    how: `They replied by email: "${words}".`,
    messageId: reply.messageId,
  });
}

/**
 * They used the unsubscribe code in one of our emails: the link, the mail
 * program's own button, or an email to the unsubscribe address. Null when there
 * is no such code. A failed write throws and leaves the code unused, so the next
 * try records it.
 *
 * A code that names one email turns off that switch in Settings and nothing
 * else. It is never used up: they may turn the switch back on, and an older
 * email's link must still work then.
 */
export async function honourUnsubscribeToken(
  token: string,
  request: Pick<EmailOptOut, "reason" | "how" | "messageId">,
): Promise<{ email: string; organizationId: number | null; switchedOff: string | null } | null> {
  const resolved = await resolveToken(token);
  if (!resolved) return null;
  const { email, organizationId, alreadyUsed, notificationEvent } = resolved;
  if (notificationEvent) {
    await turnOffEmailSwitch(email, organizationId, notificationEvent);
    return { email, organizationId, switchedOff: notificationEvent };
  }
  if (!alreadyUsed) {
    await recordEmailOptOut({ ...request, emails: [email], organizationId });
    await markTokenUsed(token);
  }
  return { email, organizationId, switchedOff: null };
}

/** The accounts that get email at this address: signed up with it, or on this team under it. */
async function turnOffEmailSwitch(email: string, organizationId: number | null, eventId: string): Promise<void> {
  const accounts = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`);
  const members =
    organizationId === null
      ? []
      : await db
          .select({ id: teamMembers.userId })
          .from(teamMembers)
          .where(and(eq(teamMembers.organizationId, organizationId), sql`lower(${teamMembers.email}) = ${email}`));
  for (const userId of new Set([...accounts, ...members].map((p) => p.id))) {
    const { overrides } = await notificationPrefsService.getPreferences(userId, organizationId ?? 0);
    await notificationPrefsService.updatePreferences(userId, organizationId ?? 0, {
      overrides: { ...overrides, [eventId]: { ...overrides[eventId], email: false } },
    });
  }
}
