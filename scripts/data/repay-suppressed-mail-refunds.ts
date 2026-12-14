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
 *   DATABASE_URL=... npx tsx scripts/data/repay-suppressed-mail-refunds.ts          # dry run
 *   DATABASE_URL=... npx tsx scripts/data/repay-suppressed-mail-refunds.ts --apply  # export + refund
 *   ... --org=12,34   # only these organizations
 */
import { connect, exportRows, isMain, parseFlags, type Queryable } from "./_client";

export type RefundPurse = "purchased" | "pool_this_month" | "pool_prior_period";

export interface SuppressedRefundCandidate {
  shipment_id: number;
  organization_id: number;
  debit_event_key: string;
  debited_cents: number;
  piece_count: number;
  suppressed_pieces: number;
  /** floor(debited_cents × suppressed_pieces / piece_count), as the flusher computes it. */
  share_cents: number;
  /** null when the original debit is not in the ledger: skipped. */
  original_cents: number | null;
  original_posted_by: string | null;
  original_posted_at: string | Date | null;
  /** What earlier refunds of this debit (a failure, a cancel) already returned. */
  prior_refunded_cents: number;
  /** min(share, original − prior): what the refund will write. 0 when nothing is left. */
  refundable_cents: number;
  purse: RefundPurse | null;
}

export interface RepayResult {
  candidates: SuppressedRefundCandidate[];
  /** Candidates with no original debit in the ledger: never refunded. */
  unbounded: SuppressedRefundCandidate[];
  exportPath: string | null;
  applied: boolean;
  /** Per shipment, what the ledger holds under the refund key after the run (apply only). */
  written: Array<{ shipment_id: number; refund_key: string; cents: number | null }>;
}

export type RefundFn = (args: {
  organizationId: number;
  originalEventId: string;
  amountCents: number;
  reason: string;
  refundKey: string;
}) => Promise<void>;

export const refundKeyFor = (debitEventKey: string): string => `${debitEventKey}:suppressed:refund`;

function purseOf(postedBy: string | null, postedAt: string | Date | null, now: Date): RefundPurse {
  if (postedBy?.endsWith(":purchased-overflow")) return "purchased";
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return postedAt != null && new Date(postedAt) >= monthStart ? "pool_this_month" : "pool_prior_period";
}

/**
 * Every shipment owed a suppressed-piece refund, with what the refund would
 * write. Read-only. Each join is pinned to the shipment's own organization:
 * a piece, a debit or a refund row in another org is not this shipment's.
 */
export async function findSuppressedRefundCandidates(
  client: Queryable,
  opts: { now?: Date; organizationIds?: number[] | null } = {},
): Promise<SuppressedRefundCandidate[]> {
  const now = opts.now ?? new Date();
  const orgs = opts.organizationIds && opts.organizationIds.length > 0 ? opts.organizationIds : null;
  const { rows } = await client.query<{
    shipment_id: number;
    organization_id: number;
    debit_event_key: string;
    debited_cents: number;
    piece_count: number;
    suppressed_pieces: number;
    original_cents: number | null;
    original_posted_by: string | null;
    original_posted_at: string | Date | null;
    prior_refunded_cents: number;
  }>(
    `SELECT s.id AS shipment_id,
            s.organization_id,
            s.debit_event_key,
            s.debited_cents,
            s.piece_count,
            sup.n AS suppressed_pieces,
            abs(orig.amount_cents)::int AS original_cents,
            orig.posted_by AS original_posted_by,
            orig.posted_at AS original_posted_at,
            coalesce((
              SELECT sum(abs(r.amount_cents))::int FROM financial_ledger r
               WHERE r.book = 'platform'
                 AND r.organization_id = s.organization_id
                 AND r.posted_by = 'system:credit-pool:refund'
                 AND starts_with(r.external_event_id, s.debit_event_key || ':')
            ), 0) AS prior_refunded_cents
       FROM mail_shipments s
       JOIN LATERAL (
              SELECT count(*)::int AS n FROM mail_shipment_pieces p
               WHERE p.shipment_id = s.id
                 AND p.organization_id = s.organization_id
                 AND p.status = 'suppressed'
            ) sup ON sup.n > 0
       LEFT JOIN LATERAL (
              SELECT l.amount_cents, l.posted_by, l.posted_at FROM financial_ledger l
               WHERE l.book = 'platform'
                 AND l.organization_id = s.organization_id
                 AND l.external_event_id = s.debit_event_key
               LIMIT 1
            ) orig ON true
      WHERE s.debit_event_key IS NOT NULL
        AND s.debited_cents > 0
        AND s.piece_count > 0
        AND ($1::int[] IS NULL OR s.organization_id = ANY($1::int[]))
        AND NOT EXISTS (
              SELECT 1 FROM financial_ledger done
               WHERE done.book = 'platform'
                 AND done.organization_id = s.organization_id
                 AND done.external_event_id = s.debit_event_key || ':suppressed:refund'
            )
      ORDER BY s.id`,
    [orgs],
  );
  return rows.map((r) => {
    const debited = Number(r.debited_cents);
    const pieces = Number(r.piece_count);
    const suppressed = Math.min(Number(r.suppressed_pieces), pieces);
    const share = Math.floor((debited * suppressed) / pieces);
    const original = r.original_cents == null ? null : Number(r.original_cents);
    const prior = Number(r.prior_refunded_cents);
    const refundable = original == null ? 0 : Math.max(0, Math.min(share, original - prior));
    return {
      shipment_id: Number(r.shipment_id),
      organization_id: Number(r.organization_id),
      debit_event_key: r.debit_event_key,
      debited_cents: debited,
      piece_count: pieces,
      suppressed_pieces: suppressed,
      share_cents: share,
      original_cents: original,
      original_posted_by: r.original_posted_by,
      original_posted_at: r.original_posted_at,
      prior_refunded_cents: prior,
      refundable_cents: refundable,
      purse: original == null ? null : purseOf(r.original_posted_by, r.original_posted_at, now),
    };
  });
}

export async function repaySuppressedMailRefunds(
  client: Queryable,
  opts: { apply: boolean; outDir: string; refund?: RefundFn; now?: Date; organizationIds?: number[] | null },
): Promise<RepayResult> {
  const all = await findSuppressedRefundCandidates(client, { now: opts.now, organizationIds: opts.organizationIds });
  const unbounded = all.filter((c) => c.original_cents == null);
  const candidates = all.filter((c) => c.original_cents != null && c.refundable_cents > 0);
  if (!opts.apply || candidates.length === 0) {
    return { candidates, unbounded, exportPath: null, applied: false, written: [] };
  }
  const exportPath = exportRows(opts.outDir, "suppressed-mail-refunds-owed", all);
  const refund: RefundFn = opts.refund ?? (await import("../../server/services/creditPool")).refundPoolDebit;
  const written: RepayResult["written"] = [];
  for (const c of candidates) {
    const refundKey = refundKeyFor(c.debit_event_key);
    await refund({
      organizationId: c.organization_id,
      originalEventId: c.debit_event_key,
      // The share; refundPoolDebit caps it at what is left of the debit.
      amountCents: c.share_cents,
      refundKey,
      reason: `${c.suppressed_pieces} piece(s) not sent — the recipient opted out or was removed during the hold (repaid, DEFECT-0277)`,
    });
    // refundPoolDebit logs its failures and returns nothing: read the ledger
    // to report what was actually written.
    const { rows } = await client.query<{ cents: number }>(
      `SELECT amount_cents::int AS cents FROM financial_ledger
        WHERE book = 'platform' AND organization_id = $1 AND external_event_id = $2`,
      [c.organization_id, refundKey],
    );
    written.push({ shipment_id: c.shipment_id, refund_key: refundKey, cents: rows[0] ? Number(rows[0].cents) : null });
  }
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
