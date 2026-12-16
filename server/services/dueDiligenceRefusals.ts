/**
 * The due-diligence pods' refusals, in a module with no database import so
 * the routes (and their tests) can answer by class without loading the
 * service.
 */

export type DueDiligenceRecord = "Dossier" | "Property";

/**
 * Thrown when a dossier or property id does not belong to the calling
 * organization. Rendered as 404 by the routes, not 403 — a cross-tenant probe
 * must not learn that the record exists. `what` says which record was
 * refused, so the route names it rather than calling every refusal a dossier.
 */
export class DueDiligenceNotInOrgError extends Error {
  readonly what: DueDiligenceRecord;
  readonly id: number;
  constructor(what: DueDiligenceRecord, id: number) {
    super(`${what} ${id} not found in this organization`);
    this.name = "DueDiligenceNotInOrgError";
    this.what = what;
    this.id = id;
  }
}
