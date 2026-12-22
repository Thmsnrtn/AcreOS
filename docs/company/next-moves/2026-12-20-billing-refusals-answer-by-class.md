## 2026-12-20 — Billing refusals answer by class (census slice 43)

Cloud lane. Branch `claude/stripe-connect-answers-by-class-*`, draft PR.

## What changed

Six billing routes classified a caught error by a substring of its message and then sent that message to the caller.
- Five Stripe Connect routes matched `"not configured"` and answered a 503 carrying the error's own text: `link`, `status`, `refresh`, `disconnect` and `payment-link/:noteId`. Any error with those words got through, such as a driver fault or a Stripe API error.
- `POST /api/trial/start` matched `"already used"` the same way and answered a 409. When the caught value had no message, the match itself threw inside the catch.

Now:
- New `server/services/billing/billingRefusals.ts` holds `StripeNotConfiguredError` and `TrialAlreadyUsedError`, each with fixed copy. The module imports nothing, so a test that mocks the services still sees the real classes.
- `stripeConnect.ts` throws `StripeNotConfiguredError` at its five "no Stripe key" sites. `trialService.startTrial` throws `TrialAlreadyUsedError`.
- `routes-billing.ts` answers both by `instanceof` with the fixed copy: a 503, or a 409 with `{ reason: "trial_already_used" }`. Anything else is `Errors.internal`, a logged 500 whose production body carries none of the caught text.

The copy the client sees for the two real refusals is unchanged.

## Census

In `caughtErrorText.baseline.json`, `routes-billing.ts::serviceUnavailable.message::raw` goes from 1 to 0, so the raw total is 10. The baseline JSON is also edited by train B (#1554); whichever lands second takes a three-way merge.

## A blind spot this found, not fixed here

The census (`tests/helpers/caughtErrorText.ts`) reads `Errors.*` calls only. It never reads `sendError` / `sendErrorWithFields`, and there are 319 such calls in `server/`. Four of the five Connect sites above were `sendError`, so the census never counted them.

A text scan for `sendError(…, <x>.message)` finds about 20 more sites:
- `routes-acquisition-radar.ts` (3, raw 400s);
- `routes-deal-underwriting.ts` (1);
- `routes-wholesale-disposition.ts` (1);
- `getOrCreateOrg.ts` (sanctions block);
- `fcraAttestation.ts`;
- `routes-founder-intelligence.ts` (4, behind a code check);
- `routes-finance.ts` (ATR, typed);
- `errors.ts`'s own typed mappings.

Several of these are typed and fine. Widening the census to read `sendError` would add those sites to its population, and that is a baseline decision for the desk. A per-member vacuity floor should come with it.

## Proof

- `tests/unit/billingRefusalsAnswerByClass.test.ts` (new, 18 tests). It drives the real route module for all six routes.
  - The refusal class gives fixed copy and status.
  - An error that only contains the words is a 500 whose production body carries none of its text.
  - A thrown non-Error is a 500.
  - The real `stripeConnect` (no key) throws the class, and so does the real `startTrial` (a used trial). A database fault in `startTrial` is not the class.
  - Against main's `routes-billing.ts`: 8 red.
- Census test plus neighbours (every unit test naming the billing routes, `stripeConnect` or `trialService`, realdb included): 28 files, 464 tests.

## Next

- Desk: audit. Then decide whether the census reads `sendError`.
- Noted, not changed: `createSetupIntent` and `createCustomerOnConnectedAccount` in `stripeConnect.ts` have no callers.
