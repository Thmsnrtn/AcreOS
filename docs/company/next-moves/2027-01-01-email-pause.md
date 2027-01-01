## 2027-01-01 — One customer's email trouble no longer pauses everyone's

**What was wrong.** After three failures within two minutes the app stops handing email to the provider for a minute. That pause was one for the whole app, though customers can send through their own email accounts, and a refused address counted towards it. Three bad addresses in one customer's campaign stopped every customer's email, and our own receipts and sign-in notices, for a minute. An email caught by the pause was also recorded as "may have gone out", so a receipt or statement caught by it could never be sent again. Stripe had the same flaw: three requests it would not accept paused billing calls for everyone.

**What changed.**
- Each email account has its own pause: one for ours, one for each customer who sends through their own.
- A refused address or an unverified sender no longer counts. The provider answered about one message, so it is up. Network trouble, "slow down" and unexplained failures still count.
- An email that meets the pause is recorded as not sent, with a plain sentence, and can be sent later under the same key. If an earlier try of the same email may have gone out, it is still never repeated on a guess.
- Stripe's pause counts only trouble at Stripe or "too many requests", not a request it turned down.

**Proof.** `emailPauseIsPerAccount.test.ts` sends through the real path with three accounts and checks who is paused, for what, and what happens to the email that meets the pause. 9 deliberate breaks were each caught by a test. The tests around it: 2711 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A one-off email that meets the pause is not tried again by itself. Jobs that run again pick theirs up.
- Trouble in a customer's own email account still counts as an email outage on the founder's side.
- County map lookups still share one pause across all counties.
