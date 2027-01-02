## 2026-12-30 — The Land payment smoke originates its note first

**What was wrong.** After every landing, a check on staging makes a loan, asks for its payment link and pays it. It never originated the loan, so the loan was still pending. Payment links used to be made for any loan. Since the payment-link change (17be338d3) a pending loan gets none, as on the borrower's own page, and the check failed at that step. No customer path was affected: a pending loan is one the lender hasn't finished.

**What changed.**

- The check now originates its loan as raw land before it asks for the link, the same call the app makes.
- The payment-link test takes the check's own loan through create, originate and link on a real database, so a rule that refuses it fails before landing and not after.

**Proof.** 3 deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The check itself runs only on staging, after a landing. This branch can't run it.
