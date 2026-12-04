-- 0318 — P9-1: retire the `org_api_keys` table (guarded drop).
--
-- The per-org API-key surface was retired 2026-11-08 (W3.6-B, PR #752):
-- GET/POST/DELETE /api/org/api-keys were the table's only reader and
-- writer, and the `acos_` keys it minted were accepted by no AcreOS
-- endpoint — the keys are proven inert. The schema declaration, the
-- secretColumns verifier registration, and the table itself were left
-- in place at retirement because dropping a table or its rows is
-- customer-data deletion, a founder hard-stop (deletion-ledger process).
--
-- Founder decision: Tom approved deleting the table and its rows
-- through the deletion-ledger process on 2026-11-29 (founder batch
-- approval, options widget; briefed 2026-11-26 with the row question
-- explicit). Execution follows the deletion-ledger process's standing
-- form (0294/0295/0296): GUARDED and ATOMIC — if the table holds any
-- row, this migration drops nothing and stops with an error so the
-- founder can rule on the actual population; the drop executes only
-- when the table is empty.
--
-- Rows are NOT migrated into the live `api_keys` table: dead,
-- unverifiable credentials (SHA-256 hashes of keys no endpoint ever
-- accepted) do not enter the live credential surface.
--
-- Mirrored statement for statement in scripts/migrate.mjs, where the
-- per-boot CREATE TABLE for org_api_keys is also removed so the table
-- is not recreated on deploy.

DO $$
DECLARE
  has_rows boolean;
BEGIN
  IF to_regclass('public.org_api_keys') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM "org_api_keys" LIMIT 1)' INTO has_rows;
  ELSE
    has_rows := false;
  END IF;
  IF has_rows THEN
    RAISE EXCEPTION 'org_api_keys holds rows; nothing is dropped (P9-1 retires it only when empty — escalate to the founder)';
  END IF;
  DROP TABLE IF EXISTS "org_api_keys";
END;
$$;
