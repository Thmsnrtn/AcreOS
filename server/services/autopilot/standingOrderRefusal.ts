/**
 * createStandingOrder's refusals, typed. The founder route used to recognise
 * them by matching `/exceeds|non-empty|unknown kind/` against the message and
 * sent the message back; it now answers a StandingOrderRefusedError by CLASS
 * with the fixed copy for its code. No database import, so a test that mocks
 * standingOrders.ts still sees the real class.
 */

export const STANDING_ORDER_MAX_LEN = 600;

export type StandingOrderRefusalCode = "empty_body" | "too_long" | "unknown_kind";

export const STANDING_ORDER_REFUSAL_COPY: Readonly<Record<StandingOrderRefusalCode, string>> = Object.freeze({
  empty_body: "A standing order needs some text.",
  too_long: `A standing order can be at most ${STANDING_ORDER_MAX_LEN} characters.`,
  unknown_kind: "That is not a kind of standing order.",
});

export class StandingOrderRefusedError extends Error {
  /** `message` is for logs and tests; it is never sent. */
  constructor(
    readonly code: StandingOrderRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "StandingOrderRefusedError";
  }
}
