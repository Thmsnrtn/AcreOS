-- 0321 — Route (b): re-point workflows.organization_id and
-- workflow_runs.workflow_id to ON DELETE CASCADE.
--
-- workflows.organization_id has been ON DELETE NO ACTION since 0001.
-- Migration 0024's org-owned CASCADE pass ("when an org is deleted, all
-- its data should go with it") covered 15 constraints —
-- team_members/leads/properties/deals/notes/campaigns/
-- credit_transactions et al. — and missed workflows, which is the same
-- tenant-content class 0024 cascaded. The inconsistency forces every
-- org-deleting surface to delete workflow rows explicitly first:
-- production erasure (server/services/orgDeletion.ts) already sweeps
-- these rows dynamically before deleting the org row, and the
-- gettingStartedSeededOrg realdb teardown needed the same explicit
-- delete composed onto it (Train #1144, cure (a) for PR #1132). This
-- migration removes the inconsistency at the FK; cure (a) stays correct
-- under CASCADE and is unchanged.
--
-- workflow_runs.workflow_id is adjudicated in the SAME migration, as it
-- must be: CASCADE on workflows.organization_id alone would make org
-- deletion abort on workflow_runs' NO ACTION FK for any org whose
-- workflows have run history. workflow_runs is a child record of
-- workflows (0024's second class: "child records CASCADE with parent" —
-- payments→notes, lead_activities→leads). Verified first-hand at build
-- time: orgDeletion's RETAINED_TABLES (the deliberate Art. 17(3)
-- retentions) are exactly audit_events, financial_ledger,
-- mrr_snapshots, purpose_ledger — workflow_runs is NOT retained, and no
-- other retention requirement for run history exists in the codebase
-- (workflow_runs carries no organization_id of its own and is not an
-- append-only ledger; the append-only audit story lives in audit_log /
-- audit_events, which this migration does not touch). Run history is
-- execution history of the workflow row itself: meaningless without it,
-- and already deleted with it by the erasure sweep. CASCADE it is.
--
-- No other FK is touched. Mirrored statement for statement in
-- scripts/migrate.mjs.

ALTER TABLE "workflows" DROP CONSTRAINT IF EXISTS "workflows_organization_id_organizations_id_fk";
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_organization_id_organizations_id_fk"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE;

ALTER TABLE "workflow_runs" DROP CONSTRAINT IF EXISTS "workflow_runs_workflow_id_workflows_id_fk";
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_workflows_id_fk"
  FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;
