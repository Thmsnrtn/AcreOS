## 2027-01-01 — A borrower's monthly statement is emailed even when the first try fails

**What was wrong.** When a borrower's monthly statement email didn't go out, it was never tried again: a daily limit, a short outage, or a lender who connected their email a day late meant no email that month. The lender wasn't told whose statement was missed or why. And every statement email ended with a note we had written to ourselves.

**What changed.**
- Once a day, each open loan's latest statement is looked at again if it hasn't gone out and is no more than 35 days old. A passing failure is tried up to five times in all. A statement that waited because the lender had no email connected goes out within a day of them connecting one. One with no address, or an address that refused it, goes out after the borrower's record is corrected.
- Nothing is sent twice. If we can't tell whether an email went out, it isn't sent again, and the lender is asked to check with the borrower.
- The lender's team is told once, in the app and by email, with its own switch in Settings. With no email connected it is one notice however many statements are waiting. Otherwise the notice names the borrower, the month and the reason.
- A note's own page now lists its last six statements and says whether each was emailed, and why not.
- The note to ourselves is gone from the email. It ends with the lender's name and, if their return address has passed its check, that address. It also says that payments received since aren't included, because it can now arrive days later. A new test reads all the text the app writes for notes like that one.
- When someone's account is erased on their request, a teammate's copy of the name and email is cleared too. Screens then say "Team member".

**Proof.** New tests run the real statement maker, email service and database, with stand-ins for the mail provider and the lender's email connection: each reason above, the 35-day limit, a closed loan, a borrower who is behind, a send that was cut off part-way, and the daily job. 26 deliberate breaks were each caught by a test. The tests around it: 3232 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- After several failures in a row, our email service pauses for a minute, and a statement that meets that pause is still recorded as "can't tell", so it isn't tried again. The separate change that records it as not sent fixes this.
- The email for a loan the lender bought points to the borrower portal, which only shows statements for loans the lender wrote.
- Lenders can see whether a statement was emailed, but can't open the statement itself from the note page.
