/**
 * Buyer-qualification vocabulary that the routes need WITHOUT loading the
 * service (and its database and AI-router imports): the status list the
 * status route validates against, and the typed not-found error the routes
 * answer 404 by class. Kept apart so a test that mocks the service still gets
 * the real list and the real class.
 */

/**
 * The four statuses a qualification can hold. The `status` column is free
 * `text`, so this list is the only thing that bounds it: the status route
 * validates against it (an unknown status was stored and answered 200, then
 * dropped the buyer out of every listing that filters on these values).
 */
export const QUALIFICATION_STATUSES = ["pending", "qualified", "conditionally_qualified", "not_qualified"] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];

/**
 * The qualification, buyer profile or property a call names does not exist in
 * the caller's organization. Routes answer it 404 by class, never by matching
 * the message, so any other fault (a database error, an AI-router failure) is
 * a logged 500 rather than a 404 or a 400 carrying the fault's own text.
 */
export class BuyerQualificationNotFoundError extends Error {
  constructor(readonly entity: "Qualification" | "Buyer profile" | "Property", id?: number) {
    super(id === undefined ? `${entity} not found` : `${entity} ${id} not found`);
    this.name = "BuyerQualificationNotFoundError";
  }
}
