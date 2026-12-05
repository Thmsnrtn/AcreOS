/**
 * backfill-tax-identifiers.ts: encrypt any legacy plaintext TIN/EIN/SSN still
 * stored in a tax-identifier column (see TAX_IDENTIFIER_COLUMNS in
 * server/services/taxIdentifierBackfill.ts).
 *
 * SAFETY:
 *   - DRY RUN by default: prints counts only and writes nothing. Pass --write.
 *   - IDEMPOTENT: values already in an envelope are skipped; a second --write
 *     run encrypts zero rows. Each UPDATE is guarded on the value read.
 *   - Counts only — a tax identifier is never printed.
 *   - Requires FIELD_ENCRYPTION_KEY (the same key the write paths use).
 *
 * Usage: DATABASE_URL=... FIELD_ENCRYPTION_KEY=... npx tsx scripts/backfill-tax-identifiers.ts [--write]
 */
import {
  backfillTaxIdentifiers,
  defaultTaxIdentifierBackfillDeps,
  TAX_IDENTIFIER_COLUMNS,
  type TaxIdentifierColumnReport,
} from "../server/services/taxIdentifierBackfill";

export async function runTaxIdentifierBackfill(write: boolean): Promise<TaxIdentifierColumnReport[]> {
  const deps = await defaultTaxIdentifierBackfillDeps();
  return backfillTaxIdentifiers(deps, { write });
}

const isMain = process.argv[1]?.endsWith("backfill-tax-identifiers.ts");
if (isMain) {
  const write = process.argv.includes("--write");
  runTaxIdentifierBackfill(write)
    .then((reports) => {
      console.log(`[backfill-tax-identifiers] ${write ? "WRITE" : "DRY RUN"}: ${TAX_IDENTIFIER_COLUMNS.length} tax-identifier columns in scope`);
      for (const r of reports) {
        console.log(
          `[backfill-tax-identifiers] ${write ? "WRITE" : "DRY RUN"} ${r.column}: scanned=${r.scanned} ` +
            `alreadyEncrypted=${r.alreadyEncrypted} encrypted=${r.encrypted} ` +
            `wouldEncrypt=${r.wouldEncrypt} skippedConcurrent=${r.skippedConcurrent}`,
        );
      }
      process.exit(0);
    })
    .catch((err) => {
      console.error("[backfill-tax-identifiers] failed:", err instanceof Error ? err.message : "unknown error");
      process.exit(1);
    });
}
