## 2026-12-28 — One bought note can be typed in

**What was wrong.**

- A note you bought could be added only from a CSV file. Someone with one note and no file had to build a one-row spreadsheet first, or could not start.

**What changed.**

- The import dialog has a "Type one note in" link that opens a form with the same fields the file import reads.
- What is typed goes through the same check and the same save as a file. A value that does not fit shows its problem under its own field, the cursor goes there, and nothing is saved until every field passes.
- Who services the note and the two questions about the loan are asked every time and never assumed.
- Each value is recorded as typed in by that person on that day, never as read from a file. The note's page labels a value typed over a file's cell the same way: "Typed in".
- A note number already in the book is refused, and the note that has it is left alone.
- Two messages no longer talk about a tape, because the form shows them too.

**Proof.** `typedNote.realdb.test.ts` drives the real form into the real routes and a real database. Eighteen deliberate breaks each fail a test. The form was also opened in a browser at desktop and phone width. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The other questions in the form still say "these notes" and "these loans", because the file import shares them.
- Typing a number in the collateral parcel field does not look the parcel up while you type. It is matched when the note is saved, as with a file.
