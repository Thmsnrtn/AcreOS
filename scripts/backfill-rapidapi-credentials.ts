/**
 * backfill-rapidapi-credentials.ts: copy every org's legacy RapidAPI apiKey from
 * organizationIntegrations into the canonical byok vault (P9-2f, Stage 2 of
 * docs/company/credential-consolidation-plan.md, RapidAPI portion).
 *
 * SAFETY:
 *   - DRY RUN by default: prints counts only and writes nothing.
 *     Pass --write to copy.
 *   - NEVER overwrites an existing active vault credential.
 *   - Legacy rows are left intact (retirement is Stage 4, founder-gated).
 *   - Disabled legacy rows are skipped (the vault has no enabled flag).
 *   - IDEMPOTENT: a second --write run copies zero rows.
 *   - The report contains counts only — never a credential value.
 *
 * Usage: DATABASE_URL=... npx tsx scripts/backfill-rapidapi-credentials.ts [--write]
 * NOTE: shipped, not run against any live environment by the P9-2f lane;
 * running it on staging is post-merge coordinator work.
 */
import {
  backfillRapidapiCredentials,
  defaultRapidapiBackfillDeps,
  type RapidapiBackfillReport,
} from "../server/services/providers/rapidapiBackfill";

export async function runRapidapiBackfill(write: boolean): Promise<RapidapiBackfillReport> {
  const deps = await defaultRapidapiBackfillDeps();
  return backfillRapidapiCredentials(deps, { write });
}

const isMain = process.argv[1]?.endsWith("backfill-rapidapi-credentials.ts");
if (isMain) {
  const write = process.argv.includes("--write");
  runRapidapiBackfill(write)
    .then((r) => {
      console.log(
        `[backfill-rapidapi-credentials] ${write ? "WRITE" : "DRY RUN"}: scanned=${r.scanned} ` +
          `withLegacyKey=${r.withLegacyKey} alreadyInVault=${r.alreadyInVault} ` +
          `copied=${r.copied} wouldCopy=${r.wouldCopy} skippedNoKey=${r.skippedNoKey} ` +
          `skippedDisabled=${r.skippedDisabled}`,
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error("[backfill-rapidapi-credentials] failed:", err);
      process.exit(1);
    });
}
