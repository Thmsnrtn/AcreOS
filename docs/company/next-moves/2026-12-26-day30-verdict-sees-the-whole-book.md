## 2026-12-26 — The day-30 verdict counts notes, leases and properties (first-sale re-check)

### What was wrong

Thirty days after signup every account gets a verdict and an email. The verdict
counted leads and deals only, so a customer whose book is notes or rentals was
judged to have left: they were told we saw no activity, and the founder got a
card to rescue them. The email also said a trial had been extended, which
nothing does, and linked to pages the product does not have.

### What changed

server/services/onboardingAutonomy.ts, with the verdict and the wording in the new
server/services/day30Activation.ts

- A deal, a note (originated or bought), a lease, or five leads makes an account
  active. Fewer leads, or a property, makes it at risk. An empty book is the
  only thing called churned.
- The email names what is in the book, promises nothing about the trial, links
  only to the app, and asks for a reply with the support address beside it.
- The founder's card carries the same counts.

### Proof

tests/unit/day30VerdictSeesTheWholeBook.realdb.test.ts (6 tests, real Postgres);
all fail on main.

### Left open

- Sample data still counts as activity.
- The week-1 check-in also counts leads and deals only.
