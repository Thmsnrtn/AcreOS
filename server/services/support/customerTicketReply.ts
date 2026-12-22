/**
 * A customer writes on their own ticket: who answers?
 *
 * Help → Support now has a reply box, so this route is reached by customers
 * for the first time. It used to hand every message to Pax's live chat,
 * whatever the ticket was. Two kinds of ticket are not Pax's to answer:
 *
 *   - one already handed on (the customer asked for a person, Pax escalated,
 *     legal intake held it, a worker or the founder has it): `assignedAgent`
 *     is anything but "pax", or the ticket is `escalated`;
 *   - billing, legal and account-standing tickets, which are never answered
 *     automatically (founder ruling 2026-12-19). The rule is read from its one
 *     definition, `supportAutoSendExclusion`, over the ticket AND the new
 *     message, so a follow-up that turns legal is caught too.
 *
 * Such a message is kept on the thread and the ticket goes to the support
 * queue in the shape the backlog counts (`resolution_type = 'escalated'`).
 * A ticket that cannot be classified is held: this fails closed.
 */
import { and, eq } from "drizzle-orm";
import { supportTickets, type SupportTicket } from "@shared/schema";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";

const isDone = (status: string) => status === "resolved" || status === "closed";

/** Why Pax must not answer this message, or null when it may. */
export async function whyNotPax(
  ticket: Pick<SupportTicket, "id" | "assignedAgent" | "resolutionType" | "category" | "subject" | "description">,
  message: string,
): Promise<string | null> {
  if (ticket.assignedAgent !== "pax" || ticket.resolutionType === "escalated") return "the ticket is with the Eighty Chains team";
  try {
    const { supportAutoSendExclusion } = await import("../decisionsInbox");
    return supportAutoSendExclusion({
      isBilling: ticket.category === "billing",
      subject: ticket.subject,
      description: `${ticket.description}\n${message}`,
    });
  } catch (err) {
    logger.warn("[support] ticket could not be classified; Pax will not answer it", {
      metadata: { ticketId: ticket.id, error: err instanceof Error ? err.message : String(err) },
    });
    return "the ticket could not be checked for a billing, legal or account-standing question";
  }
}

/** Put the ticket, with the customer's new message already on it, in the support queue. */
export async function queueCustomerReplyForTeam(
  ticket: Pick<SupportTicket, "id" | "organizationId" | "status" | "assignedAgent" | "subject" | "priority">,
  message: string,
  why: string,
): Promise<void> {
  // An answer already went out (or the ticket was closed), so nobody is
  // working it: back to open and unassigned. A ticket someone is working
  // keeps its assignee.
  const reopen = isDone(ticket.status) || ticket.status === "waiting_on_customer";
  await db
    .update(supportTickets)
    .set({
      resolutionType: "escalated",
      updatedAt: clock.now(),
      ...(reopen ? { status: "open", resolvedAt: null } : {}),
      ...(reopen || ticket.assignedAgent === "pax" ? { assignedAgent: null } : {}),
    })
    .where(and(eq(supportTickets.id, ticket.id), eq(supportTickets.organizationId, ticket.organizationId)));

  // Both are best-effort by contract and never throw.
  const { escalateLegalIntake } = await import("../supportLegalIntake");
  await escalateLegalIntake({
    table: "support_tickets",
    recordId: ticket.id,
    organizationId: ticket.organizationId,
    subject: ticket.subject,
    description: message,
  });
  const { notifyFounderOfTicket } = await import("../supportNotifications");
  await notifyFounderOfTicket({
    orgId: ticket.organizationId,
    ticketId: ticket.id,
    subject: ticket.subject,
    priority: ticket.priority,
    reason: "escalated",
    escalationReason: `the customer wrote again, and Pax did not answer because ${why}`,
  });
}

/** A resolved ticket the customer writes on is open again; Pax may still answer it. */
export async function reopenForPax(ticket: Pick<SupportTicket, "id" | "organizationId" | "status">): Promise<void> {
  if (!isDone(ticket.status)) return;
  await db
    .update(supportTickets)
    .set({ status: "open", resolvedAt: null, updatedAt: clock.now() })
    .where(and(eq(supportTickets.id, ticket.id), eq(supportTickets.organizationId, ticket.organizationId)));
}
