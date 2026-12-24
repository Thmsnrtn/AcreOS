/**
 * What a customer may read of a support ticket, and nothing else.
 *
 * The ticket row and its thread also carry RangeMeridian's own working notes: the
 * escalation diagnostic bundle, the AI's confidence score, captured error
 * context, tool calls with their raw results, and `role: "system"` messages
 * (auto-attached account context, "Ticket escalated… DIAGNOSTIC BUNDLE").
 * Those stay on the server. Both views are built by naming the fields that go
 * out, so a new column is private until someone adds it here.
 */
import type { SupportTicket, SupportTicketMessage } from "@shared/schema";
import { EARLIER_SUPPORT_SIGNATURES } from "../../utils/storedProductName";

export interface CustomerTicketView {
  id: number;
  subject: string;
  description: string;
  category: string;
  priority: string;
  status: string;
  /** Open and waiting on RangeMeridian's support queue, not on Pax's live chat or the customer. */
  inSupportQueue: boolean;
  createdAt: Date | null;
  updatedAt: Date | null;
  resolvedAt: Date | null;
}

export interface CustomerTicketMessageView {
  id: number;
  role: "user" | "agent";
  /** Who replied, in the name the customer knows. Null on the customer's own messages. */
  agentName: string | null;
  content: string;
  /**
   * Only the asks Pax froze for the customer's tap, as ids. The tool names,
   * arguments and results behind them are not sent.
   */
  actionsPerformed: Array<{ result: { pendingApproval: true; pendingActionId: number } }>;
  createdAt: Date | null;
}

/** Thread labels written by an AI path. Internal codenames never reach a customer. */
const AI_AGENT_NAMES: ReadonlySet<string> = new Set([
  "Pax",
  "Pax (RangeMeridian Support)",
  "RangeMeridian Support (AI)",
  ...EARLIER_SUPPORT_SIGNATURES,
  "Solene (support)",
  "sophie",
  "sophie_genius",
]);

/**
 * The name shown next to a reply. AI answers are Pax's; the founder's own
 * reply is the RangeMeridian team's; a label nobody registered claims neither.
 */
export function customerFacingAgentName(agentName: string | null | undefined): string {
  if (agentName === "Founder") return "RangeMeridian team";
  if (agentName && AI_AGENT_NAMES.has(agentName)) return "Pax";
  return "RangeMeridian support";
}

export function toCustomerTicketView(t: SupportTicket): CustomerTicketView {
  const answered = t.status === "resolved" || t.status === "closed" || t.status === "waiting_on_customer";
  return {
    id: t.id,
    subject: t.subject,
    description: t.description,
    category: t.category,
    priority: t.priority,
    status: t.status,
    inSupportQueue: !answered && t.assignedAgent !== "pax",
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    resolvedAt: t.resolvedAt,
  };
}

function pendingAsks(actions: SupportTicketMessage["actionsPerformed"]): CustomerTicketMessageView["actionsPerformed"] {
  const out: CustomerTicketMessageView["actionsPerformed"] = [];
  for (const action of actions ?? []) {
    // Stored as jsonb; the column's declared `result: string` is not what the
    // support chat writes, so read it as unknown.
    const result = (action as { result?: unknown } | null)?.result as
      | { pendingApproval?: unknown; pendingActionId?: unknown }
      | null
      | undefined;
    if (result && typeof result === "object" && result.pendingApproval === true && typeof result.pendingActionId === "number") {
      out.push({ result: { pendingApproval: true, pendingActionId: result.pendingActionId } });
    }
  }
  return out;
}

/** The customer's thread: their messages and the replies to them. Any other role is internal. */
export function toCustomerThread(messages: SupportTicketMessage[]): CustomerTicketMessageView[] {
  const out: CustomerTicketMessageView[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "agent") continue;
    out.push({
      id: m.id,
      role: m.role,
      agentName: m.role === "agent" ? customerFacingAgentName(m.agentName) : null,
      content: m.content,
      actionsPerformed: m.role === "agent" ? pendingAsks(m.actionsPerformed) : [],
      createdAt: m.createdAt,
    });
  }
  return out;
}
