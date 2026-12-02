-- 0320 — K8-2 / FQ-3 (PR 2): migrate the Pax scheduled-prompt store onto
-- the canonical store and retire both Pax tables.
--
-- What moves where (Step-0 §6(d)–(f); PR 1 #979 built the canonical side):
--   pax_scheduled_tasks      → scheduled_tasks (type = 'pax_prompt',
--                              config = {prompt, userId, timezone,
--                              agentRole}; is_active → status
--                              active/paused; schedule, next_run_at and
--                              last_run_at carried verbatim so no fire
--                              time changes at the switch)
--   pax_scheduled_task_runs  → scheduled_task_runs (0319), task_id
--                              remapped through the copy's own id map.
--
-- Shape: ONE atomic DO block (the 0318 precedent), so the copy, the
-- parity verification, and the drops are inseparable in every run mode —
-- scripts/migrate.mjs's --ddl-only filter classifies by first keyword
-- and DO passes it, so the staging reconcile can never run the drops
-- without the copy. The migration either migrates EVERYTHING or
-- NOTHING:
--   * a copied-count mismatch raises and drops nothing;
--   * a run row whose task no longer exists (orphan task_id) makes the
--     run count mismatch and raises — orphans are never silently
--     discarded;
--   * a task row whose organization_id violates the canonical store's
--     FK to organizations fails the insert and raises — the Pax table
--     has no FK, so a dead-org row would surface here, loudly, for a
--     founder ruling (deletion-ledger discipline, cf. 0318) instead of
--     vanishing.
-- Row history on the Pax task row (lastRunStatus / lastRunSummary /
-- lastRunConversationId / runCount) is derivable from the migrated
-- runs rows (latest run + success count), which is how the re-pointed
-- readers present it after the switch — with ONE exception, cured
-- below: in the retired store a pause-skip stamped only the task row
-- (last_run_status = 'skipped_paused', no runs row), so after the
-- parity check this block materializes that state as a synthesized
-- runs row (run_at = the row's updated_at, the instant the skip was
-- stamped; the same shape the canonical runner writes for its own
-- pause-skips). runCount / lastRunConversationId keep the runs-derived
-- values: where a retired run insert was swallowed, the row cache
-- could overstate them, and the runs history — not the cache — is the
-- truth the readers (and Today's receipts) count from.
--
-- Mirrored statement for statement in scripts/migrate.mjs, where the
-- per-boot CREATE TABLE statements for both Pax tables (0071 / 0117)
-- are also removed so the tables are not recreated on deploy.

DO $$
DECLARE
  src_tasks integer := 0;
  src_runs integer := 0;
  dst_tasks integer := 0;
  dst_runs integer := 0;
  r record;
  new_id integer;
BEGIN
  IF to_regclass('public.pax_scheduled_tasks') IS NULL THEN
    RAISE NOTICE '0320: pax_scheduled_tasks already retired — nothing to do';
    RETURN;
  END IF;

  SELECT count(*) INTO src_tasks FROM "pax_scheduled_tasks";
  SELECT count(*) INTO src_runs FROM "pax_scheduled_task_runs";

  CREATE TEMP TABLE _fq3_task_map (
    old_id integer PRIMARY KEY,
    new_id integer NOT NULL
  ) ON COMMIT DROP;

  FOR r IN SELECT * FROM "pax_scheduled_tasks" ORDER BY id LOOP
    INSERT INTO "scheduled_tasks" (
      "organization_id", "name", "type", "config", "schedule",
      "next_run_at", "last_run_at", "status",
      "retry_count", "max_retries", "retry_delay_minutes", "last_error",
      "created_at", "updated_at"
    ) VALUES (
      r.organization_id, r.name, 'pax_prompt',
      jsonb_build_object(
        'prompt', r.prompt,
        'userId', r.user_id,
        'timezone', r.timezone,
        'agentRole', r.agent_role
      ),
      r.schedule,
      r.next_run_at, r.last_run_at,
      CASE WHEN r.is_active THEN 'active' ELSE 'paused' END,
      0, 3, 5, NULL,
      r.created_at, r.updated_at
    ) RETURNING id INTO new_id;
    INSERT INTO _fq3_task_map (old_id, new_id) VALUES (r.id, new_id);
  END LOOP;

  INSERT INTO "scheduled_task_runs" (
    "task_id", "organization_id", "run_at", "status", "summary",
    "conversation_id", "duration_ms"
  )
  SELECT m.new_id, pr.organization_id, pr.run_at, pr.status, pr.summary,
         pr.conversation_id, pr.duration_ms
  FROM "pax_scheduled_task_runs" pr
  JOIN _fq3_task_map m ON m.old_id = pr.task_id;

  SELECT count(*) INTO dst_tasks
  FROM "scheduled_tasks" st
  JOIN _fq3_task_map m ON m.new_id = st.id;
  SELECT count(*) INTO dst_runs
  FROM "scheduled_task_runs" sr
  JOIN _fq3_task_map m ON m.new_id = sr.task_id;

  IF dst_tasks <> src_tasks OR dst_runs <> src_runs THEN
    RAISE EXCEPTION '0320 parity failure: tasks % -> %, runs % -> % — nothing dropped; escalate before retrying',
      src_tasks, dst_tasks, src_runs, dst_runs;
  END IF;

  RAISE NOTICE '0320: migrated % Pax scheduled tasks and % runs onto the canonical store; retiring both Pax tables',
    src_tasks, src_runs;

  -- Pause-skip state lived ONLY on the task row in the retired store
  -- (last_run_status = 'skipped_paused', no runs row): materialize it
  -- as a runs row (run_at = the row's updated_at, when the skip was
  -- stamped) so the derived latest-run state survives the switch.
  INSERT INTO "scheduled_task_runs" (
    "task_id", "organization_id", "run_at", "status", "summary",
    "conversation_id", "duration_ms"
  )
  SELECT m.new_id, s.organization_id, s.updated_at, 'skipped_paused',
         s.last_run_summary, NULL, NULL
  FROM "pax_scheduled_tasks" s
  JOIN _fq3_task_map m ON m.old_id = s.id
  WHERE s.last_run_status = 'skipped_paused';

  DROP TABLE "pax_scheduled_task_runs";
  DROP TABLE "pax_scheduled_tasks";
END;
$$;
