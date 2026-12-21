#!/usr/bin/env tsx
/**
 * DEFECT-0277: repay the suppressed mail pieces whose refund was skipped.
 *
 * When a recipient opts out or is deleted during a shipment's hold, the
 * flusher marks the piece `suppressed` and refunds that piece's share of the
 * shipment's debit. Until DEFECT-0271 it passed a suffixed id as the original
 * debit (`<debit>:suppressed`). No debit has that id, so `refundPoolDebit`
 * logged "original debit not found" and wrote nothing. Those customers paid
 * for pieces that were never sent, and the fix does not reach back.
 *
 * This script finds every shipment with suppressed pieces and a debit but no
 * `<debit>:suppressed:refund` row in the ledger, and refunds the suppressed
 * share through `refundPoolDebit` under that same key: the refund the flusher
 * would have written. `refundPoolDebit` picks the purse and caps the amount:
 *  - a debit paid from PURCHASED credits (house mail, pool overflow) returns
 *    the credits to the org's balance;
 *  - a monthly-pool debit from THIS month nets this month's usage;
 *  - a monthly-pool debit from an EARLIER month is recorded under
 *    `refund_prior_period`, which the pool sum does not read (DEFECT-0227):
 *    that month's allowance has closed, so the org gets nothing to spend.
 *    The dry run counts these separately so the founder sees it beforehand.
 *  - a part is never more than what is left of the debit after its other
 *    refunds (a later failure refund, a cancel).
 *
 * The share is the flusher's: floor(debited_cents × suppressed / piece_count).
 * A shipment whose original debit is not in the ledger is listed and skipped:
 * nothing bounds its amount. Running it twice is safe: the refund key is
 * unique, and the second run finds nothing.
 *
 * It moves customer credit. The founder runs it: dry run by default; with
 * `--apply` it exports the candidates to JSON first, then refunds each.
 *
 * Since 2026-12-17 the same repayment also runs ONCE at boot
 * (`repaySuppressedMailRefundsOnce`, marker-guarded), so the next release
 * repays what is owed without anyone running this. The script stays for the
 * dry-run look and for an org-scoped run.
 *
 *   DATABASE_URL=... npx tsx scripts/data/repay-suppressed-mail-refunds.ts          # dry run
 *   DATABASE_URL=... npx tsx scripts/data/repay-suppressed-mail-refunds.ts --apply  # export + refund
 *   ... --org=12,34   # only these organizations
 */
import { connect, exportRows, isMain, parseFlags, type Queryable } from "./_client";
import {
  applySuppressedRefunds,
  findSuppressedRefundCandidates,
  splitCandidates,
  type RefundFn,
  type RefundPurse,
  type SuppressedRefundCandidate,
  type WrittenRefund,
} from "../../server/services/mail/suppressedRefundRepay";

// The rule (candidates, share, purse, refund key) lives in the server
// service, which the boot one-shot also runs; this script is its founder
// CLI: dry run by default, and an export to JSON before any write.
export { findSuppressedRefundCandidates } from "../../server/services/mail/suppressedRefundRepay";
export type { RefundFn, RefundPurse, SuppressedRefundCandidate } from "../../server/services/mail/suppressedRefundRepay";

export interface RepayResult {
  candidates: SuppressedRefundCandidate[];
  /** Candidates with no original debit in the ledger: never refunded. */
  unbounded: SuppressedRefundCandidate[];
  exportPath: string | null;
  applied: boolean;
  /** Per shipment, what the ledger holds under the refund key after the run (apply only). */
  written: WrittenRefund[];
}

export async function repaySuppressedMailRefunds(
  client: Queryable,
  opts: { apply: boolean; outDir: string; refund?: RefundFn; now?: Date; organizationIds?: number[] | null },
): Promise<RepayResult> {
  const all = await findSuppressedRefundCandidates(client, { now: opts.now, organizationIds: opts.organizationIds });
  const { candidates, unbounded } = splitCandidates(all);
  if (!opts.apply || candidates.length === 0) {
    return { candidates, unbounded, exportPath: null, applied: false, written: [] };
  }
  const exportPath = exportRows(opts.outDir, "suppressed-mail-refunds-owed", all);
  const refund: RefundFn = opts.refund ?? (await import("../../server/services/creditPool")).refundPoolDebit;
  const written = await applySuppressedRefunds(client, candidates, refund);
  return { candidates, unbounded, exportPath, applied: true, written };
}

function summarize(cs: SuppressedRefundCandidate[]): string {
  const by = (p: RefundPurse) => cs.filter((c) => c.purse === p);
  const line = (label: string, xs: SuppressedRefundCandidate[]) =>
    `  ${label}: ${xs.length} shipment(s), ${xs.reduce((t, c) => t + c.refundable_cents, 0)} credit cents`;
  return [
    line("purchased credits returned to the balance", by("purchased")),
    line("this month's pool usage netted", by("pool_this_month")),
    line("earlier month's pool (recorded only; that allowance has closed)", by("pool_prior_period")),
  ].join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  // --org=12,34 limits the run to those organizations (default: every org).
  const orgArg = argv.find((a) => a.startsWith("--org="))?.slice("--org=".length);
  const organizationIds = orgArg ? orgArg.split(",").map((x) => Number(x.trim())) : null;
  if (organizationIds && organizationIds.some((n) => !Number.isInteger(n) || n <= 0)) {
    console.error(`--org must be a comma-separated list of organization ids, got "${orgArg}"`);
    process.exit(1);
  }
  const { client, end } = await connect();
  try {
    const r = await repaySuppressedMailRefunds(client, { ...flags, organizationIds });
    console.log(`${r.candidates.length} shipment(s) owed a suppressed-piece refund:`);
    console.log(summarize(r.candidates));
    if (r.unbounded.length > 0) {
      console.log(`${r.unbounded.length} shipment(s) skipped: their original debit is not in the ledger (ids ${r.unbounded.map((c) => c.shipment_id).join(", ")}).`);
    }
    if (r.applied) {
      const missing = r.written.filter((w) => w.cents == null);
      console.log(`Exported to ${r.exportPath}, then refunded. ${r.written.length - missing.length} refund row(s) written.`);
      if (missing.length > 0) console.log(`NOT written (see the logs): shipments ${missing.map((w) => w.shipment_id).join(", ")}.`);
    } else {
      console.log("Dry run: nothing changed. Re-run with --apply to export and refund.");
    }
  } finally {
    await end();
  }
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
