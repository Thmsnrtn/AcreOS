/**
 * The portfolio optimizer's one refusal, kept in a db-free module so a route
 * can recognise it by class and answer with fixed copy rather than the thrown
 * text.
 */
export class PortfolioEmptyError extends Error {
  constructor() {
    super("No properties in portfolio");
    this.name = "PortfolioEmptyError";
  }
}
