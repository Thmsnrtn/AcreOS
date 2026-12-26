/**
 * The one place a Pax resolution pass writes its outcome onto a ticket.
 *
 * A ticket can be worked by more than one resolution pass: the first-response
 * pass that fires when the ticket is created, and any explicit
 * `POST /api/support/tickets/:id/pax-resolve`. Each pass reads the ticket,
 * spends seconds with the model, then writes. Written unconditionally, the
 * later writer overwrote the earlier one: a second answer could be posted
 * under the first, the attempts counter lost an increment, and a pass that
 * escalated re-opened the ticket while the other pass's answer stayed on the
 * thread as if it still stood.
 *
 * Every outcome now settles here, under a row lock on the ticket, by three
 * rules:
 *
 *   1. ONE STANDING ANSWER. A pass that wants to post an answer does so only
 *      if no other pass has settled since it started and no person has
 *      resolved or closed the ticket. Otherwise nothing is posted.
 *   2. AN ESCALATION WITHDRAWS. A pass that escalates while a Pax answer is
 *      standing posts a withdrawal on the thread and clears the stored
 *      resolution — two passes that disagree are not a confident answer.
 *      It never re-opens a ticket a person resolved or closed.
 *      The refusal holds for a pass that starts AFTER the answer settled too
 *      (a sequential re-resolve), not only for a concurrent one: the guard is
 *      the ticket's own state, never the timing of the passes.
 *   3. THE COUNTER IS READ UNDER THE LOCK, so a pass that settles never
 *      overwrites another pass's count. A pass that writes nothing counts
 *      nothing.
 *
 * The lock is held only for these few writes, never across a model call.
 */
import { and, eq } from "drizzle-orm";
import { supportTickets, supportTicketMessages } from "@shared/schema";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { emailSupportReplyToCustomer } from "../customerComms/supportReply";

/**
 * What happens to a ticket Pax could not settle. No support staff sit on a
 * queue, so this names no waiting person and no response time: the ticket is
 * flagged to the Eighty Chains team, stays open, and a reply is posted on it.
 */
export const TICKET_WAITS_FOR_TEAM =
  "I've passed this ticket to the Eighty Chains team. I can't tell you when they will answer. " +
  "The ticket stays open, and a reply will appear here.";

/** What the customer reads when an earlier Pax answer is withdrawn. */
const WITHDRAWAL_MESSAGE =
  "I'm withdrawing the answer I posted above. On a second check I could not confirm it, " +
  `so please don't rely on it. ${TICKET_WAITS_FOR_TEAM}`;

export type ResolutionPassOutcome =
  | {
      kind: "answer";
      response: string;
      confidence: number;
      toolsUsed: string[];
      /** Telemetry label on the thread row (stats count by it); the customer-facing name is rendered from it. Default "Pax". */
      agentName?: string;
    }
  | { kind: "escalate"; confidence: number };

export type ResolutionSettlement =
  /** The answer was posted and the ticket resolved by Pax. */
  | { settled: "answered" }
  /** The ticket went to the human queue; `withdrewAnswer` when a standing Pax answer was withdrawn. */
  | { settled: "escalated"; withdrewAnswer: boolean }
  /** Nothing was written: another pass settled first, or the ticket was resolved or closed by something other than a standing Pax answer (a person, or the second-opinion path). */
  | { settled: "superseded"; by: "another_pass" | "resolved_elsewhere" | "standing_answer" }
  | { settled: "missing" };

export async function settleResolutionPass(input: {
  ticketId: number;
  organizationId: number;
  /** `aiResolutionAttempts` as this pass read it before calling the model. */
  attemptsAtStart: number | null | undefined;
  outcome: ResolutionPassOutcome;
}): Promise<ResolutionSettlement> {
  const settlement = await writeSettlement(input);
  // The reply is committed; now the customer is told by email, once, through
  // the shared step every agent reply uses. Never throws. Nothing is mailed
  // for a pass that wrote nothing on the thread.
  const reply =
    settlement.settled === "answered" && input.outcome.kind === "answer"
      ? { content: input.outcome.response, agentName: input.outcome.agentName ?? "Pax" }
      : settlement.settled === "escalated" && settlement.withdrewAnswer
        ? { content: WITHDRAWAL_MESSAGE, agentName: "Pax" }
        : null;
  if (reply) await emailSupportReplyToCustomer({ ticketId: input.ticketId, organizationId: input.organizationId, ...reply });
  return settlement;
}

async function writeSettlement(input: Parameters<typeof settleResolutionPass>[0]): Promise<ResolutionSettlement> {
  const { ticketId, organizationId, outcome } = input;
  const scope = and(eq(supportTickets.id, ticketId), eq(supportTickets.organizationId, organizationId));
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(supportTickets).where(scope).for("update");
    if (!row) return { settled: "missing" } as const;

    const attemptsNow = row.aiResolutionAttempts ?? 0;
    const anotherPassSettled = attemptsNow !== (input.attemptsAtStart ?? 0);
    const paxAnswerStanding = row.status === "resolved" && row.resolvedBy === "pax";
    const resolvedElsewhere = row.status === "closed" || (row.status === "resolved" && !paxAnswerStanding);
    const now = clock.now();

    if (resolvedElsewhere) return { settled: "superseded", by: "resolved_elsewhere" } as const;

    if (outcome.kind === "answer") {
      if (anotherPassSettled) return { settled: "superseded", by: "another_pass" } as const;
      // A pass that STARTED after the standing answer settled reads the same
      // attempts count it finds now, so the check above cannot see it. The
      // invariant is on the ticket, not on timing: a ticket carries at most
      // one standing Pax answer, so a later answer is refused while one
      // stands. (An escalation withdraws the standing answer and reopens the
      // ticket; only then may a new answer be posted.)
      if (paxAnswerStanding) return { settled: "superseded", by: "standing_answer" } as const;
      await tx.insert(supportTicketMessages).values({
        ticketId,
        role: "agent",
        agentName: outcome.agentName ?? "Pax",
        content: outcome.response,
        toolsUsed: outcome.toolsUsed.length > 0 ? outcome.toolsUsed : null,
      });
      await tx
        .update(supportTickets)
        .set({
          status: "resolved",
          resolution: outcome.response,
          resolutionType: "auto_fixed",
          resolvedBy: "pax",
          resolvedAt: now,
          aiHandled: true,
          aiConfidenceScore: String(outcome.confidence),
          aiResolutionAttempts: attemptsNow + 1,
          updatedAt: now,
        })
        .where(scope);
      return { settled: "answered" } as const;
    }

    if (paxAnswerStanding) {
      await tx.insert(supportTicketMessages).values({
        ticketId,
        role: "agent",
        agentName: "Pax",
        content: WITHDRAWAL_MESSAGE,
      });
    }
    await tx
      .update(supportTickets)
      .set({
        status: "open",
        resolutionType: "escalated",
        assignedAgent: null,
        aiHandled: true,
        aiResolutionAttempts: attemptsNow + 1,
        updatedAt: now,
        // A standing answer keeps its own stated confidence and `resolvedBy`
        // so the calibration loop can grade it as a miss; only the claim that
        // the ticket is resolved is taken back.
        ...(paxAnswerStanding
          ? { resolution: null, resolvedAt: null }
          : { aiConfidenceScore: String(outcome.confidence) }),
      })
      .where(scope);
    return { settled: "escalated", withdrewAnswer: paxAnswerStanding } as const;
  });
}
