/**
 * Founder Autopilot — reply_support_ticket hand (Stage 2, the Support role
 * worker's only customer-facing effect).
 *
 * Answers a ticket an Eighty Chains customer opened: the reply is written on the
 * ticket thread (what the customer sees under Help → Support) and the customer
 * is told by SYSTEM mail on the Eighty Chains identity, both through the shared writer
 * (customerComms/supportReply.ts). The recipient is never model-chosen — it
 * is the user who opened the ticket, read from the ticket row — so this hand
 * cannot be pointed at a customer's seller, buyer or borrower (founder rulings
 * 2026-07-17 / 2026-08-16: the autopilot only ever mails Eighty Chains' own users).
 *
 * Governance: customer-facing → requiresApproval (the registry refuses it
 * otherwise). A model call FREEZES it as a pending action; it runs only on a
 * founder tap or a founder-issued WitnessGrant covering the support domain
 * (autoWitness.ts) — the bounded delegation the founder grants once instead of
 * tapping every reply.
 */
import { and, eq } from "drizzle-orm";
import { registerHand } from "./registry";
import { handError, type HandResult } from "./types";
import { unscopedForPlatformOps } from "../../../utils/orgScopedDb";
import { supportTickets } from "@shared/schema";
import { logger } from "../../../utils/logger";
import { clock } from "../../../utils/clock";

const NAME = "reply_support_ticket";

async function handler(input: Record<string, unknown>): Promise<HandResult> {
  const started = clock.nowMs();
  try {
    const ticketId = typeof input.ticket_id === "number" ? Math.floor(input.ticket_id) : NaN;
    const message = String(input.message ?? "").trim();
    const resolve = input.resolve === true;
    const organizationId = typeof input.organization_id === "number" ? Math.floor(input.organization_id) : NaN;
    if (!Number.isFinite(ticketId) || ticketId <= 0 || !message || !Number.isFinite(organizationId)) {
      return { success: false, output: "reply_support_ticket: 'ticket_id', 'organization_id' and a non-empty 'message' are required.", durationMs: clock.nowMs() - started };
    }
    // Platform-scope read by ticket id: the Support worker serves every
    // customer of Eighty Chains (the business's own support desk).
    const db = unscopedForPlatformOps("Solene support reply hand: Eighty Chains' own support desk answers the ticket an Eighty Chains customer opened (witnessed send)");
    const [ticket] = await db.select().from(supportTickets).where(and(eq(supportTickets.id, ticketId), eq(supportTickets.organizationId, organizationId))).limit(1);
    if (!ticket) {
      return { success: false, output: `reply_support_ticket: ticket #${ticketId} not found in org ${organizationId}.`, durationMs: clock.nowMs() - started };
    }
    if (ticket.status === "resolved" || ticket.status === "closed") {
      return { success: false, output: `reply_support_ticket: ticket #${ticketId} is already ${ticket.status}; not replying twice.`, durationMs: clock.nowMs() - started };
    }

    // The canonical customer-visible writer (customerComms/supportReply.ts) —
    // one insert path for every agent reply, scoped to (ticket, org).
    const { postAgentSupportReply } = await import("../../customerComms/supportReply");
    const posted = await postAgentSupportReply({ ticketId, organizationId: ticket.organizationId, content: message, agentName: "Solene (support)" });
    if (!posted.posted) {
      return { success: false, output: `reply_support_ticket: ${posted.detail}`, durationMs: clock.nowMs() - started };
    }
    await db
      .update(supportTickets)
      .set({
        status: resolve ? "resolved" : "waiting_on_customer",
        ...(resolve ? { resolvedAt: clock.now(), resolvedBy: "solene-support", resolution: message.slice(0, 2000), resolutionType: "manual" } : {}),
        updatedAt: clock.now(),
      })
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.organizationId, ticket.organizationId)));

    // The canonical writer already emailed the ticket opener (one shared step
    // for every agent reply); this hand only reports what happened.
    const emailed = posted.email?.emailed ?? false;
    const emailNote = posted.email?.note ?? "no email outcome was reported; the reply is on the ticket";
    logger.info("[autopilot/hands] reply_support_ticket", { metadata: { ticketId, resolve, emailed } });
    return {
      success: true,
      output: JSON.stringify({ ticketId, replied: true, resolved: resolve, emailed, emailNote }),
      durationMs: clock.nowMs() - started,
    };
  } catch (err) {
    return handError(NAME, err, started);
  }
}

registerHand({
  name: NAME,
  schema: {
    name: NAME,
    description:
      "Reply to a support ticket an Eighty Chains customer opened: the reply is posted on the ticket and the customer is notified by Eighty Chains system mail (the recipient is always the ticket opener — never a free-form address). Set resolve=true only when the reply fully answers the request. REQUIRES a founder tap or a founder-issued support grant.",
    input_schema: {
      type: "object",
      properties: {
        ticket_id: { type: "number" },
        organization_id: { type: "number", description: "The org that opened the ticket (the ticket is read only within it)." },
        message: { type: "string", description: "The reply, plain text. Accurate; never promise what has not happened." },
        resolve: { type: "boolean", description: "True when this reply fully answers the request." },
      },
      required: ["ticket_id", "organization_id", "message"],
    },
  },
  domain: "support",
  isCustomerFacing: true,
  // A reply moves no money.
  movesMoney: false,
  outwardClass: "none",
  requiresApproval: true,
  surface: "support",
  handler,
});
