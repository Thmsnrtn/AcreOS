/**
 * Late-fee PROPOSAL — compute what a state's rule would allow, and stop there.
 *
 * The 50-state `late_fee_rules` table (statutory caps, grace days, citations)
 * has been seeded since BH-1 and nothing ever proposed a fee from it. The only
 * consumer was `POST /api/rent-charges/:id/apply-late-fee`, which an operator
 * had to know to call, per charge, from a page that never surfaced the amount.
 *
 * A proposal is not a charge. This module computes a number and an
 * explanation; posting it onto a tenant's ledger is a separate, explicit
 * operator confirmation (`confirmFeeCents` must echo the proposed figure, so
 * an operator can never confirm an amount they were never shown).
 *
 * Cap discipline
 * ──────────────
 *   - The percentage cap is floored, not rounded: a cap of 10% of $1,400.05
 *     yields 14000, never 14001. One cent over a statutory cap is still over.
 *   - `capped: true` records that the computed fee was reduced to the cap.
 *     The uncapped figure is kept so the ledger can explain the reduction.
 *   - Where the property's unit count is unknowable (the statutory percentage
 *     in states like TX keys off it) BOTH branches are computed and the LOWER
 *     fee wins. Never overcharging under either reality is the only safe
 *     resolution of an unknown.
 *
 * Pure module: no DB, no clock. `daysLate` is computed by the caller from the
 * charge's due date.
 */

/** `late_fee_rules` row with its `numeric` columns already parsed to numbers. */
export interface LateFeeRuleData {
  state: string;
  /** Fraction, e.g. 0.1 for 10%. Properties with < 4 units. */
  capPctSmallProperty: number | null;
  /** Fraction. Properties with 4+ units. */
  capPctLargeProperty: number | null;
  capFlatCents: number | null;
  graceDays: number;
  initialFeeCents: number | null;
  perDayCents: number | null;
  citation: string | null;
}

export type LateFeeProposalStatus =
  | "proposed"
  | "no_rule_for_state"
  | "within_grace"
  | "not_late"
  | "no_fee_in_rule"
  /** The rule's total for this charge is already on it — nothing more to propose. */
  | "already_charged"
  /** A housing authority pays part of the rent, and the tenant's own part is paid. */
  | "tenant_share_paid"
  /** A housing authority pays part of the rent, and which part was never recorded. */
  | "tenant_share_unknown";

/** The tenant's own part of a charge a housing authority pays part of. */
export interface TenantPart {
  /** False when the charge never recorded whose share is whose. */
  known: boolean;
  shareCents: number;
  unpaidCents: number;
}

/** Why a charge a housing authority pays part of takes no late fee, or null when it can take one. */
export function noFeeOnTenantPart(part: TenantPart): string | null {
  if (!part.known) {
    return (
      "No late fee is worked out: a housing authority pays part of this rent, and this charge doesn't record which " +
      "part is the tenant's. So it isn't known whether the tenant is late, or on how much."
    );
  }
  if (part.unpaidCents <= 0) return "No late fee: the tenant's own share of this charge is paid. A late fee can't be charged for the housing authority's part.";
  return null;
}

export type LateFeeUnitBranch = "large_4_plus" | "small_under_4" | "conservative_unknown";

export interface LateFeeProposal {
  status: LateFeeProposalStatus;
  /** What the operator would be confirming. 0 for every non-"proposed" status. */
  proposedFeeCents: number;
  /** Fee before the statutory cap was applied. Equals proposed when uncapped. */
  uncappedFeeCents: number;
  /** The binding cap in cents, null when the rule sets none. */
  capCents: number | null;
  capped: boolean;
  graceDays: number | null;
  daysLate: number;
  state: string;
  citation: string | null;
  unitBranch: LateFeeUnitBranch;
  explanation: string;
  /** Always true. A proposal never posts itself. */
  readonly requiresOperatorConfirmation: true;
}

/** Parse a raw `late_fee_rules` row (drizzle `numeric` ⇒ string) into numbers. */
export function parseLateFeeRuleRow(row: {
  state: string;
  capPctSmallProperty: string | number | null;
  capPctLargeProperty: string | number | null;
  capFlatCents: number | null;
  graceDays: number;
  initialFeeCents: number | null;
  perDayCents: number | null;
  citation: string | null;
}): LateFeeRuleData {
  const num = (v: string | number | null): number | null => {
    if (v === null || v === undefined) return null;
    const n = typeof v === "number" ? v : parseFloat(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    state: row.state,
    capPctSmallProperty: num(row.capPctSmallProperty),
    capPctLargeProperty: num(row.capPctLargeProperty),
    capFlatCents: row.capFlatCents ?? null,
    graceDays: row.graceDays ?? 0,
    initialFeeCents: row.initialFeeCents ?? null,
    perDayCents: row.perDayCents ?? null,
    citation: row.citation ?? null,
  };
}

function fmtUsd(cents: number): string {
  return `$${Math.floor(cents / 100).toLocaleString("en-US")}.${String(Math.abs(cents) % 100).padStart(2, "0")}`;
}

/** The binding cap for one unit-count branch, in integer cents. Floored. */
function capForBranch(
  rule: LateFeeRuleData,
  monthlyRentCents: number,
  branch: "large_4_plus" | "small_under_4",
): number | null {
  const pct = branch === "large_4_plus" ? rule.capPctLargeProperty : rule.capPctSmallProperty;
  const byPct = pct !== null ? Math.floor(monthlyRentCents * pct) : null;
  const flat = rule.capFlatCents ?? null;
  if (byPct === null) return flat;
  if (flat === null) return byPct;
  return Math.min(byPct, flat);
}

function proposeForBranch(args: {
  rule: LateFeeRuleData;
  monthlyRentCents: number;
  daysLate: number;
  branch: "large_4_plus" | "small_under_4";
}): { feeCents: number; uncappedCents: number; capCents: number | null; capped: boolean } {
  const { rule, monthlyRentCents, daysLate, branch } = args;
  const capCents = capForBranch(rule, monthlyRentCents, branch);

  const daysAfterGrace = Math.max(0, daysLate - rule.graceDays);
  const initial = rule.initialFeeCents ?? 0;
  const perDay = (rule.perDayCents ?? 0) * daysAfterGrace;
  let uncapped = initial + perDay;

  // A rule that encodes only a cap (the common "10% of monthly rent" form)
  // proposes the cap itself — that IS the fee the statute contemplates.
  if (uncapped === 0 && capCents !== null) uncapped = capCents;

  const feeCents = capCents !== null ? Math.min(uncapped, capCents) : uncapped;
  return { feeCents, uncappedCents: uncapped, capCents, capped: capCents !== null && uncapped > capCents };
}

/**
 * Propose a late fee for one overdue charge.
 *
 * @param knownUnitCountFloor A FLOOR on the property's unit count derived from
 *        real data (distinct units this org has leased at the property). ≥ 4
 *        selects the large-property branch with certainty; < 4 means the true
 *        count is unknowable from our data, so both branches are computed and
 *        the lower fee wins.
 */
export function proposeLateFee(args: {
  rule: LateFeeRuleData | null;
  monthlyRentCents: number;
  daysLate: number;
  knownUnitCountFloor: number;
  state: string;
}): LateFeeProposal {
  const base = {
    proposedFeeCents: 0,
    uncappedFeeCents: 0,
    capCents: null as number | null,
    capped: false,
    daysLate: args.daysLate,
    state: args.state.toUpperCase(),
    citation: args.rule?.citation ?? null,
    unitBranch: "conservative_unknown" as LateFeeUnitBranch,
    requiresOperatorConfirmation: true as const,
  };

  if (!args.rule) {
    return {
      ...base,
      status: "no_rule_for_state",
      graceDays: null,
      explanation:
        `No late-fee rule is on record for ${base.state}, so RangeMeridian proposes no fee. ` +
        "Confirm the statutory cap and grace period for this jurisdiction before charging anything.",
    };
  }

  const rule = args.rule;
  if (args.daysLate <= 0) {
    return {
      ...base,
      status: "not_late",
      graceDays: rule.graceDays,
      explanation: `Not past due — no late fee. (${base.state} allows ${rule.graceDays}-day grace.)`,
    };
  }
  if (args.daysLate <= rule.graceDays) {
    return {
      ...base,
      status: "within_grace",
      graceDays: rule.graceDays,
      explanation:
        `${args.daysLate} day(s) late, inside the ${rule.graceDays}-day statutory grace period` +
        `${rule.citation ? ` (${rule.citation})` : ""}. No fee may be charged yet.`,
    };
  }

  const certainLarge = args.knownUnitCountFloor >= 4;
  const large = proposeForBranch({ ...args, rule, branch: "large_4_plus" });
  const small = proposeForBranch({ ...args, rule, branch: "small_under_4" });

  let picked: ReturnType<typeof proposeForBranch>;
  let unitBranch: LateFeeUnitBranch;
  let conservativeNote = "";
  if (certainLarge) {
    picked = large;
    unitBranch = "large_4_plus";
  } else if (large.feeCents === small.feeCents) {
    picked = small;
    unitBranch = "small_under_4";
  } else {
    picked = large.feeCents < small.feeCents ? large : small;
    unitBranch = "conservative_unknown";
    conservativeNote =
      " Property unit count is not on record, and the statutory cap keys off it — the LOWER cap branch was used " +
      "so the proposal cannot overcharge under either reality.";
  }

  if (picked.feeCents <= 0) {
    return {
      ...base,
      status: "no_fee_in_rule",
      graceDays: rule.graceDays,
      capCents: picked.capCents,
      unitBranch,
      explanation:
        `${base.state} rule on record sets no chargeable late fee (no flat fee, no per-day amount, no cap) ` +
        `${rule.citation ? `(${rule.citation}) ` : ""}— RangeMeridian proposes no fee.${conservativeNote}`,
    };
  }

  const capBits =
    picked.capCents !== null
      ? picked.capped
        ? ` Computed ${fmtUsd(picked.uncappedCents)} exceeded the statutory cap of ${fmtUsd(picked.capCents)} — CAPPED to the cap.`
        : ` Statutory cap is ${fmtUsd(picked.capCents)}; the proposal is under it.`
      : " No statutory cap is encoded for this state.";

  return {
    ...base,
    status: "proposed",
    proposedFeeCents: picked.feeCents,
    uncappedFeeCents: picked.uncappedCents,
    capCents: picked.capCents,
    capped: picked.capped,
    graceDays: rule.graceDays,
    unitBranch,
    explanation:
      `${args.daysLate} days late (${rule.graceDays}-day grace) → proposed fee ${fmtUsd(picked.feeCents)}.` +
      `${capBits}${conservativeNote}` +
      `${rule.citation ? ` Rule: ${rule.citation}.` : ""} Requires operator confirmation before it is charged.`,
  };
}

/**
 * A proposal on a charge a housing authority pays part of. The tenant is late
 * only if their own share is unpaid, and a percentage (the cap is one) is of
 * that share, never of the authority's part. Flat amounts stay as the rule has
 * them, under that cap. With no `part`, the whole rent is the tenant's.
 */
export function proposeOnTenantPart<T extends LateFeeProposal>(
  propose: (rentCents: number) => T,
  monthlyRentCents: number,
  part: TenantPart | undefined,
): T {
  const onWholeRent = propose(monthlyRentCents);
  // Not late, in grace, no rule: true whoever owes it.
  if (!part || onWholeRent.status !== "proposed") return onWholeRent;
  const why = noFeeOnTenantPart(part);
  if (why) {
    return { ...onWholeRent, status: part.known ? "tenant_share_paid" : "tenant_share_unknown", proposedFeeCents: 0, uncappedFeeCents: 0, capCents: null, capped: false, explanation: why };
  }
  const rentCents = Math.min(part.shareCents, monthlyRentCents);
  const onShare = propose(rentCents);
  return {
    ...onShare,
    explanation: `${onShare.explanation} A housing authority pays part of this rent, so any percentage is of the tenant's own ${fmtUsd(rentCents)} share.`,
  };
}

/**
 * Net a proposal of the late fees ALREADY on the same charge.
 *
 * `proposeLateFee` computes the TOTAL fee the rule allows for one charge as of
 * `daysLate` — the initial fee plus the per-day accrual, capped. It knows
 * nothing about what is already on the charge, and the confirm-and-apply path
 * ADDED the figure to `late_fee_cents`. So a second confirmation on the same
 * charge (the dialog opened again next week) charged the whole total again and
 * stacked the tenant past the statutory cap — the exact over-cap fee this
 * module exists to prevent. The chargeable figure is what the rule allows in
 * total minus what is already charged, never below zero. A fee the operator
 * waived counts as charged, or the queue would ask for it again the next day.
 */
export function netOfLateFeesAlreadyCharged<T extends LateFeeProposal>(
  proposal: T,
  onChargeCents: number,
  waivedCents = 0,
): T {
  const alreadyChargedCents = onChargeCents + waivedCents;
  if (proposal.status !== "proposed" || !(alreadyChargedCents > 0)) return proposal;
  const ruleTotal = proposal.proposedFeeCents;
  const remaining = Math.max(0, ruleTotal - alreadyChargedCents);
  const onCharge = waivedCents === 0
    ? `${fmtUsd(onChargeCents)} in late fees is already on this charge`
    : `${fmtUsd(waivedCents)} in late fees was waived on this charge` +
      (onChargeCents > 0 ? ` and ${fmtUsd(onChargeCents)} is already on it` : "");
  if (remaining > 0) {
    return {
      ...proposal,
      proposedFeeCents: remaining,
      explanation:
        `${proposal.explanation} ${onCharge}, so ${fmtUsd(remaining)} remains of the ` +
        `${fmtUsd(ruleTotal)} the rule allows in total.`,
    };
  }
  return {
    ...proposal,
    status: "already_charged",
    proposedFeeCents: 0,
    explanation:
      `${proposal.explanation} ${onCharge} — at or above the ${fmtUsd(ruleTotal)} the rule ` +
      "allows in total — so no further fee is proposed.",
  };
}
