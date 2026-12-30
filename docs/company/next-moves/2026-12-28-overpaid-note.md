## 2026-12-28 — A bounce gives back only what the payment took off the loan

**What was wrong.** On a bought note, a last payment can be recorded with more
principal than is owed. The balance stops at zero, but nothing kept the difference.
If that payment then bounced, its whole amount went back on the loan: $445.39 owed,
$500.00 recorded, and after the bounce the borrower owed $500.00. If an earlier
payment bounced instead, a note the last one had more than covered was reopened with
that earlier amount owed.

Paying a note off also writes its maturity over the paid-through date. When the payment
that did it bounced while a later one still covered the balance, the next bounce worked
back from maturity: money was owed, and the note said nothing was due for years.

**What changed.**
- Each payment now records how much it changed the principal paid beyond what was
  owed, beside what it already records about the schedule. No migration.
- The balance after a payment or a bounce is worked out from that, so it is always
  what was owed less the payments that held, and never below zero.
- A note stays paid off when the payments that held still cover it, a second payoff
  included.
- When it is owed again, it is due from the date it had before it was first paid off,
  whichever payments bounced and in whatever order.
- A balance corrected by hand since is taken as it stands.
- The notes walk-through test counts its days from the lender's today. It counted from
  UTC's, so it failed every US evening.
- Built on the two-bounces fix (its own pull request), which works in the same rule and
  lands first.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `boughtNoteOverpaid.realdb.test.ts` goes through the real payment route: the
case above as each kind of payment, an earlier payment bouncing under a larger last
one, a balance corrected by hand, and 12 notes with random payments and bounces
compared with a plain sum after every step. A further 40 notes with random payments and
bounces are compared, balance and due date, with a fresh note that got only the payments
that held. All 12 deliberate breaks were caught.
The tests that name a changed file pass (87 files). Every lint and ratchet step of
`npm run check` passes and the commit hook type-checked it. CI runs the rest.

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest.

**Left open.**
- A payment recorded as a payoff counts for no month. If an earlier payment bounces and
  the payoff no longer clears the loan, that month still shows as due.
- An overpayment recorded before this change left no record of the difference, so its
  bounce still gives back the whole amount.
- Nothing tells the lender that more was recorded than was owed, or that the
  difference may be due back to the borrower.
