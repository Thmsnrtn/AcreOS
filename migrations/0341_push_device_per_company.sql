-- 0341 — a device's phone alerts are kept per company.
--
-- One row per device meant the first company to save a device kept it, and
-- turning alerts on in a second company saved nothing. The row is now unique
-- on the device and the company together.
--
-- What it changes: one unique rule is replaced by a wider one. Every row that
-- met the old rule meets the new one, so no row is changed or removed. The new
-- rule is added before the old one goes, so there is never a moment without
-- one. Idempotent.
CREATE UNIQUE INDEX IF NOT EXISTS "push_subscriptions_endpoint_org_uk" ON "push_subscriptions" ("endpoint", "organization_id");
ALTER TABLE "push_subscriptions" DROP CONSTRAINT IF EXISTS "push_subscriptions_endpoint_key";
