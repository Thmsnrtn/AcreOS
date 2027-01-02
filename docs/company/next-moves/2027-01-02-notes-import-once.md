## 2027-01-02 — Importing the same notes file twice no longer doubles the book

**What was wrong.** A notes file told a loan already here only by the ID our own export gives it, and only in the account it came from. A lender's own file, or our export brought into another account, was added again in full every time it was imported. A loan deleted here came back from the file once more with each import. An "ID" or "Sample" column with its header in small letters was not read.

**What changed.**
- A row is skipped when a loan to the same borrower, for the same amount and with the same start date, is already in the notes. The borrower is matched by name, however it is written, or by email. The balance, rate and payment may have changed since.
- Each loan here answers for one row only. A borrower's two loans on the same terms are both added from a file that has both, also when a big file is imported in pieces.
- The result gives the reason and the row numbers of the skipped rows, as it does for leads and properties.
- A deleted loan comes back from the file once.
- An old file is recognised before it is asked for what a loan being paid needs today, such as its next payment date.

**Proof.** Eight new tests run the real importer and the real background job on a database, and three more read our own export back in. Eleven deliberate breaks were each caught; a twelfth changes nothing, because a row with no borrower's name is refused first. The tests around it: 1599 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A second real loan to the same borrower, for the same amount on the same day, in a separate file is skipped too. The result names the row, and the loan can be added by hand.
- The plan's limit on notes still counts every row of the file, also the ones already here.
- The same file imported twice at the very same moment can still be added twice.
