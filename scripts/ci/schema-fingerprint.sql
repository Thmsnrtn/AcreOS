-- Deterministic structural fingerprint of the public schema (one row per
-- facet, md5 of its ordered definition) plus exact row counts of every public
-- table EXCEPT the migration ledger itself (which is meant to change on a run).
-- Used by build-schema-from-repo.sh to prove a second real migrate.mjs run is a
-- no-op: run before and after, diff the output.
\pset format unaligned
\pset tuples_only on
select 'columns ' || md5(coalesce(string_agg(table_name || '.' || column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), E'\n' order by table_name, column_name), ''))
  from information_schema.columns where table_schema = 'public' and table_name not like 'migration_ledger_%';
select 'indexes ' || md5(coalesce(string_agg(indexdef, E'\n' order by indexname), ''))
  from pg_indexes where schemaname = 'public' and tablename not like 'migration_ledger_%';
select 'constraints ' || md5(coalesce(string_agg(conrelid::regclass::text || '.' || conname || ':' || pg_get_constraintdef(oid), E'\n' order by conrelid::regclass::text, conname), ''))
  from pg_constraint where connamespace = 'public'::regnamespace and conrelid::regclass::text not like 'migration_ledger_%';
select 'triggers ' || md5(coalesce(string_agg(pg_get_triggerdef(t.oid), E'\n' order by t.tgname, t.tgrelid::regclass::text), ''))
  from pg_trigger t join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and c.relnamespace = 'public'::regnamespace and c.relname not like 'migration_ledger_%';
select 'functions ' || md5(coalesce(string_agg(pg_get_functiondef(p.oid), E'\n' order by p.proname, p.oid::regprocedure::text), ''))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p');
select 'rows ' || t || '=' || n from (
  select c.relname as t,
         (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint as n
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where c.relkind in ('r', 'p') and n.nspname = 'public' and c.relname not like 'migration_ledger_%'
) s order by t;
