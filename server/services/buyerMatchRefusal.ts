/**
 * The two ways buyer matching refuses, as classes with no database import,
 * so the route can recognise them by class without loading the matcher
 * (census slice 42).
 *
 * `BuyerMatchRefusal` carries authored copy: land the org does not hold
 * (listability.ts `offerabilityRefusal`, DEFECT-0177), land still held by a
 * tax position (`taxHoldRefusal`, V-Tax-1), or a lead that is not the org's
 * own (DEFECT-0179). The route answers it 400 with that copy.
 *
 * `BuyerMatchPropertyNotFoundError` is a property the org does not have
 * (absent, or another org's: the read is org-scoped, so the two are
 * indistinguishable). It used to be a plain `Error` naming the id, which the
 * route answered as a 500.
 *
 * The route used to match `err?.name === "BuyerMatchRefusal"`; a name is not
 * a class, so any error that set it was answered 400 with its own text.
 */
export class BuyerMatchRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyerMatchRefusal";
  }
}

export class BuyerMatchPropertyNotFoundError extends Error {
  constructor(readonly propertyId: number) {
    super(`Property ${propertyId} not found`);
    this.name = "BuyerMatchPropertyNotFoundError";
  }
}
