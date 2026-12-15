/**
 * The plan-proposal decision refusals, kept in a db-free module so a route can
 * answer them by class rather than by searching the thrown text.
 *
 *   not_found    → the proposal does not exist (404)
 *   not_proposed → it exists but is no longer 'proposed', so it cannot be
 *                  approved or rejected again (409)
 */
export type PlanProposalRefusalCode = "not_found" | "not_proposed";

export class PlanProposalRefusal extends Error {
  constructor(
    readonly code: PlanProposalRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "PlanProposalRefusal";
  }
}
