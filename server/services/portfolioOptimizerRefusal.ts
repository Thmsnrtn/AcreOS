/**
 * The portfolio optimizer's refusals, kept in a db-free module so a route can
 * recognise them by class and answer with fixed copy rather than the thrown
 * text.
 */
export class PortfolioEmptyError extends Error {
  constructor() {
    super("No properties in portfolio");
    this.name = "PortfolioEmptyError";
  }
}

/** Properties are owned, but none has a market value or a purchase price. */
export class PortfolioUnvaluedError extends Error {
  constructor() {
    super("No property in portfolio has a value");
    this.name = "PortfolioUnvaluedError";
  }
}
