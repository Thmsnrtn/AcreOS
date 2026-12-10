-- 0324 — Field Scout photos save on every database shape (data audit D-2, #1099).
--
-- WHAT WAS WRONG
-- --------------
-- Two shapes of these tables exist, and a DriveMode photo failed on one and
-- was misrecorded on the other:
--
--   * A database built from this repository runs 0003_robust_namora first,
--     whose stale shape (see the warning there and 0004's header) leaves
--     field_scout_photos.filename / mime_type / size_bytes / lead_id NOT NULL
--     and field_scout_visits.lead_id / latitude / longitude NOT NULL. The
--     route writes none of the first three, so EVERY photo insert failed:
--     `null value in column "filename" … violates not-null constraint`. It
--     also carries a visit_id foreign key, and the route wrote visit_id = 0
--     when the client named no visit — which DriveMode never does — so the
--     insert would have failed on the key next.
--   * The canonical shape (scripts/migrate.mjs's CREATE) has visit_id NOT
--     NULL and no key, so the same photo saved with visit_id = 0: a reference
--     to a visit that does not exist.
--
-- WHAT THIS DOES
-- --------------
-- A photo taken outside a logged visit has no visit, so visit_id becomes
-- nullable (shared/schema.ts follows) and the route records NULL. The stale
-- 0003 NOT NULLs the code has never written are relaxed to match the schema.
-- No column is dropped and no row is deleted. Rows that recorded visit 0 are
-- corrected to NULL — serial ids start at 1, so 0 never named a visit.
--
-- One DO block, so it runs whole in every mode (migrate.mjs --ddl-only
-- passes DO), and so a column one shape does not have is simply not in the
-- loop: DROP NOT NULL on a nullable column is a no-op, and the loop only
-- visits columns that exist.

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT table_name::text AS t, column_name::text AS col
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND is_nullable = 'NO'
      AND (table_name::text, column_name::text) IN (
        ('field_scout_photos', 'visit_id'),
        ('field_scout_photos', 'lead_id'),
        ('field_scout_photos', 'filename'),
        ('field_scout_photos', 'mime_type'),
        ('field_scout_photos', 'size_bytes'),
        ('field_scout_visits', 'lead_id'),
        ('field_scout_visits', 'latitude'),
        ('field_scout_visits', 'longitude')
      )
  LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN %I DROP NOT NULL', c.t, c.col);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'field_scout_photos' AND column_name = 'visit_id'
  ) THEN
    UPDATE "field_scout_photos" SET "visit_id" = NULL WHERE "visit_id" = 0;
  END IF;
END
$$;
