## 2026-12-30 — Connecting Stripe again offers the account they had

**What was wrong.**

- After disconnecting Stripe, "Connect Stripe" always made a new Stripe account. Past payments and every borrower's autopay authorization stayed on the old one.
- The second time a lender disconnected the same account, nobody told them autopay had stopped.

**What changed.** Founder decision 2026-12-30.

- Settings → Billing offers "Reconnect" first, with the account's name at Stripe and the last 4 of its id. "Connect a different Stripe account" is second. If they had several, each is offered, the last one disconnected first.
- Reconnecting puts the same account back. If Stripe still needs information, its page opens for that account.
- If Stripe says the account is gone, or no longer lets us use it, the screen says so and offers a different one. If Stripe doesn't answer, that is said instead and nothing changes.
- The browser names our own record of the account, looked up inside the organization, never a Stripe account id. An account another organization has connected now is refused and explained.
- A page left open from before the disconnect can no longer make a new account without asking. Two clicks on "Connect" get one new account, not two, even when the second gets through after the first has saved.
- Autopay follows the rule from 2026-12-28: it starts again for borrowers who authorized that account, and stays off for the rest. The lender sees how many of each before and after, and how many have a payment due already. The borrower's page says it too, and that they can withdraw.
- Payment links the disconnect turned off stay off.
- "Autopay stopped" is raised once per disconnect, and closes when the account is back.
- "Complete onboarding" also shows when Stripe asks for more later. The screen told people to press it when it wasn't there.

**Proof.** `stripeReconnect.realdb.test.ts` runs the real routes on a real database with a fake Stripe: the same account back, another organization's record and account, a gone account, Stripe down, two clicks at once, the second disconnect. `stripeReconnectScreen.test.tsx` covers the screen. 34 deliberate breaks, all caught; removing the lock that keeps one connection per organization was missed at first, so a test now holds that race open. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Accounts disconnected before 2026-12-28 were not recorded, so they can't be offered.
- Borrowers are not emailed when autopay starts again. A payment that came due meanwhile can be taken within the hour. Founder question: should they get notice first?
- If Stripe takes back our access while the account is still connected here, Settings reads "Not connected", Connect fails, and there is no Disconnect button. That was so before this.
- Never tried against real Stripe. Step 14 of `docs/testing/verification-plans/03-stripe-test-mode.md` does.
