/**
 * What a paid invoice charged for the time after a moment, when a newer
 * subscription had already started (founder decision 2026-12-30). Pure.
 */

export interface BilledLine {
  amount: number;
  discount_amounts?: Array<{ amount: number }> | null;
  /** Seconds. What the line pays for. */
  period?: { start: number; end: number } | null;
}

/**
 * The cents of `amountPaidCents` that paid for time from `fromSec` on.
 *
 * Each line counts by the part of its own period that is left, so extra seats
 * added mid-period and the credit lines of a plan change are weighed as they
 * were billed. The result is a share of what was actually PAID, so tax, a
 * discount or account credit is given back in proportion and it can never be
 * more than was paid. Rounded up to a whole cent, once.
 *
 * Null when the invoice does not say enough to work it out.
 */
export function paidForTimeFrom(amountPaidCents: number, lines: readonly BilledLine[], fromSec: number): number | null {
  if (!Number.isFinite(amountPaidCents) || !Number.isFinite(fromSec) || lines.length === 0) return null;
  let total = 0;
  let after = 0;
  for (const line of lines) {
    const start = line.period?.start;
    const end = line.period?.end;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isFinite(line.amount) || !(end >= start)) return null;
    const net = line.amount - (line.discount_amounts ?? []).reduce((n, d) => n + d.amount, 0);
    total += net;
    // A line with no length is not a charge for time.
    if (end > start) after += (net * Math.max(0, end - Math.max(start, fromSec))) / (end - start);
  }
  if (total <= 0) return null;
  const share = Math.min(1, Math.max(0, after / total));
  // The small step back keeps a floating-point crumb from adding a cent.
  return Math.min(amountPaidCents, Math.max(0, Math.ceil(amountPaidCents * share - 1e-6)));
}
