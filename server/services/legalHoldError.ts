/**
 * The legal-hold refusal, as a class with no database import, plus the fixed
 * copy a caller is shown when it is refused (census slice 41).
 *
 * Two answer sites (the terminal error handler and admin org erasure) used to
 * recognise this refusal by `err.name === "LegalHoldViolationError"` and send
 * `err.message` — an internal sentence naming the hold, the resource and the
 * organization id. Matching a NAME lets any error that sets that name be
 * answered as a 423; sending the message sends internals. They now match the
 * CLASS and answer `legalHoldRefusalCopy(err)`, with the structured hold
 * fields the client panel renders carried in `legalHoldRefusalDetails(err)`.
 * The message is unchanged, for logs and the audit trail.
 */
import type { LegalHold, LegalHoldResourceType } from "@shared/schema";

export class LegalHoldViolationError extends Error {
  public readonly statusCode = 423; // 423 Locked
  public readonly code = "LEGAL_HOLD_ACTIVE";
  constructor(
    public readonly organizationId: number,
    // "organization": whole-org erasure (orgDeletion.ts), which any active
    // hold blocks. Not a hold SCOPE target — only the error's subject.
    public readonly resourceType: LegalHoldResourceType | "organization",
    public readonly resourceId: string | number,
    public readonly hold: Pick<LegalHold, "id" | "caseRef" | "scope">,
  ) {
    super(
      `Legal hold ${hold.caseRef} (${hold.id}) prevents deletion of ${resourceType}:${resourceId} for org ${organizationId}.`,
    );
    this.name = "LegalHoldViolationError";
  }
}

/** What a caller is told when a legal hold refuses a deletion. Never the message. */
export function legalHoldRefusalCopy(err: LegalHoldViolationError): string {
  return err.resourceType === "organization"
    ? "This organization is under an active legal hold, so it can't be erased. Nothing was deleted."
    : "This record is under an active legal hold, so it can't be deleted. Nothing was changed.";
}

/** The structured fields the client's legal-hold panel renders. */
export function legalHoldRefusalDetails(err: LegalHoldViolationError) {
  return {
    holdId: err.hold.id,
    caseRef: err.hold.caseRef,
    scope: err.hold.scope,
    resourceType: err.resourceType,
    resourceId: err.resourceId,
  };
}
