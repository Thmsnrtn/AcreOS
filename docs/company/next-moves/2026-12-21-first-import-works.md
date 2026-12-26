## 2026-12-21 — A customer's first import comes in, and Today knows they have a book

Findings 1, 3, 4 and 5 of the data hunt, plus the held-back item on saved views. No migration.

## What was wrong

- **Today greeted customers with a book as new ones.** It looked for leads, properties and deals only. An investor with 40 imported notes, a tax-lien buyer with certificates or a landlord with leases got "Ready to find your first deal?" in place of their decision queue.
- **"Undo this import" could not be followed by a corrected import.** The undone leads still counted as existing, so every row of the corrected file was skipped as a duplicate.
- **The setup wizard's own CSV upload failed on real lists.** It knew exact header names only, so a county list headed "Owner Name" failed every row. It offered .xlsx and could not read one. It then said "Your workspace is ready" even when nothing had come in.
- **The lead importer in Settings and Data import dropped columns it did not know, without saying so.**
- **A saved custom field went blank on screen after Save**, which looked like a lost value.
- **Saved views:** the button named a view whose filters were not on, a default view was never applied, and "Share with team members" did nothing: everyone saw every view.

## What changed

- **Today** counts bought notes, originated notes, tax certificates and leases as a book. Deleted originated notes do not count. The other three tables have no deleted state. Showing the queue also shows the headline, the note card and the cash strip, and those read originated notes only, so an investor whose notes are all bought ones would have read "0 notes late". Bought notes are now reported beside them, under their own name, never added into one total. If they cannot be read, Today says so. A bought note with no due date is counted as such in the headline, not folded into "0 past due".
- **Today's cash strip** measures late and coming-due payments, in both books, from the lender's own calendar day, as Finance does. Against the clock, an originated note due today was in neither figure, and a bought one read as late once UTC reached the next day.
- **Importing again after undo or delete** brings the rows in. A deleted lead blocks its row only if that person opted out or is do-not-contact. One rule, `existingLeadBlocksImport` in `server/services/leads/parcelDedupe.ts`, is used by all four lead importers. The existing-lead reads still include deleted rows.
- **The wizard** opens the Smart CSV importer from the Leads page and moves on only when at least one lead is in, after any undo.
- **`importLeads`** reads an unknown header by its words, with the mapper Smart CSV uses, and lists the columns it did not import in the preview, the result and the background job.
- **Custom fields** keep the saved value on screen. A failed save keeps what was typed.
- **Saved views** are named only while their filters are on. A default view is applied once when the list opens, unless the link already carries a filter. A view that is not shared is visible to its creator only.

## Proof

- New tests, all green: `todayKnowsANoteOrLeaseBook.realdb` (8), `todayNamesTheBoughtNotes` (9), `reimportAfterUndo.realdb` (16), `onboardingImportsTheirOwnFile` (4), `leadImportReadsUnknownHeaders.realdb` (7), `customFieldSaveKeepsTheValue` (4), `savedViewNameMatchesTheList` (7), `savedViewsAreYoursUntilShared.realdb` (3).
- Every fix was put back to its old behaviour once, and its test went red: Today's question about a book (6 failed), the bought notes in the headline (1), the unread book (1), the bought notes on the card (2), the import rule (6), the import rule ignoring opt-outs (10), the wizard always moving on (3), the header mapper (5), the ignored columns (1), the custom field draft (3), the view name (4), the default view (2), private views (3).
- The lender's day on the cash strip: one new test on a real database, red with the clock put back in either book.
- Neighbour tests: 205 files, 3,434 tests, none skipped. One failed, because a new test had not declared the sweep budget. It does now, and the final run of 15 files (190 tests, none skipped), that gate included, passes.
- `npm run check`: every lint and ratchet step rc 0 on this tree, and the commit hook type-checked it. The full run, `check:tests` included, is CI's

## Left open

- Saved views made before today and not marked shared are now visible to their creator only. A view with no recorded creator stays visible to everyone. Teammates can still edit or delete a shared view, as before.
- An undone import whose rows carried a do-not-contact flag still blocks those rows, even if the flag came from a wrongly mapped column. That is the safe direction.
- Restoring a deleted lead after its list was imported again leaves two leads for the same parcel.
- `importLeads` has no screen for placing an unread column by hand. Smart CSV on the Leads page does.
