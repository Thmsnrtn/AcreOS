-- 0319 — K8-2 / FQ-3 (PR 1, additive): canonical `scheduled_task_runs` —
-- the run-history successor to `pax_scheduled_task_runs` (0117), with the
-- same columns and the same meaning, so the Pax readers (Today receipts,
-- Pax-controls view, copilot rail, run history) re-point without shape
-- changes when PR 2 migrates the Pax store onto `scheduled_tasks`.
--
-- Status vocabulary: "success" | "error" | "skipped_paused". The third
-- value carries the org-pause stamp Pax keeps on its task row's
-- lastRunStatus; the canonical task row has no last-run-status column, so
-- this table is the status carrier (Step-0 §2.5: a runs table is
-- effectively required — receipts need count + latest of successful runs,
-- which task-row fields alone cannot reproduce).
--
-- All additive; no existing table is touched. Mirrored statement for
-- statement in scripts/migrate.mjs.

CREATE TABLE IF NOT EXISTS "scheduled_task_runs" (
  "id" SERIAL PRIMARY KEY,
  "task_id" INTEGER NOT NULL,
  "organization_id" INTEGER NOT NULL,
  "run_at" TIMESTAMP DEFAULT NOW() NOT NULL,
  "status" TEXT NOT NULL,
  "summary" TEXT,
  "conversation_id" INTEGER,
  "duration_ms" INTEGER
);

CREATE INDEX IF NOT EXISTS "scheduled_task_runs_task_idx" ON "scheduled_task_runs" ("task_id");
CREATE INDEX IF NOT EXISTS "scheduled_task_runs_org_idx" ON "scheduled_task_runs" ("organization_id");
