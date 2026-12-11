/**
 * Fee per close — the ONE fee-counting rule for wholesale closes.
 *
 * Founder ruling 2026-12-08 (wholesale (e)): fee-per-close is the average
 * assignment fee per closed deal, and the fee that counts for a close is
 * the DISPOSITION-NAMED fee — the one signed assignment the operator named
 * as the one the deal closed on when recording the disposition outcome
 * (`recordWholesaleOutcome`, services/wholesale/disposition.ts). Where no
 * disposition is recorded for the close, the fallback is the LATEST signed
 * assignment on the deal (highest id — the finance hero's established
 * convention). A close with neither contributes NO fee: it is excluded
 * from the average, never counted as zero (founder call B-6: zero and
 * none are different facts).
 *
 * The disposition outcome does not store the assignment's id; it stores
 * the fee READ from that named assignment (`actuals` id "assignment_fee")
 * against the property the decision was about. So the named fee is read
 * back from the property's outcomes: kind "sold", an assignment exit, and
 * — when the deal carries a closing date — observed on that date (the
 * outcome's observedAt IS the recorded closedOn). An outcome whose exit
 * was a double-close records its spread under the same actual id; it is
 * NOT an assignment fee and never counts here — the exit is told apart by
 * the summary the outcome writer itself generates ("Exit: assigned on …"
 * vs "Exit: double-closed, …"). If that wording ever changes, the named
 * branch simply stops matching and the latest-signed fallback governs —
 * a degradation, never an invented figure.
 *
 * Pure functions over plain rows: the caller does the (org-scoped) reads.
 */

export interface ClosedDealForFee {
  id: number;
  propertyId: number | null;
  closingDate: string | Date | null;
}

export interface SignedAssignmentForFee {
  id: number;
  dealId: number;
  assignmentFeeCents: number;
}

export interface OutcomeForFee {
  id: number;
  subjectId: number;
  kind: string;
  summary: string;
  actuals: unknown;
  observedAt: string | Date;
}

/** The assignment-exit summary prefix, as written by recordWholesaleOutcome. */
const ASSIGNMENT_EXIT_PREFIX = "Exit: assigned on ";

function isoDay(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  const t = d.getTime();
  return Number.isFinite(t) ? d.toISOString().slice(0, 10) : null;
}

/** The recorded assignment_fee actual on an outcome row, or null. */
function recordedFeeCents(actuals: unknown): number | null {
  if (!Array.isArray(actuals)) return null;
  for (const a of actuals) {
    if (a !== null && typeof a === "object" && (a as { id?: unknown }).id === "assignment_fee") {
      const value = (a as { value?: unknown }).value;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    }
  }
  return null;
}

/**
 * The disposition-named fee for one close, read from the property's
 * outcomes — or null when no disposition naming an assignment is recorded
 * for this close (the caller then falls back to the latest signed).
 * Module-internal by design (the reachability gate's rule): the exported
 * surface is computeFeePerClose alone.
 */
function dispositionNamedFeeCents(
  outcomes: OutcomeForFee[],
  propertyId: number | null,
  closingDate: string | Date | null,
): number | null {
  if (propertyId === null) return null;
  const closeDay = isoDay(closingDate);
  let best: { fee: number; t: number; id: number } | null = null;
  for (const o of outcomes) {
    if (o.subjectId !== propertyId || o.kind !== "sold") continue;
    if (!o.summary.startsWith(ASSIGNMENT_EXIT_PREFIX)) continue;
    // With a closing date on the deal, only an outcome observed that day
    // is THIS close's disposition; another day's outcome names another
    // close's assignment and must not be borrowed.
    if (closeDay !== null && isoDay(o.observedAt) !== closeDay) continue;
    const fee = recordedFeeCents(o.actuals);
    if (fee === null) continue;
    const t = new Date(o.observedAt).getTime();
    if (!best || t > best.t || (t === best.t && o.id > best.id)) {
      best = { fee, t, id: o.id };
    }
  }
  return best ? best.fee : null;
}

/** The latest signed assignment's fee on a deal (highest id), or null. */
function latestSignedFeeCents(
  signedAssignments: SignedAssignmentForFee[],
  dealId: number,
): number | null {
  let best: SignedAssignmentForFee | null = null;
  for (const a of signedAssignments) {
    if (a.dealId !== dealId) continue;
    if (!best || a.id > best.id) best = a;
  }
  return best ? Number(best.assignmentFeeCents) : null;
}

export interface FeePerCloseResult {
  /** Mean fee over the closes that have a countable fee; null when none do. */
  feePerCloseCents: number | null;
  /** How many closes contributed a fee to the average. */
  feePerCloseCount: number;
  /** Sum of the counted fees (integer cents). */
  totalCountedFeesCents: number;
}

/**
 * Average assignment fee per closed deal. Each closed deal contributes at
 * most ONE fee — the disposition-named fee where a disposition records
 * one, else its latest signed assignment's fee. Deals with neither are
 * excluded from both the sum and the count.
 */
export function computeFeePerClose(
  closedDeals: ClosedDealForFee[],
  signedAssignments: SignedAssignmentForFee[],
  outcomes: OutcomeForFee[],
): FeePerCloseResult {
  let total = 0;
  let count = 0;
  for (const deal of closedDeals) {
    const fee =
      dispositionNamedFeeCents(outcomes, deal.propertyId, deal.closingDate) ??
      latestSignedFeeCents(signedAssignments, deal.id);
    if (fee === null) continue;
    total += fee;
    count += 1;
  }
  return {
    feePerCloseCents: count > 0 ? Math.round(total / count) : null,
    feePerCloseCount: count,
    totalCountedFeesCents: total,
  };
}
