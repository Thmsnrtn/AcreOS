/**
 * THE canonical agent support-reply writer (stage-4 turn 10,
 * docs/autonomous/BRAIN_CONSOLIDATION_STAGE4.md §1b).
 *
 * Found on the way in: the two agent-autonomous writers this consolidates
 * (autonomousDecisionExecutor.executeSupportEscalationApproval and
 * agentActionExecutors' resolve_stale_ticket) inserted
 * {senderId, senderName, messageType, isInternal} behind `as any` — columns
 * support_ticket_messages does NOT have. Drizzle silently dropped the
 * unknown keys, the NOT NULL `role` column went unfilled, and every insert
 * threw at the database: NEITHER PATH HAS EVER SUCCESSFULLY POSTED A
 * MESSAGE. The `as any` was the whole defect; this writer uses the real
 * schema shape (role/agentName/content — the same shape the cascade-gated
 * resolver already uses) with no cast, so a schema drift is a compile
 * error, not a runtime surprise.
 *
 * supportReplyChokepoint.test.ts pins this as the ONLY agent-autonomous
 * insert site; the callers keep their own gates (the decisions-inbox
 * approval flow, the executor's cadence) — this is the mechanism, not the
 * authority.
 *
 * It is also THE one place a support reply becomes an email
 * (`emailSupportReplyToCustomer`, 2026-12-21). A reply used to reach the
 * customer's inbox only from the autopilot hand; every other path wrote to a
 * thread the customer had no page for. Each writer of an agent message calls
 * it exactly once, after its insert is committed; supportReplyIsEmailed.test.ts
 * holds that population.
 */
import { db } from "../../db";
import { appOrigin } from "../../utils/appOrigin";
import { and, desc, eq } from "drizzle-orm";
import { organizations, supportTicketMessages, supportTickets, teamMembers } from "@shared/schema";
import { users } from "@shared/models/auth";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";
import { sendEmail } from "../emailService";
import { filterSuppressed } from "../emailSuppressions";
import { customerFacingAgentName } from "./supportTicketView";

export interface AgentSupportReply {
  ticketId: number;
  /**
   * The org the ticket must belong to. The platform cadences that call this
   * operate across orgs by design, but each REPLY is scoped: a wrong or
   * foreign pairing posts nothing (rule-1 tenancy gate, 2026-08-29).
   */
  organizationId: number;
  /** The visible reply body. Required, non-empty. */
  content: string;
  /** Which agent speaks — recorded in agent_name for telemetry and the UI. */
  agentName: string;
  /** Also mark the ticket resolved (the escalation-approval flow does). */
  resolveTicket?: boolean;
}

/** What happened to the emailed copy of a reply. The reply itself is on the ticket either way. */
export interface SupportReplyEmailOutcome {
  emailed: boolean;
  /** Plain words: "emailed", or why no email went out. */
  note: string;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Plain-text reply → minimal HTML paragraphs. Pure. */
function replyToHtml(message: string): string {
  return message
    .split(/\n{2,}/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}

export type SupportReplyToEmail = {
  ticketId: number;
  content: string;
  /** The label the reply was stored under; the email shows the customer-facing name. */
  agentName: string;
} & (
  | { organizationId: number; fromFounderDesk?: never }
  /** The founder's reply route answers every organization's tickets, so it has no organization to name. */
  | { fromFounderDesk: true; organizationId?: never }
);

async function sendReplyEmail(input: SupportReplyToEmail): Promise<SupportReplyEmailOutcome> {
  const { ticketId } = input;
  const [ticket] = await db
    .select({ subject: supportTickets.subject, userId: supportTickets.userId, organizationId: supportTickets.organizationId })
    .from(supportTickets)
    .where(and(eq(supportTickets.id, ticketId), input.fromFounderDesk ? undefined : eq(supportTickets.organizationId, input.organizationId)))
    .limit(1);
  if (!ticket) return { emailed: false, note: `ticket #${ticketId} was not found; nothing was emailed` };
  const { organizationId } = ticket;

  // The recipient is the person who opened the ticket, and only while they
  // still belong to its organization. Never an address a model or caller chose.
  const [opener] = await db.select({ email: users.email }).from(users).where(eq(users.id, ticket.userId)).limit(1);
  if (!opener?.email) return { emailed: false, note: "no email on file for the ticket opener; the reply is on the ticket only" };
  const [org] = await db.select({ ownerId: organizations.ownerId }).from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  const [member] = await db
    .select({ id: teamMembers.id })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, organizationId), eq(teamMembers.userId, ticket.userId), eq(teamMembers.isActive, true)))
    .limit(1);
  if (org?.ownerId !== ticket.userId && !member) {
    return { emailed: false, note: "the ticket opener no longer belongs to the ticket's organization; the reply is on the ticket only" };
  }

  const { allowed } = await filterSuppressed([opener.email]);
  if (allowed.length === 0) return { emailed: false, note: "the ticket opener's address is on the suppression list; the reply is on the ticket only" };

  const link = `${appOrigin()}/help#support`;
  const sent = await sendEmail({
    to: opener.email,
    subject: `Re: ${ticket.subject.replace(/\s+/g, " ")} [ticket #${ticketId}]`,
    html: [
      `<p>${customerFacingAgentName(input.agentName)} replied to your support ticket:</p>`,
      replyToHtml(input.content),
      `<p>To answer, open the ticket in RangeMeridian under <a href="${link}">Help → Support</a>.</p>`,
    ].join("\n"),
    // RangeMeridian answering its own customer about RangeMeridian: the system lane, stated.
    // `organizationId` is left off on purpose. With it, sendEmail would use the
    // org's own SES keys and sender, and spend its warmup allowance, on mail
    // that is RangeMeridian's.
    purpose: "system",
    isCampaignEmail: false,
    transactional: true, // an answer the customer asked for, not marketing
  });
  return sent.success
    ? { emailed: true, note: "emailed" }
    : { emailed: false, note: `email failed: ${sent.error ?? sent.errorType ?? "unknown"}; the reply is on the ticket` };
}

/**
 * Email one agent reply to the customer who opened the ticket. Call it once,
 * after the reply is committed to the thread. It never throws and never
 * touches the reply: a failed or skipped email is logged and written onto the
 * reply's own row (`actions_performed`, which no customer response carries).
 */
export async function emailSupportReplyToCustomer(input: SupportReplyToEmail): Promise<SupportReplyEmailOutcome> {
  const { ticketId, organizationId } = input;
  let outcome: SupportReplyEmailOutcome;
  try {
    outcome = await sendReplyEmail(input);
  } catch (err) {
    outcome = { emailed: false, note: `email failed: ${err instanceof Error ? err.message : String(err)}; the reply is on the ticket` };
  }
  const metadata = { ticketId, organizationId: organizationId ?? null, emailed: outcome.emailed, note: outcome.note };
  if (outcome.emailed) logger.info("[supportReply] reply emailed to the ticket opener", { metadata });
  else logger.warn("[supportReply] reply not emailed", { metadata });
  try {
    // The caller committed this reply just now, so it is the ticket's newest
    // agent message with this text.
    const [row] = await db
      .select({ id: supportTicketMessages.id, actionsPerformed: supportTicketMessages.actionsPerformed })
      .from(supportTicketMessages)
      .innerJoin(supportTickets, eq(supportTickets.id, supportTicketMessages.ticketId))
      .where(
        and(
          eq(supportTicketMessages.ticketId, ticketId),
          input.fromFounderDesk ? undefined : eq(supportTickets.organizationId, input.organizationId),
          eq(supportTicketMessages.role, "agent"),
          eq(supportTicketMessages.content, input.content),
        ),
      )
      .orderBy(desc(supportTicketMessages.id))
      .limit(1);
    if (row) {
      await db
        .update(supportTicketMessages)
        .set({
          actionsPerformed: [
            ...(row.actionsPerformed ?? []),
            { action: "email_customer", target: "ticket opener", result: outcome.note, success: outcome.emailed },
          ],
        })
        .where(and(eq(supportTicketMessages.id, row.id), eq(supportTicketMessages.ticketId, ticketId)));
    }
  } catch (err) {
    logger.warn("[supportReply] email outcome not recorded on the reply", {
      metadata: { ...metadata, error: err instanceof Error ? err.message : String(err) },
    });
  }
  return outcome;
}

export async function postAgentSupportReply(
  reply: AgentSupportReply,
): Promise<{ posted: boolean; detail: string; email?: SupportReplyEmailOutcome }> {
  const content = reply.content?.trim();
  if (!reply.ticketId || !reply.organizationId || !content) {
    return { posted: false, detail: "supportReply: ticketId, organizationId and non-empty content are required" };
  }
  try {
    // Scoped existence check: the (ticketId, organizationId) pairing is
    // verified in the query itself — a foreign ticket id posts nothing.
    const [ticket] = await db
      .select({ id: supportTickets.id })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, reply.ticketId), eq(supportTickets.organizationId, reply.organizationId)));
    if (!ticket) {
      return { posted: false, detail: `supportReply: ticket #${reply.ticketId} not found in org ${reply.organizationId}` };
    }
    await db.insert(supportTicketMessages).values({
      ticketId: reply.ticketId,
      role: "agent",
      agentName: reply.agentName,
      content,
    });
    if (reply.resolveTicket) {
      await db
        .update(supportTickets)
        .set({ status: "resolved", resolvedAt: clock.now(), updatedAt: clock.now() })
        .where(and(eq(supportTickets.id, reply.ticketId), eq(supportTickets.organizationId, reply.organizationId)));
    }
    const email = await emailSupportReplyToCustomer({
      ticketId: reply.ticketId,
      organizationId: reply.organizationId,
      content,
      agentName: reply.agentName,
    });
    return {
      posted: true,
      detail: `Reply posted to ticket #${reply.ticketId} as ${reply.agentName}${reply.resolveTicket ? " (resolved)" : ""}; ${email.note}`,
      email,
    };
  } catch (err) {
    logger.error("[supportReply] insert failed", err, {
      metadata: { ticketId: reply.ticketId, agentName: reply.agentName },
    });
    return {
      posted: false,
      detail: `supportReply: insert failed — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
