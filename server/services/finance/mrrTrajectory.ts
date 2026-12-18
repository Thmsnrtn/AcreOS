/**
 * AcreOS MRR history for founder surfaces — pure, no DB.
 *
 * The one MRR AcreOS has is `liveMrrDetail()` in ./runwayModel.ts: LIST PRICE
 * (tier price × billing interval) summed over active orgs. It is billed, not
 * collected, so it never renders as bare "MRR" — every founder surface that
 * shows it carries `LIST_PRICE_MRR_LABEL`. Its history is the `mrr_snapshots`
 * table, written weekly by `captureMrrSnapshot` (job `mrr_snapshot_weekly`).
 *
 * The `payments` table is NOT AcreOS revenue: it holds borrower note payments,
 * money a customer's borrowers paid the CUSTOMER, in numeric DOLLARS. Summing
 * it and calling the result MRR (or treating its dollars as cents) is
 * fabrication on a founder surface. `founderMrrIsNeverNotePayments.test.ts`
 * holds every founder-facing server file to that.
 *
 * A month with no snapshot is "not measured" (null), never 0: a zero would
 * read as a month AcreOS billed nothing.
 */

/** The label that travels with every list-price MRR figure on a founder surface. */
export const LIST_PRICE_MRR_LABEL = "MRR at list price (billed, not collected)";

/** Basis tag carried in JSON payloads next to the cents. */
export const LIST_PRICE_MRR_BASIS = "list_price" as const;

/**
 * Percent change from `priorCents` to `currentCents`. null when either side is
 * unknown or the prior is not positive: "not measured", never a 0% or a decline.
 */
export function mrrChangePct(currentCents: number | null, priorCents: number | null): number | null {
  if (currentCents == null || priorCents == null || priorCents <= 0) return null;
  return ((currentCents - priorCents) / priorCents) * 100;
}

/** "YYYY-MM" (UTC) for each of the `months` calendar months ending with `now`'s month, oldest first. */
export function trailingMonthKeys(now: Date, months: number): string[] {
  const n = Math.max(1, Math.floor(months));
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(d.toISOString().slice(0, 7));
  }
  return keys;
}

/** UTC [start, end) bounds of a "YYYY-MM" month key. */
export function monthBounds(monthKey: string): { start: Date; end: Date } {
  const [y, m] = monthKey.split("-").map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export interface MrrSnapshotRow {
  capturedAt: Date;
  mrrCents: number;
}

export interface MonthlyListPriceMrr {
  month: string;
  /** The newest snapshot captured in this month; null = no snapshot that month (not measured). */
  mrrCents: number | null;
  /** When that snapshot was captured; null when the month was not measured. */
  snapshotAt: string | null;
}

/**
 * Bucket weekly MRR snapshots into calendar months (UTC): each month takes the
 * NEWEST snapshot captured inside it. A month with no snapshot is null.
 * Snapshots outside the requested months are ignored.
 */
export function monthlyMrrFromSnapshots(
  snapshots: ReadonlyArray<MrrSnapshotRow>,
  monthKeys: ReadonlyArray<string>,
): MonthlyListPriceMrr[] {
  const newest = new Map<string, MrrSnapshotRow>();
  for (const s of snapshots) {
    const key = s.capturedAt.toISOString().slice(0, 7);
    const held = newest.get(key);
    if (!held || s.capturedAt.getTime() > held.capturedAt.getTime()) newest.set(key, s);
  }
  return monthKeys.map((month) => {
    const s = newest.get(month);
    return s
      ? { month, mrrCents: Number(s.mrrCents), snapshotAt: s.capturedAt.toISOString() }
      : { month, mrrCents: null, snapshotAt: null };
  });
}
