## 2026-12-30 — An investor's share has a first and a last day

**What was wrong.** On a note bought with investors, the year-end statement multiplied the note's whole year of interest by today's percentage. An investor who bought half a note on November 1 was reported $6,000 on $12,000 of interest, not the $1,000 paid since. Removing an investor deleted them, so somebody who left on October 31 got no statement for their ten months. The check meant to catch a wrong statement used the same formula, so it passed. The database had columns for both dates; no screen asked for them.

**What changed.**
- Adding an investor asks for the first day of their share (today unless changed) and, if it is already over, the last. Removing one asks for the last day and ends the share. A share entered by mistake can still be deleted, in words that say what is lost. Ended shares have their own list.
- The statement counts only the payments dated from a share's first day to its last, both included. A new percentage is a second share, shown as a second line on the same statement.
- A returned payment is taken back from whoever was given it, in the year it was returned, which is when the note's year total drops.
- Each share is worked out once and the fraction of a cent dropped, so shares never add to more than was paid. Two halves of an odd cent used to.
- The check now walks the payments and asks whose each one was, investor by investor. It refuses a whole-year figure, two investors swapped, one left out, and shares over 100% on a day.
- The 100% limit is per day and holds against two adds at once. An ended share frees its percentage from the next day.
- A share from before this has no start date. It still counts from the first payment, and the note, the year-end page and the PDF say so; the date can be set on the note.

**Proof.** `investorSharesHaveDates.realdb.test.ts` runs the real routes, statement and check on a real database (12 tests); `investorSharesHaveDates.test.tsx` uses the real card and year-end page (7). Twenty-one deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- An investor who was removed before today is gone from the records. They can be added again with both dates.
- Statements already sent out were not recalled, and nothing lists which ones a new date changes.
- The servicer's monthly remittance (`servicerRemittance.ts`) has the same fault on another table: a note that changes hands mid-month credits the whole month to the new owner. No screen shows it.
- An investor's email can't be corrected on the screen, so one investor entered under two addresses still gets two statements.
