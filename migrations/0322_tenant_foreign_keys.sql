-- 0322 — the tenant foreign keys shared/schema declares and no DDL created
-- (data audit D-4, #1099).
--
-- Ten references were declared in Drizzle and never created: the tables were
-- built by CREATE statements without REFERENCES. Org erasure covered them by
-- its sweep, but the database did not enforce them: a row could name an
-- organization, a strategy, an investor profile or a buyer profile that does
-- not exist.
--
-- Each key is added NOT VALID (enforced for every new or changed row at once)
-- and then validated. If a database already holds rows that break a key, the
-- key stays NOT VALID and a WARNING names it with the count. This migration
-- deletes and rewrites nothing. Re-running it is a no-op: a key is looked up by
-- its columns and target, not by its name.
DO $$
DECLARE
  spec text[];
  specs text[][] := ARRAY[
    -- child table, child column, parent table, ON DELETE, constraint name
    ARRAY['contract_assignments', 'organization_id', 'organizations', 'CASCADE', 'contract_assignments_organization_id_fkey'],
    ARRAY['contract_assignments', 'end_buyer_profile_id', 'buyer_profiles', 'SET NULL', 'contract_assignments_end_buyer_profile_id_fkey'],
    ARRAY['investor_verification_requests', 'organization_id', 'organizations', 'NO ACTION', 'investor_verification_requests_organization_id_fkey'],
    ARRAY['investor_verification_requests', 'investor_profile_id', 'investor_profiles', 'NO ACTION', 'investor_verification_requests_investor_profile_id_fkey'],
    ARRAY['market_watchlist_alerts', 'organization_id', 'organizations', 'NO ACTION', 'market_watchlist_alerts_organization_id_fkey'],
    ARRAY['market_watchlist_entries', 'organization_id', 'organizations', 'NO ACTION', 'market_watchlist_entries_organization_id_fkey'],
    ARRAY['negotiation_outcomes', 'organization_id', 'organizations', 'NO ACTION', 'negotiation_outcomes_organization_id_fkey'],
    ARRAY['negotiation_strategies', 'organization_id', 'organizations', 'NO ACTION', 'negotiation_strategies_organization_id_fkey'],
    ARRAY['negotiation_threads', 'strategy_id', 'negotiation_strategies', 'NO ACTION', 'negotiation_threads_strategy_id_fkey'],
    ARRAY['outreach_ab_tests', 'organization_id', 'organizations', 'NO ACTION', 'outreach_ab_tests_organization_id_fkey']
  ];
  existing text;
  orphans bigint;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    -- Both tables and the column must exist; a database without them has
    -- nothing to enforce yet.
    CONTINUE WHEN to_regclass(format('public.%I', spec[1])) IS NULL
              OR to_regclass(format('public.%I', spec[3])) IS NULL
              OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                             WHERE table_schema = 'public' AND table_name = spec[1] AND column_name = spec[2]);

    SELECT con.conname INTO existing
    FROM pg_constraint con
    JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
    WHERE con.contype = 'f'
      AND con.conrelid = to_regclass(format('public.%I', spec[1]))
      AND con.confrelid = to_regclass(format('public.%I', spec[3]))
      AND array_length(con.conkey, 1) = 1
      AND a.attname = spec[2]
    LIMIT 1;

    IF existing IS NULL THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I ("id") ON DELETE %s NOT VALID',
                     spec[1], spec[5], spec[2], spec[3], spec[4]);
      existing := spec[5];
    END IF;

    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = existing
                 AND conrelid = to_regclass(format('public.%I', spec[1])) AND NOT convalidated) THEN
      EXECUTE format('SELECT count(*) FROM %I c WHERE c.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM %I p WHERE p."id" = c.%I)',
                     spec[1], spec[2], spec[3], spec[2]) INTO orphans;
      IF orphans = 0 THEN
        EXECUTE format('ALTER TABLE %I VALIDATE CONSTRAINT %I', spec[1], existing);
      ELSE
        RAISE WARNING '0322: %.% has % row(s) naming a missing %; % is enforced for new rows but left NOT VALID — nothing was deleted',
          spec[1], spec[2], orphans, spec[3], existing;
      END IF;
    END IF;
    existing := NULL;
  END LOOP;
END
$$;
