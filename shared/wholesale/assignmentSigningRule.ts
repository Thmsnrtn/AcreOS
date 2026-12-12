/**
 * The pure rule for how a contract assignment follows its document on the
 * signing rail. The writer is server/services/wholesale/assignmentSigningMirror.ts;
 * the rule lives here, without a database, so it can be read and pinned whole.
 *
 *   dispatched  document → pending_signature  ⇒  draft | doc_generated → sent_for_signature
 *   completed   every roster signer signed     ⇒  draft | doc_generated | sent_for_signature → signed
 *
 * `cancelled` and `signed` are never advanced: a rail event cannot resurrect a
 * cancelled assignment or re-stamp a signed one.
 */
import type { ContractAssignmentStatus } from "../schema/wholesale";

export type DocumentSigningEvent = "dispatched" | "completed";

const ADVANCES_FROM: Record<DocumentSigningEvent, readonly ContractAssignmentStatus[]> = {
  dispatched: ["draft", "doc_generated"],
  completed: ["draft", "doc_generated", "sent_for_signature"],
};

const ADVANCES_TO: Record<DocumentSigningEvent, ContractAssignmentStatus> = {
  dispatched: "sent_for_signature",
  completed: "signed",
};

/** The next status for an assignment in `current` on `event`, or null when nothing moves. */
export function nextAssignmentStatus(
  current: string,
  event: DocumentSigningEvent,
): ContractAssignmentStatus | null {
  return (ADVANCES_FROM[event] as readonly string[]).includes(current) ? ADVANCES_TO[event] : null;
}
