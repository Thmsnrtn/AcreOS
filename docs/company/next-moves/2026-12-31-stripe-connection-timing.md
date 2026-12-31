## 2026-12-31 — A Stripe connection isn't undone by something else happening at the same time

**What was wrong.** Found by an audit of the reconnect change (2026-12-30).

- A lender reconnects their old Stripe account in one tab while "Connect a different account" is still running in another. The new account replaced the old one a moment later. Both tabs said it worked, and autopay on the old one stayed off.
- A status check that overlapped a disconnect put the connection back, so autopay could run again. Three things could do it: the Refresh button, Stripe's "account updated" event, and the daily onboarding check. The daily check left a connection with no account in it, which then blocked reconnecting.
- When Stripe ended our access, or the account was closed, Settings said "Not connected" and had no Disconnect button. It said the same when Stripe just didn't answer.

**What changed.**

- Connecting a new account checks again when it saves. If another account was connected since, that one stays, and the late tab is told so and shows it. A first connect, a double click, and disconnecting then connecting a different one work as before.
- The new account made at Stripe and not kept is left alone: it is the lender's own Standard account, with nothing in it, and we don't delete it. If they later disconnect and choose a different account, they get that same one, as long as the same person asks, the organization's name hasn't changed, and Stripe still remembers the request (at least a day). Otherwise Stripe makes another.
- A status check can only change a connection that is still there and still for the same account. It never makes one. All three go through one function.
- When Stripe doesn't answer, a status check no longer records that the account can't take payments.
- Settings says when Stripe reports the account gone, and Disconnect works. "Couldn't check with Stripe" is shown as temporary, with Refresh and Disconnect. The loan's payment panel in Finance tells the three apart too, instead of asking a connected lender to connect.
- Whether and when autopay restarts is unchanged.

**Proof.** `stripeConnectionTiming.realdb.test.ts` runs the real routes on a real database with a fake Stripe, and holds each race open. `stripeReconnectScreen.test.tsx` and `borrowerMessagesOpenForTheLender.test.tsx` cover the two screens. 27 deliberate breaks, all caught; three got past at first, so tests were added for them. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- We don't listen for Stripe's `account.application.deauthorized` event, which says a lender removed us. We find out when someone opens Settings or a charge is refused. Hearing it needs the event turned on in Stripe as well as code here.
- Payment links on an account Stripe has closed to us can't be turned off from here. The lender is told to do it in Stripe.
- If Stripe doesn't answer while we handle its "account updated" event, that update is skipped, and our saved copy is old until the next one or a Refresh. Charges ask Stripe live, so this affects only what Pax and Today say.
- When a borrower or lender starts a card payment and Stripe can't be asked, the refusal says the account isn't cleared for charges, not that we couldn't check. Nothing is charged either way.
- Never tried against real Stripe. Step 14 of `docs/testing/verification-plans/03-stripe-test-mode.md` does.
