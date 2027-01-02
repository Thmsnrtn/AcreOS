## 2027-01-02 — The notes file says whose loan is whose

**What was wrong.** The notes file from Finance named the borrower and the property only by internal number, so an accountant couldn't tell whose loan was whose. Sample notes were in it with nothing marking them, though Finance leaves them out of its totals, so the file added up to more than the page.

**What changed.**
- The file has five new columns: Sample (Yes or No), Borrower First Name, Borrower Last Name, Property APN and Property Address. This covers the Finance button, Data export, and the notes file inside the full archive.
- The Finance button records who took the file before it is sent, because the file now names people.
- A file that names borrowers can be imported, so importing it back into the same account no longer risks doubling the book: a row with the ID, amount and start date of a loan already there is counted as a duplicate and skipped. Two real loans on the same terms have two IDs and are both kept. A loan deleted here can come back from the file.
- A sample loan in the file is refused with the reason, so it can't arrive in another account as a real one.
- Two older tests expected the file to have no names. They now expect the names, and still no email address.

**Proof.** A new test file with seven tests runs the real export and import on a database, and 11 deliberate breaks were each caught. The tests around it: 2239 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A borrower whose lead was deleted shows as a blank name beside their number.
- The JSON version of the file still has numbers only.
- The import still doesn't link a loan to its property.
