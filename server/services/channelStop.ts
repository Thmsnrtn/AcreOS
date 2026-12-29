/**
 * Someone answered an organization's email with "stop calling me" or "stop
 * mailing me letters". It is recorded for the channel they named and no other
 * (founder decision 2026-12-28).
 *
 * Calls and texts share one consent, `tcpaConsent` (founder decision
 * 2026-10-20), so asking for either to stop withdraws both. Letters have a date
 * of their own, read by `leadHasStoppedMail`. Stopping email is
 * emailOptOut.recordEmailedStop.
 *
 * The request follows the person: every one of the organization's leads at the
 * same phone number, or at the same postal address, is marked.
 */
import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { activityEvents, leads, type InsertActivityEvent, type Lead } from "@shared/schema";
import { db } from "../db";
import { clock } from "../utils/clock";
import { recordConsentRevoked } from "./consentEvents";
import type { ChannelStops } from "./emailStopRequest";

const EVENT = "channel_opted_out";
const KINDS = {
  phone: "Their consent to calls and texts is withdrawn: one consent covers both. A text about a loan they already have, or a reply within 24 hours of their own text, can still go. Email and letters are not affected.",
  mail: "No more letters go to this lead. Email, texts and calls are not affected.",
} as const;

/** Leads this is the same person on: the one they answered as, and any that shares `contact`. */
function theirs(organizationId: number, leadId: number, contact: SQL | undefined) {
  return and(eq(leads.organizationId, organizationId), or(eq(leads.id, leadId), contact));
}

/** Throws when it cannot be written, so the email is delivered again. A second delivery adds nothing. */
export async function recordChannelStops(reply: {
  organizationId: number;
  lead: Pick<Lead, "id" | "phone" | "address" | "zip">;
  stops: ChannelStops;
  messageId?: string;
}): Promise<void> {
  const { organizationId, lead, stops, messageId } = reply;
  const digits = (lead.phone ?? "").replace(/\D/g, "").slice(-10);
  const zip = (lead.zip ?? "").trim().slice(0, 5);
  const street = (lead.address ?? "").trim().toLowerCase();

  const withdrawn = await db.transaction(async (tx) => {
    // One lead's requests one at a time, so two deliveries at once cannot both find nothing.
    await tx.select({ id: leads.id }).from(leads).where(and(eq(leads.id, lead.id), eq(leads.organizationId, organizationId))).for("update");
    if (messageId) {
      const [told] = await tx.select({ id: activityEvents.id }).from(activityEvents).where(and(
        eq(activityEvents.organizationId, organizationId),
        eq(activityEvents.eventType, EVENT),
        eq(activityEvents.entityType, "lead"),
        eq(activityEvents.entityId, lead.id),
        sql`${activityEvents.metadata}->>'messageId' = ${messageId}`,
      )).limit(1);
      if (told) return [];
    }
    const now = clock.now();
    const lines: InsertActivityEvent[] = [];
    const say = (channel: keyof typeof KINDS, ids: number[]) => {
      const words = stops[channel]!;
      const quoted = words.length > 160 ? `${words.slice(0, 160)}...` : words;
      for (const entityId of ids) {
        lines.push({
          organizationId, entityType: "lead", entityId, eventType: EVENT,
          description: `They replied by email: "${quoted}". ${KINDS[channel]}`,
          metadata: { channel, ...(messageId ? { messageId } : {}) },
          eventDate: now,
        });
      }
    };
    let phoneIds: number[] = [];
    if (stops.phone) {
      const samePhone = digits.length === 10 ? sql`right(regexp_replace(${leads.phone}, '[^0-9]', '', 'g'), 10) = ${digits}` : undefined;
      phoneIds = (await tx.update(leads).set({ tcpaConsent: false, updatedAt: now })
        .where(theirs(organizationId, lead.id, samePhone)).returning({ id: leads.id })).map((l) => l.id);
      say("phone", phoneIds);
    }
    if (stops.mail) {
      const sameAddress = street && zip ? and(sql`lower(trim(${leads.address})) = ${street}`, sql`left(trim(${leads.zip}), 5) = ${zip}`) : undefined;
      const ids = (await tx.update(leads).set({ mailOptOutDate: sql`COALESCE(${leads.mailOptOutDate}, now())`, updatedAt: now })
        .where(theirs(organizationId, lead.id, sameAddress)).returning({ id: leads.id })).map((l) => l.id);
      say("mail", ids);
    }
    if (lines.length > 0) await tx.insert(activityEvents).values(lines);
    return phoneIds;
  });
  // The evidence chain, beside the timeline line that already says it.
  for (const leadId of withdrawn) {
    await recordConsentRevoked({
      organizationId, leadId, channels: ["phone", "sms"], source: "inbound_email_stop",
      inboundMessageText: stops.phone, inboundMessageSid: messageId, inboundFromPhone: lead.phone,
    });
  }
}
