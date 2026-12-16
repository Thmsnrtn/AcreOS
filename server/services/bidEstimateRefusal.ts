/**
 * The bid-estimate extractor's refusals, kept in a module with no AI or
 * database imports so a route can answer them by class.
 *
 * The extractor asks a model to read a contractor's estimate. When the answer
 * it gets back cannot be used — not JSON, or a total that is not a
 * non-negative number — that is a refusal about THIS estimate (a 422 the
 * operator can act on: paste a cleaner excerpt, or enter the bid by hand).
 * Everything else that can go wrong in an extraction (no AI provider, a spend
 * or concurrency guard, the provider failing) is not, and the route answers
 * it through Errors.internal, which already maps the AI operational states to
 * their own 503/429.
 */
export type BidEstimateUnreadableCode = "empty" | "not_json" | "invalid_total";

/** What the operator is told, per code. Fixed copy: never the thrown text. */
export const BID_ESTIMATE_UNREADABLE_COPY: Readonly<Record<BidEstimateUnreadableCode, string>> = {
  empty: "The estimate is empty. Paste the estimate's text or upload its PDF.",
  not_json:
    "We couldn't read line items from this estimate. Try pasting just the priced section, or enter the bid by hand.",
  invalid_total:
    "We couldn't find a usable total in this estimate. Check that it states one, or enter the bid by hand.",
};

export class BidEstimateUnreadableError extends Error {
  constructor(
    readonly code: BidEstimateUnreadableCode,
    message: string,
  ) {
    super(message);
    this.name = "BidEstimateUnreadableError";
  }
}
