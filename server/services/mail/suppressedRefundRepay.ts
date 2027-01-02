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
 * This finds every shipment with suppressed pieces and a debit but no
 * `<debit>:suppressed:refund` row in the ledger, and refunds the suppressed
 * share through `refundPoolDebit` under that same key: the refund the flusher
 * would have written. `refundPoolDebit` picks the purse and caps the amount:
 *  - a debit paid from PURCHASED credits (house mail, pool overflow) returns
 *    the credits to the org's balance;
 *  - a monthly-pool debit from THIS month nets this month's usage;
 *  - a monthly-pool debit from an EARLIER month is recorded under
 *    `refund_prior_period`, which the pool sum does not read (DEFECT-0227):
 *    that month's allowance has closed, so the org gets nothing to spend.
 *  - a part is never more than what is left of the debit after its other
 *    refunds (a later failure refund, a cancel).
 *
 * The share is the flusher's: floor(debited_cents × suppressed / piece_count).
 * A shipment whose original debit is not in the ledger is listed and skipped:
 * nothing bounds its amount. Running it twice is safe: the refund key is
 * unique (`refundPoolDebit` inserts with ON CONFLICT DO NOTHING), and the
 * second run finds nothing.
 *
 * Two callers. The founder's script (`scripts/data/repay-suppressed-mail-refunds.ts`,
 * dry run by default, exports before it writes) and, on the founder's word
 * of 2026-12-17 ("run the refund script", with no customers yet), the boot
 * one-shot `repaySuppressedMailRefundsOnce` below, so the repayment happens on
 * the next release instead of waiting on someone with production access.
 */
import { and, eq, isNull } from "drizzle-orm";
import { platformSettings } from "@shared/schema";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";

/** The slice of a pg client this reads through: a real `pg` client or a pool. */
export interface RefundQueryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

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

export type RefundFn = (args: {
  organizationId: number;
  originalEventId: string;
  amountCents: number;
  reason: string;
  refundKey: string;
}) => Promise<unknown>;

export interface WrittenRefund {
  shipment_id: number;
  refund_key: string;
  cents: number | null;
}

const refundKeyFor = (debitEventKey: string): string => `${debitEventKey}:suppressed:refund`;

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
  client: RefundQueryable,
  opts: { now?: Date; organizationIds?: number[] | null } = {},
): Promise<SuppressedRefundCandidate[]> {
  const now = opts.now ?? clock.now();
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
        -- One still being sent gives its own share back when it ends.
        AND s.status <> 'sending'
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

/** The candidates the refund may write: a bounded debit with something left. */
export function splitCandidates(all: SuppressedRefundCandidate[]): {
  candidates: SuppressedRefundCandidate[];
  unbounded: SuppressedRefundCandidate[];
} {
  return {
    candidates: all.filter((c) => c.original_cents != null && c.refundable_cents > 0),
    unbounded: all.filter((c) => c.original_cents == null),
  };
}

/**
 * Refund each candidate under its suppressed-refund key, then read the ledger
 * back: `refundPoolDebit` logs its failures and returns nothing, so the
 * ledger is the only report of what was written.
 */
export async function applySuppressedRefunds(
  client: RefundQueryable,
  candidates: SuppressedRefundCandidate[],
  refund: RefundFn,
): Promise<WrittenRefund[]> {
  const written: WrittenRefund[] = [];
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
    const { rows } = await client.query<{ cents: number }>(
      `SELECT amount_cents::int AS cents FROM financial_ledger
        WHERE book = 'platform' AND organization_id = $1 AND external_event_id = $2`,
      [c.organization_id, refundKey],
    );
    written.push({ shipment_id: c.shipment_id, refund_key: refundKey, cents: rows[0] ? Number(rows[0].cents) : null });
  }
  return written;
}

const REPAY_MARKER_KEY = "mail.defect_0277.suppressed_refunds_repaid";

export type RepayOnceOutcome = "repaid" | "already_repaid" | "incomplete" | "failed";

/**
 * The boot one-shot: repay every owed suppressed-piece refund once, then write
 * a marker so later boots skip it. Fail-open: an error logs and leaves the
 * marker unwritten, so the next boot tries again; boot is never blocked.
 *
 * The marker is written only when every refund it attempted is in the ledger.
 * A refund that did not land (`refundPoolDebit` logged and wrote nothing)
 * leaves the marker unwritten; the next boot finds only what is still owed,
 * because a written refund key takes its shipment out of the candidate query.
 * A shipment whose original debit is missing is logged and never blocks the
 * marker: nothing bounds its amount, so no run could ever refund it.
 *
 * The release log carries the run: a summary line by purse, then one line per
 * shipment refunded (organization, shipment, cents, purse). Those lines are
 * the record the founder's script would have exported to a file.
 */
export async function repaySuppressedMailRefundsOnce(
  deps: {
    client?: RefundQueryable;
    refund?: RefundFn;
    now?: Date;
    organizationIds?: number[] | null;
    markerKey?: string;
  } = {},
): Promise<RepayOnceOutcome> {
  const markerKey = deps.markerKey ?? REPAY_MARKER_KEY;
  try {
    const { db, pool } = await import("../../db");
    const existing = await db
      .select({ id: platformSettings.id })
      .from(platformSettings)
      .where(and(eq(platformSettings.scope, "global"), isNull(platformSettings.scopeRef), eq(platformSettings.key, markerKey)))
      .limit(1);
    if (existing.length > 0) return "already_repaid";

    const client: RefundQueryable = deps.client ?? pool;
    const refund: RefundFn = deps.refund ?? (await import("../creditPool")).refundPoolDebit;
    const all = await findSuppressedRefundCandidates(client, { now: deps.now, organizationIds: deps.organizationIds });
    const { candidates, unbounded } = splitCandidates(all);

    const byPurse = (p: RefundPurse) => candidates.filter((c) => c.purse === p);
    const cents = (xs: SuppressedRefundCandidate[]) => xs.reduce((t, c) => t + c.refundable_cents, 0);
    logger.info("[suppressedRefundRepay] DEFECT-0277 repayment: shipments owed a suppressed-piece refund", {
      metadata: {
        owed: candidates.length,
        owedCents: cents(candidates),
        purchased: { shipments: byPurse("purchased").length, cents: cents(byPurse("purchased")) },
        poolThisMonth: { shipments: byPurse("pool_this_month").length, cents: cents(byPurse("pool_this_month")) },
        poolPriorPeriod: { shipments: byPurse("pool_prior_period").length, cents: cents(byPurse("pool_prior_period")) },
        unboundedShipmentIds: unbounded.map((c) => c.shipment_id),
      },
    });

    const written = await applySuppressedRefunds(client, candidates, refund);
    for (const c of candidates) {
      const w = written.find((x) => x.shipment_id === c.shipment_id);
      logger.info("[suppressedRefundRepay] shipment refund", {
        metadata: {
          organizationId: c.organization_id,
          shipmentId: c.shipment_id,
          refundKey: w?.refund_key ?? refundKeyFor(c.debit_event_key),
          refundableCents: c.refundable_cents,
          writtenCents: w?.cents ?? null,
          purse: c.purse,
        },
      });
    }

    const missing = written.filter((w) => w.cents == null);
    if (missing.length > 0) {
      logger.error("[suppressedRefundRepay] refunds not written — marker left unset; the next boot retries what is still owed", undefined, {
        metadata: { shipmentIds: missing.map((w) => w.shipment_id) },
      });
      return "incomplete";
    }

    await db.insert(platformSettings).values({
      key: markerKey,
      scope: "global",
      scopeRef: null,
      value: {
        repaidAt: clock.now().toISOString(),
        shipments: written.length,
        cents: written.reduce((t, w) => t + (w.cents == null ? 0 : Math.abs(w.cents)), 0),
        unboundedShipmentIds: unbounded.map((c) => c.shipment_id),
      },
      defaultValue: {},
      category: "billing",
      description:
        "One-shot marker: DEFECT-0277 — suppressed mail pieces whose refund was skipped before DEFECT-0271 were repaid at boot (founder word 2026-12-17).",
      lastChangedBy: "suppressed-refund-repay",
      lastChangedAt: clock.now(),
    });
    logger.info(`[suppressedRefundRepay] complete — ${written.length} refund(s) written; marker set`);
    return "repaid";
  } catch (err) {
    logger.error(
      "[suppressedRefundRepay] repayment failed — will retry next boot (marker not written)",
      err instanceof Error ? err : undefined,
    );
    return "failed";
  }
}
