## 2026-12-30 — A payment link lets a borrower who is behind pay one payment or catch up

**What was wrong.**

- When a borrower was two or more payments behind, the lender's payment link asked for one payment and the late fees. The borrower portal has offered both amounts for a while. The link had no way to bring the loan up to date.

**What changed.** Founder decision 2026-12-30.

- When more than one payment is due, "Generate payment link" gives the lender a link to a small page of ours. The borrower picks one payment or everything due, then pays by card on the lender's own Stripe account.
- A Stripe payment link asks for one amount, and two of them could both be paid. So the page opens one Stripe card page at a time. Picking the other amount closes the first, and if the first was paid a moment before, that payment is recorded and no second page opens.
- Both amounts come from the function the borrower portal uses. They are worked out when the page is opened and again when one is picked. An amount that has changed charges nothing and is shown again. The card page lasts an hour.
- The payment is posted by the same rule as a portal payment. One payment moves the due date one month, and catching up moves it past every payment that was due.
- The link takes one payment. It is turned off by everything that turns off a Stripe link (a recorded payment, autopay, disconnecting Stripe, closing or deleting the note), and also when the note is given another borrower. An open card page is closed with it.
- If a payment still arrives after another was recorded, both go on the note and the lender gets an alert on Today.
- The page shows the lender's name, the note number and the two amounts. It does not name the borrower, or show a balance, a date or how many payments were missed. The code in its address is masked in logs, and the page is rate limited.
- Finance shows the lender both amounts before and after the link is made.
- A borrower who is current or one payment behind gets the same Stripe link as before.

**Proof.** `notePaymentChoice.realdb.test.ts` drives the real routes and webhook on a real database with Stripe kept in memory; `paymentLinkScreens.test.tsx` covers the lender's and the borrower's screens. 25 deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A Stripe link sent while the borrower was one payment behind stays a one-payment link when they fall further behind. The lender gets the choice by generating the link again.
- If Stripe can't be reached when a payment is recorded, a card page already open can still be paid for up to an hour. That payment is recorded and the lender is told.
- A payment made in the borrower portal just after one on the link is recorded, but the lender gets no "two payments" alert for it. The portal worked this way before.
- Not tried against Stripe itself, only the stand-in.
