/**
 * The price optimizer's one refusal: the property is not in the caller's
 * organization (or does not exist). It lives in a module with no database
 * imports so a route can answer it by class, as a 404, without loading the
 * optimizer. The message is kept for logs; a route never sends it.
 */
export class PriceOptimizerPropertyNotFoundError extends Error {
  constructor(readonly propertyId: number) {
    super(`Property ${propertyId} not found`);
  }
}
