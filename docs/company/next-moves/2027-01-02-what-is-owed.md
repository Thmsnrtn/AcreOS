## 2027-01-02 — Notices, statements and the payoff quote ask for the same money

**What was wrong.** A borrower could be given three different amounts for one loan.
- Reminders, late notices and demand letters always asked for one monthly payment. Somebody four payments behind was asked for one, and somebody who had paid part of it was asked for all of it. The words were fixed on the day the notice was prepared, so a payment recorded before it was sent changed nothing.
- The monthly statement left out a part payment in its "Amount due". Its "Amount required to pay off in full" was the balance plus one month's interest, which was not the figure the payoff quote gave for the same day.
- Create Note left sold property out of its required property list. A lot sold with owner financing and marked sold first could not get its note.

**What changed.**
- Every borrower notice takes its amount from the same place as the borrower portal: part payments come off, and every missed payment and any late fee is in. That covers emails, texts and letters, whether the schedule prepares them or somebody sends them by hand.
- The text is written again at the moment it is sent. If nothing is owed any more, or a late notice would go to a borrower who isn't behind, it is not sent and the reason is shown.
- With a late fee owed, a notice adds one line with the total and its two parts. A prepared notice's text can't be edited, because it would be replaced when it is sent.
- The statement asks for what the portal and the payment link ask for, for loans the lender wrote. For bought loans it takes off a part payment, applied or still held. The lines under "How your next payment will be applied" add up to the amount due.
- The statement's payoff is the payoff quote for that day, for written and bought loans. If it can't be worked out, no statement is made and the reason is on record. Statements already made keep their figures.
- Create Note lists sold property, marked "Sold", and says so when the property already has a note.

**Proof.** One test puts the notice, the portal, the payment link, the statement and the payoff quote side by side for the same loan in each state, on a real database. Twenty-six deliberate breaks were each caught. The tests around it: 3897 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- When several payments are due, a notice asks for all of them. The payment link and the statement's "Amount due" still ask for one; the statement gives the whole past-due amount in its own section. A link for the whole amount is separate work.
- Bought loans get no reminders or late notices from RangeMeridian, so there was no notice to correct there.
- "Send reminder" on a loan that is already late uses the "Payment due today" wording. The amount is right; the subject line was left as it was.
- The note warning reads the loans the lender wrote, not bought ones.
