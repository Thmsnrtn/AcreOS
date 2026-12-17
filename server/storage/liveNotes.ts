/**
 * A note the customer has not deleted.
 *
 * Founder ruling 2026-12-15 (#1043 comment 7731655717, extending the 2026-11-03
 * ruling in docs/company/founder-decisions-2026-11-03-notes.md): deleting a note
 * is a SOFT delete. `DELETE /api/notes/:id` stamps `deleted_at` / `deleted_by`
 * and keeps the row, and the note's payment ledger is never deleted with it.
 *
 * Every read of `notes` applies this predicate, so a deleted note leaves the
 * book: lists, counts and balances, autopay, reminders, statements, the
 * borrower portal, Pax. The reads that must still see a deleted note — the
 * seller-finance origination count, tax reporting of interest actually
 * received, privacy exports, reversals of money that really moved, the sample
 * clear — are named, with their reasons, in
 * tests/unit/deletedNotesLeaveTheBook.test.ts. A new read of `notes` without
 * this predicate fails that test.
 */
import { isNull, type SQL } from "drizzle-orm";
import { notes } from "@shared/schema";

export const liveNote = (): SQL => isNull(notes.deletedAt);
