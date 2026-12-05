-- Deterministic multi-tenant seed for scripts/db-restore-drill.sh: three
-- organizations, each with leads, properties, deals and tasks, so the restore
-- is judged on rows that exist. Reserved slug prefix `restore-drill-`.
insert into organizations (name, slug, owner_id)
  select 'Restore Drill ' || g, 'restore-drill-' || g, 'drill-owner-' || g from generate_series(1, 3) g;
insert into leads (organization_id, first_name, last_name)
  select o.id, 'First' || g, 'Last' || o.id from organizations o, generate_series(1, 20) g where o.slug like 'restore-drill-%';
insert into properties (organization_id, apn, county, state, size_acres)
  select o.id, 'APN-' || o.id || '-' || g, 'County ' || g, 'TX', g * 1.5 from organizations o, generate_series(1, 10) g where o.slug like 'restore-drill-%';
insert into deals (organization_id, property_id, type)
  select p.organization_id, p.id, 'acquisition' from properties p join organizations o on o.id = p.organization_id where o.slug like 'restore-drill-%';
insert into tasks (organization_id, title, created_by)
  select o.id, 'Task ' || g, 'drill-owner' from organizations o, generate_series(1, 5) g where o.slug like 'restore-drill-%';
