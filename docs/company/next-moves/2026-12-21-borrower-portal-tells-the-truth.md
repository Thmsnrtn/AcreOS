## 2026-12-21 — The borrower portal sends only what it shows, keeps people signed in, and the 1098 can be issued

Builds on #1608 (note payoff and part payments) and includes its commits until that lands. Land #1608 first.

### What was wrong

- Signing in to the borrower portal sent the borrower the lender's whole loan and property record: what the
  lender paid for the parcel, private notes, and the ability-to-repay file. The page showed four of those
  fields. The rest was in the answer behind it.
- The portal never showed or charged late fees, so "Amount due" was less than the statement on the same page.
- A borrower coming back from paying by card was asked to sign in again, with no word about the payment.
- A borrower three payments behind got a statement with one payment as the total past due.
- Due dates showed one day early anywhere west of London, and a payment was "past due" on its due date.
- The portal offered a Form 1098 to every borrower, and none could be produced. The lender had nowhere to
  enter the borrower's tax id and no button for the forms. Behind that, the figures were wrong for a loan
  imported part-way through, for a year still running, and for a loan with no property linked.

### What changed

- The portal's answers are built field by field from one list. A column added to a table later is not sent.
- The portal reads the session it already had. A signed-in borrower opens on the loan, returns from a card
  payment to the result and the new balance, and sees late fees in the amount due. There is a Sign out
  button, because people now stay signed in. A session answers only for the loan link it was opened with.
  A session that could not be checked says so, and is not shown as signed out.
- The statement's total past due is every payment missed, less money already paid toward the oldest, plus
  late fees. It is the count purchased notes already used.
- Due dates print as the day stored, in every time zone. Late starts the day after, on the lender's
  calendar. Finance, the delinquent list, the aging, and Today's note figures all use that same day.
- Tax readiness has a Form 1098 list for the year: which loans are ready and which are missing what. The
  lender records a borrower's tax id there, opens each form, and issues it.
- A form is refused, and says what is missing, when interest from before the import is not in AcreOS, when
  no property is linked, or when the year has not ended.
- A borrower tax id is stored encrypted, shown masked, never logged, and cleared by erasure. Editing a lead
  used to store one as typed. That is sealed now too.
- No schema change.

### Chosen defaults, founder can change

- A borrower cannot download a form before the lender issues it. If the records change after that, the
  download waits for a new issue.
- No form for a year that has not ended.
- A form with incomplete figures refuses. It never estimates.

### Proof

- New: `borrowerPortalAllowlist` (7 tests, the real routes, rows with every column filled in),
  `borrowerPortalStaysSignedIn` (14, the real page), `form1098LenderIssues.realdb` (11, real database),
  `statementTotalPastDue.realdb` (3), `dueDatesAreCalendarDays` (11), `form1098Panel` (4).
- 36 mutations, each putting one old behaviour back. Each turned a test red. Three were not caught the
  first time: two needed a stronger test, and one mutation did not bring the old behaviour back and was
  replaced.
- 435 neighbouring and whole-source files, about 6,660 tests. Seven files failed the first time through and
  were fixed: one real gap (Finance's other figures still counted late from UTC), the rest tests tied to
  the old answer or old wording. The last run was 83 files, 1,314 passed and 1 skipped.
- The full suite was not run here.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

### Left open

- **Founder's call:** should the headline "Amount due" become the full catch-up amount? It is still one
  payment plus late fees. Only the statement's past-due total changed.
- **Before anyone relies on it:** the Form 1098 output has not been through a qualified tax reviewer.
- There is no screen to enter interest received before an import. Such a loan is refused for that year.
- The IRS e-file and Form 1096 are built with the batch but not offered as downloads.
- The record that a form was issued is an audit log entry. Clearing old audit entries un-issues the form.
- The morning briefing, the agents' delinquency check and internal alerts still count late from UTC. So do
  the purchased-note ladders. They can differ from Finance for a few hours around midnight.
- `notes.tsx` and `note-detail.tsx` still format some dates in the viewer's time zone.
- A loan past its maturity date counts missed payments only, not the balloon.
