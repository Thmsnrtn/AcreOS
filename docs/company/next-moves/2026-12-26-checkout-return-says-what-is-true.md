## 2026-12-26 — After checkout, "your plan is active" waits until it is (first-sale re-check)

### What was wrong

A customer coming back from paying landed on Settings and was told their
subscription was active. Nothing had checked: Stripe tells the server
separately, usually seconds later. The page read the account once, too early,
and went on showing the old plan beside that message. Two pieces of code each
showed a message, and because the app shows one at a time, the second replaced
the first. A customer who backed out of checkout got a red error.

### What changed

- client/src/components/billing/CheckoutReturnHandler.tsx: says "Checkout
  complete", re-reads the account every 3 seconds for up to a minute, and says
  "Your plan is active" when the account carries a paid plan. If it does not
  arrive, it says so and gives the support address.
- client/src/pages/settings.tsx: its second message is gone. The analytics
  event stays.

### Proof

tests/unit/checkoutReturnSaysWhatIsTrue.test.tsx (4 tests; 3 fail on main).

### Left open

- Buying a credit pack still says "Credits added" straight away.
- Not yet seen with a real checkout: that needs a paid test checkout on staging.
