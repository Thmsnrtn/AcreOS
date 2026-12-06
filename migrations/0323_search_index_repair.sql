-- 0323 — data audit D-3 (issue #1099): search indexes that can serve the
-- search, and replacements for index statements that could never run.
--
-- Five index statements (0007, 0010, 0013 and their scripts/migrate.mjs
-- mirrors) named columns their tables have never had — properties.zip_code,
-- deals.title, marketplace_listings.organization_id, note_payments.due_date,
-- sequence_enrollments.organization_id — so they skipped on every deploy and
-- nothing reported it. The two full-text ones were also built on
-- to_tsvector('english', …), while server/services/fullTextSearch.ts queries
-- to_tsvector('simple', unaccent(…)): even created, the planner could not have
-- used them for the search.
--
-- Here:
--   * leads / properties: GIN indexes on EXACTLY the document expression
--     fullTextSearch.ts matches against. unaccent() is STABLE, so the index and
--     the query both use the IMMUTABLE wrapper public.acreos_unaccent_immutable
--     (0050), which wraps the same dictionary — same text, indexable.
--   * deals: no index. The deals search document spans a JOIN (it includes
--     properties.address), which no single-table expression index can serve;
--     the search narrows by deals.organization_id (indexed) first.
--   * sequence_enrollments: scoped through sequence_id, which had no index;
--     sequencesRepo filters and deletes by it.
--   * marketplace_listings (seller+status) and note_payments (note+due_date)
--     are not replaced: no reader filters on that pair, and
--     note_payments_note_date_idx already covers (note_id, payment_date).
--
-- Additive only. Mirrored statement for statement in scripts/migrate.mjs
-- (as CREATE INDEX CONCURRENTLY there; the release runner is non-transactional).

CREATE INDEX IF NOT EXISTS "leads_search_fts_idx"
  ON "leads" USING GIN (
    to_tsvector('simple', public.acreos_unaccent_immutable(
      coalesce(first_name,'') || ' ' ||
      coalesce(last_name,'') || ' ' ||
      coalesce(email,'') || ' ' ||
      coalesce(address,'')
    ))
  );

CREATE INDEX IF NOT EXISTS "properties_search_fts_idx"
  ON "properties" USING GIN (
    to_tsvector('simple', public.acreos_unaccent_immutable(
      coalesce(address,'') || ' ' ||
      coalesce(apn,'') || ' ' ||
      coalesce(city,'') || ' ' ||
      coalesce(state,'')
    ))
  );

CREATE INDEX IF NOT EXISTS "sequence_enrollments_sequence_idx"
  ON "sequence_enrollments" ("sequence_id");
