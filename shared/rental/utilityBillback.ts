// ============================================================================
// SHARED/RENTAL/UTILITYBILLBACK.TS — utility pass-through billback, honestly.
// ----------------------------------------------------------------------------
// Pure and browser-safe: no DB, no `process`, and no imports beyond the shared
// money renderer (itself pure and browser-safe). A mobile-home park
// buys a master utility (water, sewer, trash, electric, gas) and passes the cost
// back to the pads. There are exactly two lawful ways to do that, and this is
// the ONE place either is computed, so the rules that keep a passed-through
// utility charge honest live once here:
//
//   SUBMETER — each pad has its own meter. The pad's usage is (currentRead −
//     priorRead), billed at the operator's rate. A missing read cannot be
//     invented and a meter that reads LOWER than before (a rollback, a swapped
//     meter) is not consumption — either case REFUSES that pad (its bill is not
//     computable) and the statement discloses it (coverageComplete = false),
//     rather than bill a fabricated usage.
//
//   FIXED SHARE — the operator records each pad's fixed share of the bill (basis
//     points; every pad's share, vacant ones included, must total exactly 100%).
//     Occupied pads are billed their share; a vacant pad's share is ABSORBED BY
//     THE OPERATOR and stated as such, never moved onto a neighbour.
//
//   RUBS (Ratio Utility Billing System) — no submeters; the master bill is
//     ALLOCATED across pads by a recorded basis (equal shares / occupants /
//     square feet). Two invariants make a RUBS allocation defensible: it needs a
//     master bill AND a basis (neither is inferred — REFUSE without them), and
//     the allocations CONSERVE — they sum EXACTLY to the master bill, with a
//     deterministic rounding remainder absorbed by the last allocated pad so not
//     a cent is invented or lost. A pad missing its basis input (no occupant
//     count, no measured sqft) is DISCLOSED (coverageComplete = false), never
//     assigned a guessed share.
//
// VACANT PADS: a pad marked unoccupied is never billed under any method and is
// never refused for a missing read or basis — the operator absorbs it, and the
// statement says so by name.
//
// MONEY POSTURE (founder ruling "be the rail, not the provider"): this computes
// a PROPOSED per-pad charge. It moves no money and posts no charge — the caller
// freezes the statement and the operator bills on their own rails, elsewhere.
// ============================================================================

// The money renderer, from its canonical home. This file used to carry a
// byte-identical private copy; a pad's utility bill and the finance surfaces
// must not be able to disagree about how a dollar reads.
import { formatCents } from "../finance/cents";

export type UtilityKind = "water" | "sewer" | "trash" | "electric" | "gas";
export type BillbackMethod = "submeter" | "rubs" | "fixed_share";
export type RubsBasis = "equal" | "occupants" | "sqft";

/** A pad's meter pair for a submeter billback. */
export interface SubmeterPadInput {
  unitId: string;
  /** Operator-facing pad name for the statement; falls back to the id. */
  label?: string;
  /** False = vacant: not billed, not refused, absorbed by the operator. Default true. */
  occupied?: boolean;
  /** Reading at the start of the period; null when not recorded. */
  priorReading: number | null;
  /** Reading at the end of the period; null when not recorded. */
  currentReading: number | null;
  /**
   * Why this pad's reads cannot be paired for the period (from
   * `pairPeriodReads`). When set, the pad is refused with exactly this reason
   * instead of the generic missing-read one. Ignored for a vacant pad.
   */
  readsRefusedReason?: string | null;
}

/** One recorded meter face, as stored: the reading and its ISO date. */
export interface MeterReadRow {
  reading: number;
  /** ISO date (YYYY-MM-DD). */
  readOn: string;
}

/** The two reads a submeter billback bills between, or why there are none. */
export interface PeriodReadPair {
  priorReading: number | null;
  currentReading: number | null;
  priorReadOn: string | null;
  currentReadOn: string | null;
  /** Non-null when the pad cannot be billed for this period. */
  readsRefusedReason: string | null;
}

/**
 * THE READ-PERIOD RULE (founder ruling 2026-12-20, #1043 7888612269 item 1).
 * A submeter billback for [periodStart, periodEnd] bills between two reads that
 * are BOTH dated inside that window, inclusive: the opening read is the OLDEST
 * read in the window and the closing read is the NEWEST. A read from before the
 * period can never stand in for the opening read, so a pad with no read in the
 * period is not billed for usage that happened in some earlier month.
 *
 * Every read in the window must be at least the one before it. A meter that
 * reads lower partway through the period was rolled back or swapped, and the
 * difference between the ends would not be this period's consumption.
 *
 * The window is applied HERE, not trusted from the caller's query, so the rule
 * holds whatever rows are passed in.
 */
export function pairPeriodReads(
  reads: readonly MeterReadRow[],
  periodStart: string,
  periodEnd: string,
): PeriodReadPair {
  const inPeriod = reads
    .filter((r) => r.readOn >= periodStart && r.readOn <= periodEnd && Number.isFinite(r.reading))
    .slice()
    .sort((a, b) => (a.readOn < b.readOn ? -1 : a.readOn > b.readOn ? 1 : 0));
  const none: PeriodReadPair = {
    priorReading: null,
    currentReading: null,
    priorReadOn: null,
    currentReadOn: null,
    readsRefusedReason: null,
  };
  if (inPeriod.length < 2) {
    return {
      ...none,
      readsRefusedReason:
        `Needs two meter reads dated inside the billing period (${periodStart} to ${periodEnd}); ` +
        `found ${inPeriod.length}. A read from outside the period is not used. Record the opening ` +
        `and closing reads for this period.`,
    };
  }
  for (let i = 1; i < inPeriod.length; i++) {
    if (inPeriod[i].reading < inPeriod[i - 1].reading) {
      return {
        ...none,
        readsRefusedReason:
          `The read on ${inPeriod[i].readOn} is lower than the read on ${inPeriod[i - 1].readOn} ` +
          `before it (a meter rollback or swap), so this period's usage cannot be measured. ` +
          `Refusing to bill it — record a corrected read.`,
      };
    }
  }
  const first = inPeriod[0];
  const last = inPeriod[inPeriod.length - 1];
  return {
    priorReading: first.reading,
    currentReading: last.reading,
    priorReadOn: first.readOn,
    currentReadOn: last.readOn,
    readsRefusedReason: null,
  };
}

export interface SubmeterBillbackArgs {
  method: "submeter";
  /**
   * Cents charged per unit of consumption (the operator's rate). Utilities
   * price below a cent, so part of a cent is allowed: 12.5 is $0.125 a unit.
   */
  ratePerUnitCents: number | null;
  pads: SubmeterPadInput[];
}

/** A pad's basis weight for a RUBS allocation. */
export interface RubsPadInput {
  unitId: string;
  /** Operator-facing pad name for the statement; falls back to the id. */
  label?: string;
  /** False = vacant: not billed, not refused, absorbed by the operator. Default true. */
  occupied?: boolean;
  /**
   * The basis weight: occupant count ('occupants') or square feet ('sqft'). For
   * 'equal' it is ignored. Null means the input is not recorded for this pad —
   * the pad is disclosed as uncovered, never assigned a guessed share.
   */
  basisValue: number | null;
}

export interface RubsBillbackArgs {
  method: "rubs";
  /** The master utility bill to allocate, in cents; null refuses the whole allocation. */
  masterBillCents: number | null;
  /** How the master bill is split; null refuses the whole allocation. */
  basis: RubsBasis | null;
  pads: RubsPadInput[];
}

/** A pad's recorded fixed share of the bill, in basis points (10000 = 100%). */
export interface FixedSharePadInput {
  unitId: string;
  label?: string;
  occupied?: boolean;
  /** Null = no share recorded for this pad; the whole computation refuses by name. */
  shareBps: number | null;
}

export interface FixedShareBillbackArgs {
  method: "fixed_share";
  /** The master utility bill, in cents; null refuses. */
  masterBillCents: number | null;
  pads: FixedSharePadInput[];
}

export type UtilityBillbackArgs = SubmeterBillbackArgs | RubsBillbackArgs | FixedShareBillbackArgs;

/** The proposed charge line for one pad. */
export interface PadBillbackLine {
  unitId: string;
  /** Operator-facing pad name, when supplied. */
  label?: string;
  /** True for a vacant pad: not billed, absorbed by the operator (no refusal). */
  vacant?: boolean;
  /** For fixed share: the pad's recorded share, in basis points. */
  shareBps?: number | null;
  /** The pad's proposed charge, in cents; null when the pad was refused. */
  allocatedCents: number | null;
  /**
   * The measurable behind the line: submeter consumption (currentRead −
   * priorRead), or the RUBS basis weight used. Null when refused/not applicable.
   */
  basisAmount: number | null;
  /** Non-null when this pad could not be billed — surface it, invent nothing. */
  refusedReason: string | null;
}

export interface UtilityBillbackResult {
  method: BillbackMethod;
  basis: RubsBasis | null;
  perPad: PadBillbackLine[];
  /** Sum of the per-pad allocations actually proposed, in cents. */
  allocatedCents: number;
  /** The submeter rate, as given (null for the other methods). */
  ratePerUnitCents: number | null;
  /** The master bill, echoed for the frozen record (null for submeter). */
  masterBillCents: number | null;
  /** True only when every pad was billable (no pad refused). */
  coverageComplete: boolean;
  /**
   * The part of the master bill the operator carries instead of any pad: the
   * fixed shares of vacant pads. 0 when nothing was absorbed; null for submeter
   * (no master bill to reconcile against). Always: allocated + absorbed = master.
   */
  operatorAbsorbedCents: number | null;
  /** The pad that took the rounding remainder (null when there was none to place). */
  remainderUnitId: string | null;
  /** The rounding remainder placed on that pad, in cents (0 when the split was exact). */
  remainderCents: number;
  /** Non-null when the WHOLE computation refused (bad rate / no master bill / no basis / no pads). */
  refusedReason: string | null;
}

function refuseWhole(
  method: BillbackMethod,
  basis: RubsBasis | null,
  masterBillCents: number | null,
  reason: string,
): UtilityBillbackResult {
  return {
    method,
    basis,
    perPad: [],
    allocatedCents: 0,
    ratePerUnitCents: null,
    masterBillCents,
    coverageComplete: false,
    operatorAbsorbedCents: null,
    remainderUnitId: null,
    remainderCents: 0,
    refusedReason: reason,
  };
}

/** A vacant pad's line: not billed, not refused — the operator absorbs it. */
function vacantLine(pad: { unitId: string; label?: string }): PadBillbackLine {
  return { unitId: pad.unitId, label: pad.label, vacant: true, allocatedCents: null, basisAmount: null, refusedReason: null };
}

const isVacant = (p: { occupied?: boolean }) => p.occupied === false;
const nameOf = (p: { unitId: string; label?: string }) => p.label ?? p.unitId;

/**
 * A decimal number as whole units of 10^-scale, read off its own digits, so
 * 150.3 − 100.1 is 50.2 and 0.125 × 1,000 is 125 with nothing lost on the way.
 */
interface Decimal {
  units: bigint;
  scale: number;
}
const tenTo = (n: number): bigint => BigInt("1".padEnd(n + 1, "0"));
function decimalOf(n: number): Decimal {
  const [mantissa, exponent = "0"] = String(n).split("e");
  const [whole, frac = ""] = mantissa.split(".");
  const scale = frac.length - Number(exponent);
  const units = BigInt(whole + frac);
  return scale < 0 ? { units: units * tenTo(-scale), scale: 0 } : { units, scale };
}
function minus(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * tenTo(scale - a.scale) - b.units * tenTo(scale - b.scale), scale };
}
/** Its digits again, with at least `atLeast` decimals and no other trailing zeros. */
function decimalText({ units, scale }: Decimal, atLeast = 0): string {
  const digits = units.toString().padStart(scale + 1, "0");
  const cut = digits.length - scale;
  const frac = digits.slice(cut).replace(/0+$/, "").padEnd(atLeast, "0");
  return frac ? `${digits.slice(0, cut)}.${frac}` : digits.slice(0, cut);
}

/** A submeter rate may carry four decimals of a cent: down to $0.000001 a unit. */
export const isRateReadable = (cents: number): boolean => Number.isFinite(cents) && decimalOf(cents).scale <= 4;

/** Cents per unit as the dollars the operator typed: 12.5 → "$0.125". */
function formatRatePerUnit(cents: number): string {
  const { units, scale } = decimalOf(cents);
  return `$${decimalText({ units, scale: scale + 2 }, 2)}`;
}

/** SUBMETER: perPad = (current − prior) × rate; refuse missing/non-monotonic pairs. */
function computeSubmeter(args: SubmeterBillbackArgs): UtilityBillbackResult {
  if (args.ratePerUnitCents == null || !Number.isFinite(args.ratePerUnitCents) || args.ratePerUnitCents < 0) {
    return refuseWhole("submeter", null, null, "A submeter billback needs a non-negative per-unit rate.");
  }
  if (args.pads.length === 0) {
    return refuseWhole("submeter", null, null, "No pads supplied to bill.");
  }

  const perPad: PadBillbackLine[] = [];
  const rate = decimalOf(args.ratePerUnitCents);
  let allocatedCents = 0;
  let coverageComplete = true;

  for (const pad of args.pads) {
    if (isVacant(pad)) {
      perPad.push(vacantLine(pad));
      continue;
    }
    if (pad.readsRefusedReason) {
      coverageComplete = false;
      perPad.push({
        unitId: pad.unitId,
        label: pad.label,
        allocatedCents: null,
        basisAmount: null,
        refusedReason: pad.readsRefusedReason,
      });
      continue;
    }
    if (pad.priorReading == null || pad.currentReading == null) {
      coverageComplete = false;
      perPad.push({
        unitId: pad.unitId,
        label: pad.label,
        allocatedCents: null,
        basisAmount: null,
        refusedReason:
          "Missing a meter read (prior and/or current) for this pad. Refusing to bill fabricated usage.",
      });
      continue;
    }
    if (pad.currentReading < pad.priorReading) {
      coverageComplete = false;
      perPad.push({
        unitId: pad.unitId,
        label: pad.label,
        allocatedCents: null,
        basisAmount: null,
        refusedReason:
          "The current read is lower than the prior read (a meter rollback or swap), which is not " +
          "consumption. Refusing to bill it — record a corrected read.",
      });
      continue;
    }
    // Exact until the one rounding, to the nearest cent with a half going up.
    // The total is the sum of these, so the statement always adds up.
    const used = minus(decimalOf(pad.currentReading), decimalOf(pad.priorReading));
    const one = tenTo(used.scale + rate.scale);
    const cents = Number((BigInt(2) * used.units * rate.units + one) / (BigInt(2) * one));
    const consumption = Number(decimalText(used));
    allocatedCents += cents;
    perPad.push({
      unitId: pad.unitId,
      label: pad.label,
      allocatedCents: cents,
      basisAmount: consumption,
      refusedReason: null,
    });
  }

  return {
    method: "submeter",
    basis: null,
    perPad,
    allocatedCents,
    ratePerUnitCents: args.ratePerUnitCents,
    masterBillCents: null,
    coverageComplete,
    operatorAbsorbedCents: null,
    remainderUnitId: null,
    remainderCents: 0,
    refusedReason: null,
  };
}

/** RUBS: allocate the master bill by a recorded basis; conserve to the cent. */
function computeRubs(args: RubsBillbackArgs): UtilityBillbackResult {
  if (args.masterBillCents == null) {
    return refuseWhole("rubs", args.basis, null, "A RUBS billback needs a master bill to allocate.");
  }
  if (args.basis == null) {
    return refuseWhole(
      "rubs",
      null,
      args.masterBillCents,
      "A RUBS billback needs an allocation basis (equal, occupants, or sqft).",
    );
  }
  if (args.pads.length === 0) {
    return refuseWhole("rubs", args.basis, args.masterBillCents, "No pads supplied to allocate across.");
  }

  // A pad's weight: 1 for equal shares, else the recorded basis value. A pad
  // whose weight is not recorded (null) or non-positive is DISCLOSED as
  // uncovered — never assigned a share by guessing its occupancy or size.
  const weighted: Array<{ unitId: string; label?: string; weight: number }> = [];
  const uncovered: PadBillbackLine[] = [];
  const vacant: PadBillbackLine[] = [];
  for (const pad of args.pads) {
    if (isVacant(pad)) {
      vacant.push(vacantLine(pad));
      continue;
    }
    const weight = args.basis === "equal" ? 1 : pad.basisValue;
    if (weight == null || !Number.isFinite(weight) || weight <= 0) {
      uncovered.push({
        unitId: pad.unitId,
        label: pad.label,
        allocatedCents: null,
        basisAmount: null,
        refusedReason:
          `No ${args.basis} basis recorded for this pad, so it cannot take a RUBS share. ` +
          "Refusing to guess its allocation.",
      });
      continue;
    }
    weighted.push({ unitId: pad.unitId, label: pad.label, weight });
  }

  if (weighted.length === 0) {
    return refuseWhole(
      "rubs",
      args.basis,
      args.masterBillCents,
      `No occupied pad has a recorded ${args.basis} basis to allocate the master bill by.`,
    );
  }

  const totalWeight = weighted.reduce((s, w) => s + w.weight, 0);

  // Deterministic conservation: floor each share, then the LAST allocated pad
  // (in the order given — the caller sorts pads by label) absorbs the rounding
  // remainder so the allocations sum EXACTLY to the master bill — not a cent
  // invented, not a cent lost. The remainder pad and amount are returned so the
  // statement can name them.
  const billed: PadBillbackLine[] = [];
  let running = 0;
  let remainderCents = 0;
  for (let i = 0; i < weighted.length; i++) {
    const w = weighted[i];
    const floored = Math.floor((args.masterBillCents * w.weight) / totalWeight);
    let cents: number;
    if (i === weighted.length - 1) {
      cents = args.masterBillCents - running;
      remainderCents = cents - floored;
    } else {
      cents = floored;
      running += cents;
    }
    billed.push({
      unitId: w.unitId,
      label: w.label,
      allocatedCents: cents,
      basisAmount: w.weight,
      refusedReason: null,
    });
  }

  const perPad = [...billed, ...uncovered, ...vacant];
  const allocatedCents = billed.reduce((s, p) => s + (p.allocatedCents ?? 0), 0);

  return {
    method: "rubs",
    basis: args.basis,
    perPad,
    allocatedCents,
    ratePerUnitCents: null,
    masterBillCents: args.masterBillCents,
    coverageComplete: uncovered.length === 0,
    // The master bill is split across the OCCUPIED pads only, so nothing is
    // left for the operator to absorb; vacant pads are named, not charged.
    operatorAbsorbedCents: args.masterBillCents - allocatedCents,
    remainderUnitId: billed[billed.length - 1].unitId,
    remainderCents,
    refusedReason: null,
  };
}

/**
 * FIXED SHARE: each pad's recorded share (basis points) of the master bill.
 * Every pad — vacant ones included — must carry a recorded share and the shares
 * must total exactly 100%; anything else refuses the whole computation, naming
 * the pads. Occupied pads are billed their share; a vacant pad's share is
 * ABSORBED BY THE OPERATOR. The rounding remainder lands on the last occupied pad.
 */
function computeFixedShare(args: FixedShareBillbackArgs): UtilityBillbackResult {
  if (args.masterBillCents == null || !Number.isFinite(args.masterBillCents) || args.masterBillCents < 0) {
    return refuseWhole("fixed_share", null, null, "A fixed-share billback needs a master bill to split.");
  }
  if (args.pads.length === 0) {
    return refuseWhole("fixed_share", null, args.masterBillCents, "No pads supplied to bill.");
  }
  const master = args.masterBillCents;
  const missing = args.pads.filter((p) => p.shareBps == null || !Number.isInteger(p.shareBps) || p.shareBps < 0);
  if (missing.length > 0) {
    return refuseWhole(
      "fixed_share",
      null,
      master,
      `No fixed share is recorded for: ${missing.map(nameOf).join(", ")}. Every pad, vacant ones too, ` +
        "needs its share before the bill can be split — refusing to guess one.",
    );
  }
  const totalBps = args.pads.reduce((s, p) => s + (p.shareBps as number), 0);
  if (totalBps !== 10_000) {
    return refuseWhole(
      "fixed_share",
      null,
      master,
      `The recorded shares total ${(totalBps / 100).toFixed(2)}%, not 100%. Refusing to bill a split that ` +
        "does not add up to the whole bill.",
    );
  }
  const occupied = args.pads.filter((p) => !isVacant(p));
  if (occupied.length === 0) {
    return refuseWhole("fixed_share", null, master, "Every pad is vacant, so there is no one to bill.");
  }

  const floorOf = (p: FixedSharePadInput) => Math.floor((master * (p.shareBps as number)) / 10_000);
  const flooredTotal = args.pads.reduce((s, p) => s + floorOf(p), 0);
  const remainderCents = master - flooredTotal;
  const remainderPad = occupied[occupied.length - 1];

  const perPad: PadBillbackLine[] = [];
  let allocatedCents = 0;
  let operatorAbsorbedCents = 0;
  for (const p of args.pads) {
    if (isVacant(p)) {
      operatorAbsorbedCents += floorOf(p);
      perPad.push({ ...vacantLine(p), shareBps: p.shareBps });
      continue;
    }
    const cents = floorOf(p) + (p.unitId === remainderPad.unitId ? remainderCents : 0);
    allocatedCents += cents;
    perPad.push({
      unitId: p.unitId,
      label: p.label,
      shareBps: p.shareBps,
      allocatedCents: cents,
      basisAmount: p.shareBps as number,
      refusedReason: null,
    });
  }

  return {
    method: "fixed_share",
    basis: null,
    perPad,
    allocatedCents,
    ratePerUnitCents: null,
    masterBillCents: master,
    coverageComplete: true,
    operatorAbsorbedCents,
    remainderUnitId: remainderPad.unitId,
    remainderCents,
    refusedReason: null,
  };
}

/** Compute a utility pass-through billback in either mode. */
export function computeUtilityBillback(args: UtilityBillbackArgs): UtilityBillbackResult {
  if (args.method === "submeter") return computeSubmeter(args);
  if (args.method === "fixed_share") return computeFixedShare(args);
  return computeRubs(args);
}

/** The sentence every statement carries: a proposal, never a charge. */
const BILLBACK_NO_CHARGE_NOTICE =
  "This is a statement of how the bill splits. RangeMeridian has not charged anyone and moved no money; " +
  "you bill each pad on your own account, outside RangeMeridian.";

const methodLabelOf = (result: UtilityBillbackResult): string =>
  result.method === "submeter"
    ? "submeter"
    : result.method === "fixed_share"
      ? "fixed share per pad"
      : `RUBS (${result.basis} basis)`;

const padName = (p: { unitId: string; label?: string }): string => p.label ?? p.unitId;

/** The vacant / remainder facts, stated once and in words. */
function reconciliationLines(result: UtilityBillbackResult): string[] {
  const lines: string[] = [];
  const vacant = result.perPad.filter((p) => p.vacant);
  if (vacant.length > 0) {
    const absorbed =
      result.operatorAbsorbedCents != null && result.operatorAbsorbedCents > 0
        ? ` — their share, ${formatCents(result.operatorAbsorbedCents)}, is absorbed by the operator`
        : " — the operator absorbs them; they are not billed";
    lines.push(`- Vacant pads: ${vacant.map(padName).join(", ")}${absorbed}`);
  }
  if (result.remainderUnitId != null && result.remainderCents > 0) {
    const pad = result.perPad.find((p) => p.unitId === result.remainderUnitId);
    lines.push(
      `- Rounding: ${formatCents(result.remainderCents)} of rounding remainder is placed on ` +
        `${pad ? padName(pad) : result.remainderUnitId} (the last billed pad in name order), so the shares add up to the bill exactly`,
    );
  }
  return lines;
}

/**
 * Render the billback as the operator-facing statement text — pure, so the one
 * honesty that matters (the partial-coverage caveat) is decided in a testable
 * place and cannot be dropped at a call site. A wholly-refused billback renders
 * its refusal, never a fabricated statement.
 */
export function renderUtilityBillbackStatement(
  result: UtilityBillbackResult,
  ctx: { utilityKind: UtilityKind; periodStart: string; periodEnd: string },
): string {
  if (result.refusedReason) {
    return (
      `## Utility billback (${ctx.utilityKind}) — could not be produced\n\n` +
      `${result.refusedReason}\n`
    );
  }
  const lines: string[] = [];
  lines.push(
    `## Utility billback (${ctx.utilityKind}, ${methodLabelOf(result)}) — ${ctx.periodStart} to ${ctx.periodEnd}`,
  );
  lines.push("");
  if (result.masterBillCents != null) {
    lines.push(`- Master bill: ${formatCents(result.masterBillCents)}`);
  }
  if (result.ratePerUnitCents != null) {
    lines.push(`- Rate: ${formatRatePerUnit(result.ratePerUnitCents)} per meter unit; each pad's amount is rounded to the cent once`);
  }
  lines.push(`- Allocated to pads: ${formatCents(result.allocatedCents)}`);
  if (result.operatorAbsorbedCents != null && result.operatorAbsorbedCents > 0) {
    lines.push(`- Absorbed by the operator: ${formatCents(result.operatorAbsorbedCents)}`);
  }
  lines.push(...reconciliationLines(result));
  lines.push("");
  for (const p of result.perPad) {
    if (p.vacant) {
      lines.push(`- ${padName(p)}: vacant — not billed`);
    } else if (p.refusedReason) {
      lines.push(`- ${padName(p)}: not billed — ${p.refusedReason}`);
    } else {
      lines.push(`- ${padName(p)}: ${formatCents(p.allocatedCents ?? 0)}`);
    }
  }
  if (!result.coverageComplete) {
    const uncovered = result.perPad.filter((p) => p.refusedReason).length;
    lines.push("");
    lines.push(
      `> ⚠️ ${uncovered} pad(s) could not be billed for lack of a read or basis input. This is a PARTIAL ` +
        `billback — review the uncovered pads before charging, and treat the allocation as provisional.`,
    );
  }
  lines.push("");
  lines.push(`> ${BILLBACK_NO_CHARGE_NOTICE}`);
  return lines.join("\n") + "\n";
}

/**
 * ONE pad's statement — what the operator prints or hands to a resident. A pad
 * the computation refused or left vacant renders that fact, never a number.
 */
export function renderPadStatement(
  result: UtilityBillbackResult,
  unitId: string,
  ctx: { utilityKind: UtilityKind; periodStart: string; periodEnd: string },
): string | null {
  if (result.refusedReason) return null;
  const pad = result.perPad.find((p) => p.unitId === unitId);
  if (!pad) return null;
  const head = `Utility statement — ${padName(pad)} — ${ctx.utilityKind}, ${ctx.periodStart} to ${ctx.periodEnd}`;
  const method = `Method: ${methodLabelOf(result)}`;
  const lines = [head, method];
  if (pad.vacant) {
    lines.push("This pad is vacant for the period. It is not billed; the operator absorbs it.");
  } else if (pad.refusedReason) {
    lines.push(`Not billed: ${pad.refusedReason}`);
  } else {
    lines.push(`Amount: ${formatCents(pad.allocatedCents ?? 0)}`);
    if (result.method === "submeter" && pad.basisAmount != null) {
      lines.push(`Metered use: ${pad.basisAmount}`);
      if (result.ratePerUnitCents != null) lines.push(`Rate: ${formatRatePerUnit(result.ratePerUnitCents)} per meter unit`);
    }
    if (result.method === "fixed_share" && pad.shareBps != null) {
      lines.push(`Fixed share: ${(pad.shareBps / 100).toFixed(2)}% of ${formatCents(result.masterBillCents ?? 0)}`);
    }
    if (result.masterBillCents != null && result.method === "rubs") {
      lines.push(`Share of the ${formatCents(result.masterBillCents)} master bill`);
    }
    if (result.remainderUnitId === unitId && result.remainderCents > 0) {
      lines.push(
        `Includes ${formatCents(result.remainderCents)} of rounding remainder, placed on this pad so the shares add up to the bill exactly.`,
      );
    }
  }
  lines.push(BILLBACK_NO_CHARGE_NOTICE);
  return lines.join("\n");
}
