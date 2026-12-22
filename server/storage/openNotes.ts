/**
 * A note that is still OPEN: money is owed on it.
 *
 * Founder ruling 2026-12-20, item 5: `classifyNote` (shared/notes/noteBook.ts)
 * decides what a note is, everywhere. Its population is stored status
 * "active" OR "delinquent". A figure that narrows to `status = 'active'` in SQL
 * drops every stored-"delinquent" note from its count, balance and income —
 * the notes the operator most needs to see.
 *
 * This is the SQL form of that population, built from the same list
 * `classifyNote` reads (`OPEN_NOTE_STATUSES`), so the two cannot drift. A
 * reader narrows with it and, where lateness matters, classifies each row in
 * TS. The reads that are `active`-only on purpose (borrower actions: reminders,
 * autopay, the dunning ladder) are named, with their reasons, in
 * tests/unit/noteFiguresReadOpenNotes.test.ts. Periodic statements and the
 * servicing wind-down notice read THIS population (founder ruling 2026-12-20,
 * #1043 comment 7898071254: both reach stored-delinquent borrowers).
 */
import { inArray, type SQL } from "drizzle-orm";
import { notes } from "@shared/schema";
import { OPEN_NOTE_STATUSES } from "@shared/notes/noteBook";

export const openNote = (): SQL => inArray(notes.status, [...OPEN_NOTE_STATUSES]);
