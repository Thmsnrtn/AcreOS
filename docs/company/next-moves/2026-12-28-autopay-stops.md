## 2026-12-28 — Disconnecting Stripe stops autopay, and a payment that still arrives is recorded

**What was wrong.**

- A lender who disconnected Stripe, or changed to another Stripe account, went on having borrowers on autopay debited every month into the old account. Nobody was told.
- A payment made on a link or page opened before the disconnect was charged by Stripe and then dropped here. The book never showed it and the event never came back. Rent refunds and disputes were lost the same way.
- A borrower coming back from a payment that went through could be told "No card was charged", because the page asked whether the account could take a new charge.

**What changed.**

- A debit is sent only when the account the borrower authorized is the one the lender has connected now. It is checked before the debit is prepared and again just before it is sent. Debits already sent still settle and are recorded.
- The lender gets one alert on Today that names the notes. The borrower's page says autopay has stopped, that nothing will be taken, and who has to act. The same account back resumes it. A different one needs a new authorization.
- The app remembers each Stripe account an organization has had, when it is disconnected or replaced. Payments, refunds and disputes from those accounts are matched to it. The record is never a connection: nothing can start a charge from it.
- An account the organization never had is still refused, and nobody is told.
- A paid session that cannot be recorded (the note or lease was deleted, or posting was refused) gives one alert: "Stripe took a payment we couldn't record", with the amount and what it was for.
- The return check reads the payment on the account it was made on. When Stripe can't be asked, the answer makes no claim about the charge and says not to pay again.
- The disconnect dialog says automatic payments stop and that connecting again sets up a new account.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.
- The notes walk-through test counts its days from the lender's today. It counted from UTC's, so it failed every US evening.

**Proof.**

`stripeDisconnectKeepsTheBook.realdb.test.ts` runs the real engine, webhook and routes on a real database: 17 of its 20 tests fail on the code before this. Thirty deliberate breaks each fail it or the portal page's test; five of them only after the tests were made stricter. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Founder question: connecting again always creates a new Stripe account, so every borrower on autopay has to authorize again. Reconnecting the old account would avoid that.
- An account disconnected before this shipped was not remembered. A payment that still arrives from one is refused as before.
- Between the last check and Stripe receiving the debit there are a few milliseconds nothing here can close.
- The notice about a returned debit can still say autopay will try again on a date, after a disconnect.
- The disconnect dialog does not say how many notes are on autopay. The alert after it does.
