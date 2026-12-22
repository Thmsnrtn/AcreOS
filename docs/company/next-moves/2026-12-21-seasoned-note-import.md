## 2026-12-21 — Loans you already carry import as current, and Regenerate keeps the payments made

### What was wrong

- Finance → Import notes → "I originated these notes" never read when the next payment is due. Every
  loan was given its first payment date as its next one. A borrower paid up for two years showed as two
  years late, 0 payments made, with collection letters prepared.
- The late fee and the notes column in the file were dropped without a word.
- The mapping screen did not offer the start date or first payment date, which the importer requires. It
  also matched every originated file against the bought-note columns, so a late or service fee column was
  never picked up on its own.
- A loan marked "Late" in the file left the portfolio totals.
- "Regenerate" on a payment schedule put every paid installment back to unpaid, for the lender and the
  borrower. The schedule PDF had a blank date on every line.

### What changed

- The import reads a Next Payment Date or a Paid Through Date, and our own export round-trips the first.
  Installments due before it are marked paid. A paid through date of 12/1 or 12/31 both mean 1/1 is next.
- A loan whose first payment has passed, with neither date, is refused. The row says which column to add,
  and what to enter if nothing has been paid yet. A loan with payments made and no current balance is
  refused too, rather than recorded at the full original amount. So are dates that contradict each other,
  and a fee that is not a dollar amount, such as "5%".
- The late fee and notes reach the note. A paid-off loan gets no next payment date.
- "Late" and "Delinquent" are stored as active. In this book lateness comes from the due date, and
  reminders, autopay and statements only pick up active notes. A "Late" row whose due date is not past is
  refused, so the word is never lost. "Foreclosed" is now stored as foreclosed; it used to become active.
- The mapping screen offers all four dates, and matches an originated file against its own columns. It no
  longer offers payment day or property address, which the import never stored.
- A next payment date sent to `POST /api/notes` is kept. The sample notes now show the due dates written
  for them, for the same reason.
- Regenerate keeps the installments already marked paid. The PDF prints each due date, with no day shift.

### Proof

- New: `tests/unit/seasonedNoteImport.realdb.test.ts` (9 tests, real database, real routes, the PDF's own
  text) and `tests/unit/notesImportDialogMapsDates.test.tsx` (1, the real dialog).
- Eleven mutations, each putting one old behaviour back. Each turned a test red.
- `g11FidelityFix.realdb.test.ts`: four fixtures had a passed first payment and no next date, which is the
  defect. They now state it, with a dated comment. No assertion was loosened.
- 45 neighbouring files, 803 tests, passed; then 22 files, 346 tests, including the two new ones and g11, passed.
- The "as any" ratchet went from 883 to 881.
- `npm run check`: rc 0

### Left open

- **Founder's call:** loans imported before this still carry the wrong next payment date, no late fee and
  no notes. Nothing here changes stored rows. No screen edits a next payment date.
- A schedule Regenerate already wiped still reads 0 paid. The payments themselves are intact.
- The New note form and `POST /api/notes` always record the full principal as the balance, so a loan with
  payments already made belongs in the import. A new note backdated there still starts with its first
  payment due.
- Any other unknown status word in a file still becomes active. "Pending" is one of them.
- The schedule on screen formats dates in the viewer's time zone, so it can show the day before.
