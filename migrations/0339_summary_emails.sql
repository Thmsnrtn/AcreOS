-- 0339 — the daily email and the monthly letter.
--
-- 1. An unsubscribe link that turns off one email. Every link stopped every
--    email to that address; these two have their own switch in Settings, and
--    their link turns off that switch. The column names it. A link already sent
--    names none, and keeps stopping everything.
-- 2. One letter per account per month. The save names these two columns in its
--    ON CONFLICT, and without a unique index Postgres refused every one, so no
--    letter was ever stored or sent. The table is therefore empty, and the
--    plain index on the same columns is replaced.
ALTER TABLE "unsubscribe_tokens" ADD COLUMN IF NOT EXISTS "notification_event" text;
CREATE UNIQUE INDEX IF NOT EXISTS "customer_letters_org_month_uk" ON "customer_letters" ("organization_id", "month_key");
DROP INDEX IF EXISTS "customer_letters_org_month_idx";
