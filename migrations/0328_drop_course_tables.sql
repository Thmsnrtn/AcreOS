-- 0328 — drop the Academy course tables (founder ruling 2026-12-17).
--
-- courses, course_modules and course_enrollments lost their surfaces long
-- ago (the Academy page 2026-06-08, the certification service 2026-12-16,
-- #1413). The last code that read them was the dormant course-completion
-- job, deleted in the same commit as this migration, so nothing can write
-- them any more.
--
-- Mechanism, as ruled ("drop them after checking they are empty"): the
-- three are counted IN PLACE at release time. All three empty -> the
-- tutor_sessions foreign key to courses is dropped (its course_id column
-- stays) and the three tables are dropped, without CASCADE, so an unknown
-- dependency fails the block instead of being dropped with it. ANY row in
-- any of the three -> all three are left untouched and the release log
-- says so loudly; a drop then waits for its own founder decision.
-- Idempotent: absent tables are reported, never an error.
-- destructive-reviewed: drops the three Academy course tables only when all three are empty at release time (founder ruling 2026-12-17); any row leaves all three in place, logged | rollback: recreate from migrations/0003_robust_namora.sql (the tables held no rows when dropped)
DO $mig0328$
DECLARE
  t text;
  n bigint;
  c record;
  absent text[] := '{}';
  holding text[] := '{}';
  present text[] := '{}';
  dependents text[] := '{}';
  tables text[] := ARRAY['course_enrollments', 'course_modules', 'courses'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass(quote_ident(t)) IS NULL THEN
      absent := absent || t;
      CONTINUE;
    END IF;
    present := present || t;
    EXECUTE format('SELECT count(*) FROM %I', t) INTO n;
    IF n > 0 THEN
      holding := holding || format('%s=%s rows', t, n);
    END IF;
  END LOOP;
  -- Any foreign key INTO the three from a table other than the three and
  -- tutor_sessions is a dependency this migration does not know about.
  FOR c IN
    SELECT conrelid::regclass::text AS src, conname
    FROM pg_constraint
    WHERE contype = 'f'
      AND confrelid = ANY (SELECT to_regclass(quote_ident(x)) FROM unnest(present) AS x)
      AND conrelid <> ALL (SELECT to_regclass(quote_ident(x)) FROM unnest(present) AS x)
      AND conrelid IS DISTINCT FROM to_regclass('tutor_sessions')
  LOOP
    dependents := dependents || format('%s.%s', c.src, c.conname);
  END LOOP;
  IF array_length(holding, 1) > 0 OR array_length(dependents, 1) > 0 THEN
    RAISE WARNING '[course-drop] LEFT IN PLACE for the founder before any drop: rows=% unknown_dependents=%',
      COALESCE(NULLIF(array_to_string(holding, ', '), ''), 'none'),
      COALESCE(NULLIF(array_to_string(dependents, ', '), ''), 'none');
    RAISE NOTICE '[course-drop-summary] dropped=none absent=% survivors=% dependents=%',
      COALESCE(NULLIF(array_to_string(absent, ','), ''), 'none'),
      COALESCE(NULLIF(array_to_string(holding, ','), ''), 'none'),
      COALESCE(NULLIF(array_to_string(dependents, ','), ''), 'none');
    RETURN;
  END IF;
  -- tutor_sessions keeps its course_id column; only its key to courses goes,
  -- whatever the key is named on this database.
  IF to_regclass('tutor_sessions') IS NOT NULL AND to_regclass('courses') IS NOT NULL THEN
    FOR c IN
      SELECT conname FROM pg_constraint
      WHERE contype = 'f' AND conrelid = to_regclass('tutor_sessions') AND confrelid = to_regclass('courses')
    LOOP
      EXECUTE format('ALTER TABLE tutor_sessions DROP CONSTRAINT %I', c.conname);
    END LOOP;
  END IF;
  FOREACH t IN ARRAY present LOOP
    EXECUTE format('DROP TABLE %I', t);
  END LOOP;
  RAISE NOTICE '[course-drop-summary] dropped=% absent=% survivors=none dependents=none',
    COALESCE(NULLIF(array_to_string(present, ','), ''), 'none'),
    COALESCE(NULLIF(array_to_string(absent, ','), ''), 'none');
END $mig0328$;
