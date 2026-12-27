## 2026-12-26 — Note import reads one borrower column (first-sale re-check)

### What was wrong

A file of originated notes with the borrower's name in one column ("Borrower"
or "Borrower Name") had every row refused, and the import screen had no field
to map that column to. The screen then showed a green "Import complete" with
0 notes imported.

### What changed

server/services/importExport.ts reads the single column by the rule the lead
importer already uses (`ownerNameFromSingleColumn`): "Last, First" is split and
anything else is kept whole as the last name. The import screen detects the
column and offers it as a choice. When no note came in, it says "No notes were
imported" and that nothing was saved.

### Proof

tests/unit/seasonedNoteImport.realdb.test.ts (real database) and
tests/unit/notesImportDialogMapsDates.test.tsx (the real screen), 3 new cases.

### Left open

"John Smith" in one column is stored as a last name only, as it is for leads,
because the text can't say which word is the surname.
