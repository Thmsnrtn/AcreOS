## 2026-12-28 — A bounce gives back only what the payment took off the loan

**What was wrong.** On a bought note, a last payment can be recorded with more
principal than is owed. The balance stops at zero, but nothing kept the difference.
If that payment then bounced, its whole amount went back on the loan: $445.39 owed,
$500.00 recorded, and after the bounce the borrower owed $500.00. If an earlier
payment bounced instead, a note the last one had more than covered was reopened with
that earlier amount owed.

**What changed.**
- Each payment now records how much it changed the principal paid beyond what was
  owed, beside what it already records about the schedule. No migration.
- The balance after a payment or a bounce is worked out from that, so it is always
  what was owed less the payments that held, and never below zero.
- A note stays paid off when the payments that held still cover it.
- A balance corrected by hand since is taken as it stands.
- The notes walk-through test counts its days from the lender's today. It counted from
  UTC's, so it failed every US evening.
- Carries the `tar` 8.1.9 security update that has its own pull request, so this one's security check can pass.

**Proof.** `boughtNoteOverpaid.realdb.test.ts` goes through the real payment route: the
case above as each kind of payment, an earlier payment bouncing under a larger last
one, a balance corrected by hand, and 12 notes with random payments and bounces
compared with a plain sum after every step. All 6 deliberate breaks were caught.
The 84 test files that touch the changed code pass (1,374 tests).

Every lint and ratchet step of `npm run check` passes and the commit hook
type-checked it. CI runs the rest.

**Left open.**
- An overpayment recorded before this change left no record of the difference, so its
  bounce still gives back the whole amount.
- Nothing tells the lender that more was recorded than was owed, or that the
  difference may be due back to the borrower.
