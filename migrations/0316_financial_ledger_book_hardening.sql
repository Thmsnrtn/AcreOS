-- 0316 — Q8 Money Ledger slice S1: financial_ledger gains the book
-- discriminator (D1 = Option A: one physical ledger, two books separated in
-- the database). Design: q8-money-ledger-dedup-design-2026-11.md §2.4/§3-S1;
-- build brief: q8-money-ledger-s1p1-prep-2026-11.md §2.1.
--
-- All existing rows are platform rows. No customer rows are written by this
-- migration or by any code in this slice; the customer-record columns and
-- their CHECKs land in S2. S1 is: the `book` column, the book/bucket/category
-- separation CHECKs for the rows that can exist, the append-only trigger,
-- and (in code) the explicit book predicate on every platform reader.
--
-- The append-only trigger's UPDATE carve-out honours BOTH shapes of the one
-- lawful UPDATE (S0 Item 4 + Amendment (d)): orgDeletion.ts's explicit
-- `UPDATE financial_ledger SET organization_id = NULL WHERE organization_id =
-- <org>` and the FK ON DELETE SET NULL on organization_id — same resulting
-- shape: a platform row, only organization_id changing, to NULL. DELETE has
-- no production carve-out for platform rows (financial_ledger is in
-- RETAINED_TABLES, so neither purge path deletes ledger rows); a
-- customer_record row (none can exist before S2) may be deleted only by the
-- explicit org-purge routine with the D3 session flag set
-- (app.org_purge = 'on'). The flag branch is created now, inert for platform
-- rows, so S2 does not need to replace the trigger.
--
-- All statements idempotent; mirrored statement for statement in
-- scripts/migrate.mjs.

ALTER TABLE "financial_ledger"
  ADD COLUMN IF NOT EXISTS "book" text NOT NULL DEFAULT 'platform';

ALTER TABLE "financial_ledger" ALTER COLUMN "bucket" DROP NOT NULL;

-- Book vocabulary.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_book_chk') THEN
    ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_book_chk"
      CHECK ("book" IN ('platform', 'customer_record'));
  END IF;
END $$;

-- Platform rows always carry a bucket (restores, per-book, the guarantee the
-- dropped NOT NULL gave globally).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_platform_bucket_chk') THEN
    ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_platform_bucket_chk"
      CHECK ("book" <> 'platform' OR "bucket" IS NOT NULL);
  END IF;
END $$;

-- Customer rows never carry a bucket — this is what makes getBucketBalance /
-- getContributionMargin structurally blind to them even before predicates.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_customer_bucket_null_chk') THEN
    ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_customer_bucket_null_chk"
      CHECK ("book" <> 'customer_record' OR "bucket" IS NULL);
  END IF;
END $$;

-- Category separation, both directions (design §2.4).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_platform_category_chk') THEN
    ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_platform_category_chk"
      CHECK ("book" <> 'platform'
             OR "category" NOT IN ('customer_receipt', 'customer_receipt_reversal'));
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'financial_ledger_customer_category_chk') THEN
    ALTER TABLE "financial_ledger" ADD CONSTRAINT "financial_ledger_customer_category_chk"
      CHECK ("book" <> 'customer_record'
             OR "category" IN ('customer_receipt', 'customer_receipt_reversal'));
  END IF;
END $$;

-- Append-only enforcement (Rule 6). Precedent in-repo: migration 0239's
-- emd_events_refuse_update trigger.
CREATE OR REPLACE FUNCTION "financial_ledger_refuse_mutation"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Carve-out (S0 Item 4 / Amendment (d)): the org-detach update — ONLY
    -- organization_id changes, to NULL, on a platform row. Covers both the
    -- FK ON DELETE SET NULL and orgDeletion.ts's explicit statement, which
    -- have exactly this shape.
    IF OLD."book" = 'platform'
       AND NEW."organization_id" IS NULL
       AND NEW."id" IS NOT DISTINCT FROM OLD."id"
       AND NEW."book" IS NOT DISTINCT FROM OLD."book"
       AND NEW."bucket" IS NOT DISTINCT FROM OLD."bucket"
       AND NEW."category" IS NOT DISTINCT FROM OLD."category"
       AND NEW."amount_cents" IS NOT DISTINCT FROM OLD."amount_cents"
       AND NEW."feature" IS NOT DISTINCT FROM OLD."feature"
       AND NEW."provider" IS NOT DISTINCT FROM OLD."provider"
       AND NEW."external_event_id" IS NOT DISTINCT FROM OLD."external_event_id"
       AND NEW."invoice_id" IS NOT DISTINCT FROM OLD."invoice_id"
       AND NEW."campaign_id" IS NOT DISTINCT FROM OLD."campaign_id"
       AND NEW."posted_at" IS NOT DISTINCT FROM OLD."posted_at"
       AND NEW."posted_by" IS NOT DISTINCT FROM OLD."posted_by"
       AND NEW."notes" IS NOT DISTINCT FROM OLD."notes"
       AND NEW."created_at" IS NOT DISTINCT FROM OLD."created_at"
    THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION
      'financial_ledger is append-only: UPDATE refused on row id=%. Correct a posting by posting a reversing row, never by rewriting one.',
      OLD."id";
  END IF;
  -- DELETE: platform rows are never deleted (SET NULL detach only). A
  -- customer_record row (none can exist before S2) may be deleted ONLY by the
  -- explicit org-purge routine with the D3 session flag set.
  IF OLD."book" = 'customer_record'
     AND current_setting('app.org_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION
    'financial_ledger is append-only: DELETE refused on row id=%. Platform rows detach via organization_id SET NULL; customer rows are deleted only by the org-purge routine.',
    OLD."id";
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "financial_ledger_no_mutation_trg" ON "financial_ledger";
CREATE TRIGGER "financial_ledger_no_mutation_trg"
  BEFORE UPDATE OR DELETE ON "financial_ledger"
  FOR EACH ROW EXECUTE FUNCTION "financial_ledger_refuse_mutation"();
