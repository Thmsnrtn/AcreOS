/**
 * issueWitnessGrant's refusals, typed.
 *
 * The store refuses a grant that is out of bounds — a hand that is never
 * grant-released, an unknown source role, an expiry past the cap. Those were
 * plain Errors, and the founder route answered EVERY failure of the issue
 * call with `Errors.badRequest(res, err.message)` — a database fault included,
 * as a 400 in the driver's words. A refusal is now a WitnessGrantRefusedError
 * carrying a closed `code` and the offending `values` (named by the request
 * itself); the route answers it by CLASS with fixed copy, and anything else is
 * a logged 500. No database import, so a test that mocks the store still sees
 * the real class.
 */

/** The longest a grant may live. Delegation is renewed, never immortal. */
export const MAX_GRANT_TTL_DAYS = 30;

export type WitnessGrantRefusalCode =
  | "missing_grantor"
  | "missing_grantee"
  | "no_domains"
  | "unknown_domains"
  | "no_hands"
  | "undelegable_hands"
  | "no_source_roles"
  | "unknown_source_roles"
  | "invalid_max_cost"
  | "invalid_max_actions"
  | "expiry_not_future"
  | "expiry_over_cap";

export const WITNESS_GRANT_REFUSAL_COPY: Readonly<Record<WitnessGrantRefusalCode, string>> = Object.freeze({
  missing_grantor: "A grant must name who issues it.",
  missing_grantee: "A grant must name who receives it.",
  no_domains: "A grant must cover at least one domain — an empty grant covers nothing.",
  unknown_domains: "Some of those domains don't exist.",
  no_hands: "A grant must name at least one hand it releases.",
  undelegable_hands: "Some of those hands are never released by a grant — they stay a founder tap.",
  no_source_roles: "A grant must name at least one source role.",
  unknown_source_roles: "Some of those source roles can't be granted.",
  invalid_max_cost: "The cost ceiling must be a positive amount.",
  invalid_max_actions: "The action budget must be a positive whole number.",
  expiry_not_future: "The expiry must be in the future.",
  expiry_over_cap: `A grant can last at most ${MAX_GRANT_TTL_DAYS} days — delegation is renewed, never immortal.`,
});

export class WitnessGrantRefusedError extends Error {
  /** `message` is for logs and tests; it is never sent. */
  constructor(
    readonly code: WitnessGrantRefusalCode,
    message: string,
    readonly values: readonly string[] = [],
  ) {
    super(message);
    this.name = "WitnessGrantRefusedError";
  }
}
