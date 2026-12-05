-- One line per (table, organization): "table|org|rows|md5 of every row's text".
-- Covers EVERY public table that has an organization_id column, so a restore
-- that loses, duplicates or alters one tenant's rows changes a line. Run the
-- same file against the source and the restored database and diff the output.
\pset format unaligned
\pset tuples_only on
select c.table_name || '|' || r
  from information_schema.columns c,
       lateral unnest(xpath('/table/row/r/text()', query_to_xml(
         format('select coalesce(organization_id::text, ''null'') || ''|'' || count(*)::text || ''|'' || md5(string_agg(t::text, E''\n'' order by t::text)) as r from %I t group by organization_id', c.table_name),
         false, false, ''))) as r
 where c.table_schema = 'public' and c.column_name = 'organization_id'
   and c.table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')
 order by 1;
