/**
 * Billing refusals the routes answer by CLASS, never by their message text.
 *
 * Two billing route families used to classify a caught error by a substring
 * of its message and then send that message to the caller:
 *   - the Stripe Connect routes matched "not configured" and answered a 503
 *     with whatever error carried those words;
 *   - `POST /api/trial/start` matched "already used" and answered a 409 the
 *     same way (and threw inside its own catch if the error had no message).
 * Each refusal is now a class with fixed copy, thrown by its service and
 * answered by `instanceof` in `server/routes-billing.ts`. Anything else is a
 * logged 500. Pinned by `tests/unit/billingRefusalsAnswerByClass.test.ts`.
 *
 * This module imports nothing, so a test that mocks the services still sees
 * the real classes.
 */

/** The fixed copy a caller sees when AcreOS's own Stripe key is not set. */
export const STRIPE_NOT_CONFIGURED_COPY =
  "Stripe is not configured. Please contact support to enable payment processing.";

/** Thrown when AcreOS's own Stripe key is not set, so no Connect call can be made. */
export class StripeNotConfiguredError extends Error {
  constructor() {
    super(STRIPE_NOT_CONFIGURED_COPY);
    this.name = "StripeNotConfiguredError";
  }
}

/** The fixed copy a caller sees when another Stripe account was connected while theirs was being made. */
export const OTHER_STRIPE_ACCOUNT_CONNECTED_COPY =
  "Another Stripe account was connected here while the new one was being made. That one is still connected, and the new one is not. To use a new one instead, disconnect first, then choose “Connect a different Stripe account”.";

/** Thrown when a Stripe account just made was not connected, because another one is. */
export class OtherStripeAccountConnectedError extends Error {
  constructor() {
    super(OTHER_STRIPE_ACCOUNT_CONNECTED_COPY);
    this.name = "OtherStripeAccountConnectedError";
  }
}

/** The fixed copy a caller sees when the org has had its free trial. */
export const TRIAL_ALREADY_USED_COPY = "This organization has already used its free trial.";

/** Thrown by `startTrial` when the org has already had a trial. */
export class TrialAlreadyUsedError extends Error {
  constructor() {
    super(TRIAL_ALREADY_USED_COPY);
    this.name = "TrialAlreadyUsedError";
  }
}
