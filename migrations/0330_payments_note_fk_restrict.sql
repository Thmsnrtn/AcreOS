-- 0330 — a note's payment ledger is never cascade-deleted
-- (founder ruling 2026-12-15, #1043 7731655717).
--
-- Migration 0024 set payments.note_id ON DELETE CASCADE, so deleting a note
-- row erased every payment recorded against it — money actually received,
-- the interest reported on a 1098, the history a borrower dispute is settled
-- from. DELETE /api/notes/:id is now a SOFT delete (notes.deleted_at /
-- deleted_by; readers filter through liveNote()), so the application never
-- removes a note row that carries payments.
--
-- This makes the database say the same thing: the foreign key becomes
-- ON DELETE RESTRICT, so a hard delete of a note that still has payment rows
-- is refused (SQLSTATE 23503) instead of silently taking the ledger with it.
-- What it changes: the referential action of one constraint. No row is read,
-- written or removed. Idempotent: DROP IF EXISTS, then ADD.
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "payments_note_id_notes_id_fk";
ALTER TABLE "payments" ADD CONSTRAINT "payments_note_id_notes_id_fk"
  FOREIGN KEY ("note_id") REFERENCES "notes"("id") ON DELETE RESTRICT;
