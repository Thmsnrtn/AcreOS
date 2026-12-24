## 2026-12-21 — Bought notes: a bounced payment is owed again, and part payments add up to a month

### What was wrong

- A bounced payment on a bought note put the balance back but left the month
  reading as paid. The note showed no payment due and no days late, and the
  replacement payment then moved it a second month ahead.
- A bounced payoff left the note "paid off", paid through its maturity date,
  with its whole balance owed again.
- A part payment and the top-up that completed it never counted as a month,
  whichever way the screen said to record them. A payer who paid in full in two
  pieces fell a month behind every time.
- "Apply held funds" accepted amounts that had nothing to do with what was
  drawn: draw $400 and take $4,000 off the principal.
- Found on the way: after a bounce the payoff quote still charged interest only
  from the bounced payment's date, so it asked for too little.

### What changed

- Reversing a payment moves paid-through back by exactly the months that
  payment had moved it (none for a held part payment or extra principal). Next
  due, days late, status and the on-time run follow. It is one transaction with
  the ledger entry. Reversing twice or retrying changes nothing.
- A bounced payoff reopens the note where it stood before the payoff.
- Each payment now leaves a small record of what it did to the schedule, in the
  note's existing history table (`note_field_observations`, field
  `payment.schedule`). No migration. A payoff from before this change is
  rebuilt from the import and the ledger. If the records cannot say, the screen
  asks for the paid-through date and records nothing until it has one.
- Part-payment money applied to the note carries forward until it makes a full
  month. An exact regular payment still counts once. The excess of a full
  payment is extra principal and never earns a month.
- Escrow can be part of a month but never earns one on top. The separate audit
  found that a $700 part payment followed by a full $812.50 with $200 of escrow
  counted as two months; it is one, and the $700 still waits.
- "Apply held funds" amounts must equal what is drawn. The server refuses and
  the screen says so before you press Record.
- The payoff quote charges interest from the last payment that did not bounce.
- A paid-through date that is not itself a due date (Oct 10 on a note due the
  15th) no longer makes one payment skip a month.

### Proof

- New tests: `boughtNoteBounceAndPartials.realdb.test.ts` (the real route on a
  real database), `boughtNoteScheduleLedger.test.ts` (the pure rules) and
  `boughtNotePaymentModal.test.tsx` (the real dialog).
- With every test that names the payment route, the schedule, aging, reversals
  or statements: 84 files, 1,275 tests, all passing.
- After the audit: 7 more tests on escrow (5 on the pure rule, 2 through the
  real route), and 5 more mutations of the escrow rule, all red.
- Before that, 16 mutations, each putting one old behaviour back. All 16 turned a test red.

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- A note keeps one payment amount and does not say whether it includes escrow.
  If it does, a payment that finishes one month and part of the next counts one
  month, not two. That errs toward showing money still owed.
- Notes already wrong are not repaired. A payment reversed before this change
  leaves its note a month ahead (or "paid off", for a payoff), and it cannot be
  reversed again. Part-payment pairs already recorded stay one month behind.
  There is no screen to correct a bought note's paid-through date.
- A bounced part payment whose held funds were already applied is still
  refused: an "Apply held funds" entry cannot be reversed.
