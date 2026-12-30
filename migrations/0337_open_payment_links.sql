-- 0337 — which payment link is out for a note, and which card page is open for
-- a lease.
--
-- A lender's payment link and a landlord's rent link were made at Stripe and
-- forgotten here, so an earlier one stayed payable beside the new one. Naming
-- the one that is out lets it be used again, or turned off when it is replaced
-- or a payment is recorded.
--
-- What it adds: two nullable columns. Existing notes and leases name none.
ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "payment_link_id" text;
ALTER TABLE "rental_leases" ADD COLUMN IF NOT EXISTS "rent_checkout_session_id" text;
