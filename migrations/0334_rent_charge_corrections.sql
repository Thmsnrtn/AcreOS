-- 0334 — a rent charge can be voided and a rent late fee waived.
--
-- A charge posted in error, or for a month after the tenant left, stayed in the
-- balance, the aging and the rent roll for good; a late fee once charged could
-- not be taken back. Both corrections keep the charge's row and record what it
-- was, who changed it, when and why.
--
-- rent_payment_allocations.released_cents is how much of a payment's line came
-- back off a charge when it was voided or its fee waived, so a later void of
-- that payment reopens only what is still on the charge.
--
-- The allocation table's unique key gains the line's sequence: money freed from
-- a voided charge can go to another charge the same payment already part-paid,
-- which is a second line for that payment and charge. Every existing row is
-- still unique under the wider key.
--
-- No row changes: columns are nullable, or NOT NULL with a constant default.
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "voided_at" timestamp with time zone;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "voided_by" text;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "void_reason" text;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "voided_amount_cents" bigint;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "voided_late_fee_cents" bigint;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "late_fee_waived_at" timestamp with time zone;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "late_fee_waived_by" text;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "late_fee_waive_reason" text;
ALTER TABLE "rent_charges" ADD COLUMN IF NOT EXISTS "late_fee_waived_cents" bigint NOT NULL DEFAULT 0;
ALTER TABLE "rent_payment_allocations" ADD COLUMN IF NOT EXISTS "released_cents" bigint NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS "rent_payment_allocations_payment_charge_uk";
CREATE UNIQUE INDEX IF NOT EXISTS "rent_payment_allocations_payment_charge_uk" ON "rent_payment_allocations" ("payment_id", "rent_charge_id", "sequence");
