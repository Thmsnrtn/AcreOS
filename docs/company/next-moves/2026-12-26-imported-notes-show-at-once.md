## 2026-12-26 — Imported notes show in the list straight away (first-sale re-check)

### What was wrong

Importing a file of bought notes finished and said so, but the notes list
behind the dialog stayed as it was until the page was reloaded. For a customer
whose first act is an import, an empty list reads as a failed one.

### What changed

client/src/components/notes/NoteTapeImport.tsx: a finished import refreshes the
bought-notes list and the money panel, the same two the originated-note import
refreshes.

### Proof

tests/unit/noteTapeImportUi.test.tsx: a finished import refreshes both, a
refused one refreshes neither. The new test fails without the change.

### Left open

Nothing for this path.
