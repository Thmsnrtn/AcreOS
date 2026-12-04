/**
 * Which document statuses an operator may set by editing the document.
 *
 * A generated document's status has two kinds of value. Some describe where
 * the operator has filed it — draft, archived, cancelled. The rest describe
 * the signing flow's own progress — pending_signature, partially_signed,
 * signed, final — and are written only by that flow, from the signatures it
 * actually holds (server/services/esign/signingProgress.ts and the
 * request-signature routes).
 *
 * The general document update takes its status from the request, so it may
 * set only the first kind. And once the signing flow has frozen a document,
 * the only move left to an edit is to archive it: moving it back to a
 * working status would un-freeze what was signed.
 */

/** Statuses an edit may set. */
export const OPERATOR_SETTABLE_DOCUMENT_STATUSES = ["draft", "archived", "cancelled"] as const;

/** Statuses the signing flow has frozen. */
export const FROZEN_DOCUMENT_STATUSES: ReadonlySet<string> = new Set(["signed", "partially_signed", "final"]);

export type OperatorStatusChange = { ok: true } | { ok: false; message: string };

export function checkOperatorStatusChange(existingStatus: string | null | undefined, requested: unknown): OperatorStatusChange {
  if (requested === undefined) return { ok: true };
  if (typeof requested !== "string" || !(OPERATOR_SETTABLE_DOCUMENT_STATUSES as readonly string[]).includes(requested)) {
    return {
      ok: false,
      message: `A document's status can be changed here only to: ${OPERATOR_SETTABLE_DOCUMENT_STATUSES.join(", ")}. Signing statuses are recorded by the signing flow.`,
    };
  }
  const current = existingStatus ?? "";
  if (requested === current) return { ok: true };
  if (FROZEN_DOCUMENT_STATUSES.has(current) && requested !== "archived") {
    return { ok: false, message: "A signed document can only be archived." };
  }
  return { ok: true };
}
