## 2026-12-30 — Disconnecting Stripe turns off the payment links borrowers hold

**What was wrong.**

- A lender who disconnected Stripe was told card payments would stop. Payment links already sent to borrowers kept working on the account they had just disconnected, with no end date.

**What changed.**

- Disconnecting turns off every link the lender's notes have out, and closes pages already opened from them. That covers a deleted note's link too.
- It also covers links made before notes kept track of theirs. Those are found by listing the live links on the lender's account; links made for someone else, or by hand in Stripe, are left alone.
- If Stripe can't be reached, the disconnect still goes through and the screen says links can still be paid and where in Stripe to turn them off. The note keeps naming its link.
- A link paid just before is left alone: the payment is recorded when Stripe reports it, as before.
- The question asked before disconnecting now says links are turned off.

**Proof.** `notePaymentLink.realdb.test.ts` drives the real routes on a real database with Stripe kept in memory, and `stripeDisconnectScreen.test.tsx` reads what the lender is told. Thirteen deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A card page opened from the borrower portal, or a tenant's rent page, that is already open when the lender disconnects can still be paid for up to a day. Those payments are recorded.
- A link being made at the same moment as the disconnect can be missed.
