## 2026-12-21 — Imports keep everything: files open, printed APNs are found, namesakes are kept, and the export holds what it says

## What was wrong

- **Imported documents could not be opened.** The ZIP import on /import said "3 imported". The files were stored and a line was written to the activity log, but the Documents panel reads a different table, so there was nothing to open. A lead had no place that showed them at all, and there was no undo.
- **A parcel searched by its printed number was not found.** "123-45-678" found nothing in the search box, for properties or leads, with or without the dashes.
- **A second person with the same name was skipped,** even with their own email and phone. The import counted them as a duplicate and did not say why.
- **Settings > Import counted the first 100 rows only,** and refused files over 500 rows that the import accepts. For a big file it showed no result counts, because it read the "queued" answer as the finished one.
- **"Export everything" left out** leases, tenants, the rent ledger, tax certificates, custom fields, campaigns and tasks.
- **"Set origination terms"** in onboarding, on the Map and on Today promised a default rate and term, and opened the tax settings. No such default exists.
- **An import never checked the plan's cap.** A Free account could import past its lead limit. The same was true of properties and notes.

## What changed

- **Documents.** A property's file is stored and recorded as a normal upload is, so it is in the property's Documents panel and on its timeline. A lead's file is listed under Documents on the lead, with a download. "Undo this import" on /import takes that import's files back out. Files on a record under a legal hold stay, and the message says how many. A file whose APN matches two live properties is refused by name, not attached to one of them. An empty file is refused.
- **Search.** An APN is compared on its letters and digits, in the search box and in the Leads and Properties page searches. An exact number ranks first. The lead's result line shows the APN that matched.
- **Duplicates.** The same email, phone or parcel is a duplicate. The same name is one only when the row brings no email, phone or address the lead lacks. A namesake who asked not to be contacted still blocks the row unless the two carry different details. Both import screens list how many rows were skipped, why, and the first row numbers.
- **Preview.** It counts the whole file and lists later rows with a problem. Its limit is the import's own, 50,000 rows. A big import is followed to the end and shows its own counts.
- **Export.** 14 more CSV files. The archive's README and the Settings copy name what is in it and what is left out: tenants' dates of birth, ID digits and screening records; the bytes of ordinary uploads, which are listed; and settings.
- **Origination.** The links open the new-note form, where the rate and term are entered. The copy no longer mentions a default.
- **Plan cap.** Asked with `checkUsageLimit`, the check the other writers use, before a file is imported or queued and again when a queued file starts. A file that does not fit is refused whole with the normal plan-limit answer.

No schema migration.

## Proof

`npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

New tests, all on the local Postgres unless marked:

| Test | Count |
|---|---|
| `importedDocumentsOpen.realdb` | 7 |
| `printedApnSearch.realdb` | 23 |
| `contactImportKeepsNamesakes.realdb` | 7 |
| `importPlanLimit.realdb` (cap and preview) | 9 |
| `fullExportHoldsEveryRecordTable.realdb` | 5 |
| `importScreensSayWhatHappened` (rendered screens, no database) | 8 |

Neighbours: 118 test files that name a changed module, 2,267 tests. 115 files passed. Two failures were real and are fixed: the export named tenant screening columns (it now lists the tenant columns it does send), and a deleted-lead allowlist row was no longer needed (removed). The third, `reachabilityGate`, timed out under load. All three pass on a re-run.

Each old behaviour was put back, the test went red, and the code was restored: no document record on import (4 red), undo leaves the document (1), printed APN not matched (20), same name is a duplicate (3), preview counts 100 rows (1), preview refuses over 500 (1), tenants read without the organization (1), custom field values read without the organization (1), new tables left out (3), origination link to tax settings (1), route does not ask the cap (3), worker does not ask again (1), skipped rows not shown (3), background import read as finished (2).

## Left open

- Property files imported before this change are still in the export but not in the Documents panel, because they have no record there. Lead files imported before it do open now. Older imports whose files reached storage can be undone too.
- Undo removes the record and every way to open the file. The bytes stay in the organization's private storage, because there is no single-file delete.
- A lead's Documents list shows imported files only. Uploading to a lead needs a new column, so a migration.
- Two rows for the same person inside one file are both imported. The check compares with existing leads only.
- The plan cap counts every row in the file, including rows that would be skipped as duplicates.
- "Fee & escrow setup" on the Map and Today, for people who service notes, also opens the tax settings. It was not part of this work.
- `GET /api/import/jobs` can be read by any member, and its error lines can name a lead's email. That was already so.
