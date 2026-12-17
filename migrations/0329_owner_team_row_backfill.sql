-- 0329 — every organization owner holds an active owner team row
-- (DEFECT-0265 (1), founder word 2026-12-17).
--
-- requireRole reads team_members, not organizations.owner_id, so an owner
-- with no active team row is refused by their own org. Signup always wrote
-- the row; the support transfer-ownership route did not, and nothing else
-- guaranteed it. The writers now go through ensureActiveOwnerRow
-- (server/services/orgOwnerRow.ts); this block repairs rows written before.
--
-- What it changes: for each organization whose owner has NO team row at all,
-- it inserts one (role owner, active). That is the whole write.
-- What it leaves alone, and counts: an owner whose row exists but is
-- INACTIVE, and an owner whose active row carries another role. Either may be
-- a deliberate support action, so the release log names the count instead of
-- overriding it.
--
-- The NOTICE line is the measurement the ruling asked for: inserted=0 on the
-- first production release means there was nothing to repair.
-- Idempotent: a second run inserts nothing.
DO $mig0329$
DECLARE
  inserted bigint;
  inactive_left bigint;
  nonowner_role bigint;
BEGIN
  IF to_regclass('team_members') IS NULL OR to_regclass('organizations') IS NULL THEN
    RAISE NOTICE '[owner-team-row-backfill] skipped: tables absent';
    RETURN;
  END IF;

  SELECT count(*) INTO inactive_left
    FROM organizations o
   WHERE o.owner_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM team_members t
                  WHERE t.organization_id = o.id AND t.user_id = o.owner_id)
     AND NOT EXISTS (SELECT 1 FROM team_members t
                      WHERE t.organization_id = o.id AND t.user_id = o.owner_id
                        AND t.is_active);

  SELECT count(*) INTO nonowner_role
    FROM organizations o
   WHERE o.owner_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM team_members t
                  WHERE t.organization_id = o.id AND t.user_id = o.owner_id
                    AND t.is_active)
     AND NOT EXISTS (SELECT 1 FROM team_members t
                      WHERE t.organization_id = o.id AND t.user_id = o.owner_id
                        AND t.is_active AND t.role = 'owner');

  INSERT INTO team_members (organization_id, user_id, role, is_active, joined_at)
  SELECT o.id, o.owner_id, 'owner', true, now()
    FROM organizations o
   WHERE o.owner_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM team_members t
                      WHERE t.organization_id = o.id AND t.user_id = o.owner_id);
  GET DIAGNOSTICS inserted = ROW_COUNT;

  RAISE NOTICE '[owner-team-row-backfill] inserted=% inactive_left=% nonowner_role=%',
    inserted, inactive_left, nonowner_role;
  IF inactive_left > 0 OR nonowner_role > 0 THEN
    RAISE WARNING '[owner-team-row-backfill] % owner(s) with only an inactive row and % with a non-owner active role were left unchanged; requireRole refuses them until support restores the row',
      inactive_left, nonowner_role;
  END IF;
END
$mig0329$;
