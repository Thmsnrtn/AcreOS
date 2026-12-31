/**
 * The cash-flow forecaster's refusals, in a module with no database import so
 * the routes (and their tests) can answer by class without loading the
 * service.
 */

export type CashFlowRecord = "Note" | "Property" | "Forecast";

/**
 * Thrown when a note, property or forecast id does not belong to the calling
 * organization. Rendered as 404 by the routes — never 403, which would confirm
 * the record exists. `what` says which record was refused, so the route names
 * it rather than calling every refusal a note.
 */
export class CashFlowNotInOrgError extends Error {
  readonly what: CashFlowRecord;
  readonly id: number;
  constructor(what: CashFlowRecord, id: number) {
    super(`${what} ${id} not found in this organization`);
    this.name = "CashFlowNotInOrgError";
    this.what = what;
    this.id = id;
  }
}

/**
 * The org-wide forecast was asked for with nothing to forecast: no open loan
 * the customer wrote and no owned property. A state the customer fixes, not a
 * fault. It names the book it read: a customer whose notes were all bought does
 * have active notes, and this forecast does not read them.
 */
export const NOTHING_TO_FORECAST_COPY =
  "Nothing to forecast yet. This forecast covers the loans you wrote yourself and the properties you own, so add one of those first. Notes you acquired aren't included.";

export class CashFlowNothingToForecastError extends Error {
  readonly code = "nothing_to_forecast" as const;
  constructor() {
    super(NOTHING_TO_FORECAST_COPY);
    this.name = "CashFlowNothingToForecastError";
  }
}
