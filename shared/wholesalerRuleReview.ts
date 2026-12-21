/**
 * When may a wholesaler state rule let an assignment through SILENTLY?
 *
 * Founder ruling 2026-12-17C G2-2 (FI-3): a row that says `unrestricted` is a
 * reading of state law. Until counsel has reviewed THAT row
 * (`attorney_reviewed_at` set), it is a preliminary reading, and the offer and
 * document gates treat it as a warning the operator must acknowledge — never
 * as a silent pass. A row returns to a silent `unrestricted` only when its own
 * review is stamped.
 *
 * This is the one rule. `checkAssignmentCompliance` (the server gate every
 * offer and document path calls), the rules directory, and the assignment
 * panel's banner all consume it; none of them re-derives it.
 */

export interface ReviewableStateRule {
  status: string;
  attorneyReviewedAt?: Date | string | null;
}

/** Has counsel reviewed this specific row? */
export function isAttorneyReviewed(rule: Pick<ReviewableStateRule, "attorneyReviewedAt">): boolean {
  return rule.attorneyReviewedAt !== null && rule.attorneyReviewedAt !== undefined && rule.attorneyReviewedAt !== "";
}

/**
 * True only for an `unrestricted` row that counsel has reviewed. Every other
 * row (restricted, pending, or unrestricted-but-unreviewed) needs at least an
 * acknowledgement.
 */
export function silentlyPermitsAssignment(rule: ReviewableStateRule): boolean {
  return rule.status === "unrestricted" && isAttorneyReviewed(rule);
}

/** An `unrestricted` row nobody has reviewed: warn plus acknowledgement. */
export function isUnreviewedUnrestricted(rule: ReviewableStateRule): boolean {
  return rule.status === "unrestricted" && !isAttorneyReviewed(rule);
}

/** The warning an unreviewed `unrestricted` row carries to the operator. */
export function unreviewedUnrestrictedSummary(state: string, preliminary: string | null | undefined): string {
  const reading = preliminary?.trim() ? ` Our preliminary reading: ${preliminary.trim()}` : "";
  return (
    `${state.toUpperCase()}'s wholesaling rules have not been reviewed by counsel.` +
    reading +
    ` Licensing, disclosure and advertising duties are yours: confirm them for ${state.toUpperCase()} before you assign or market this contract.`
  );
}
