/**
 * The land-credit refusals, kept in a module with no database imports so a
 * route can answer them by class rather than by their text.
 *
 * Thrown when the property is not one of the organization's (the service's
 * reads are org-scoped, so "another org's property" and "no such property"
 * are the same refusal, and answer the same 404).
 */
export class LandCreditPropertyNotFoundError extends Error {
  constructor(readonly propertyId: string) {
    super("Property not found");
    this.name = "LandCreditPropertyNotFoundError";
  }
}
