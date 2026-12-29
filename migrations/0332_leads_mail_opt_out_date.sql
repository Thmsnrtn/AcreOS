-- 0332 — a lead who asked for no more letters
-- (founder decision 2026-12-28: record a stop request for the channel they named).
--
-- Email stops live on the suppression list, and tcpa_consent covers calls and
-- texts. A request to stop letters had nowhere to go: do_not_contact would have
-- stopped every channel, which is not what they asked.
--
-- What it adds: one nullable column. Existing leads have no request on record.
ALTER TABLE "leads" ADD COLUMN IF NOT EXISTS "mail_opt_out_date" timestamp;
