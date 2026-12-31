// ============================================================================
// SHARED/SUBDIVISION/BASISALLOCATION.TS — a parcel's cost, split over its lots
// and the land not in a lot.
// ----------------------------------------------------------------------------
// Pure and browser-safe: no DB, no `process`. This is the ONE place a parent
// parcel's purchase price is divided. The Subdivision tab, the cost table, the
// pro forma, Finance and a lot's gain all read this result.
//
// The rule (founder decision 2026-12-30): cost follows acres. The land not in a
// lot keeps its share, so ten 6-acre lots cut from 100 acres bought for
// $200,000 cost $12,000 each and the 40 acres left cost $80,000.
//
//   1. A cost typed on a lot wins. It and its acres come out first, and the rest
//      is split over the acres that are left.
//   2. A sold lot keeps the cost its sale was shown with. When that differs from
//      what the split gives today, it comes out first too, like a typed one.
//   3. The method the person picked (acreage, frontage, appraisal, typed shares)
//      divides the LOTS' part. The kept land's part is by acres under all four.
//   4. Nothing is guessed. Missing acres leave a cost unknown (null) and say so.
//   5. Cents add up: lots + kept land + `unplacedCents` === the parcel's cost.
//
// A lot held for sale is inventory, not a depreciable asset, so its cost becomes
// cost of goods sold when it sells (realizeCogs).
// ============================================================================

import { formatCents } from "../finance/cents";

export type BasisAllocationMethod = "acreage" | "frontage" | "appraisal" | "override";

/** One live lot. Deleted lots are not passed in. */
export interface CostSplitLot {
  id: number;
  /** What the notes call it: "Lot 3". */
  name: string;
  /** null or 0 when no acres are recorded. */
  acres: number | null;
  /** A cost the person typed on the lot itself (its purchase price). $0 is a cost. */
  typedCostCents: number | null;
  /** Set for a sold lot only: the cost its sale was shown with. */
  soldCostCents: number | null;
  /** Feet, value or share for the parcel's method; null when none was given. Not read for acreage. */
  measure: number | null;
}

export interface LotCost {
  id: number;
  /** null is "not known", never $0. */
  costCents: number | null;
  source: "typed" | "sale" | "split" | null;
  /** How the figure was made, in words: "6 of 100 acres". */
  how: string | null;
}

export interface ParcelCostSplit {
  parcelCostCents: number | null;
  /** null until the person has picked a way to split the cost. */
  method: BasisAllocationMethod | null;
  lots: LotCost[];
  /** The land not in a lot, by the recorded acres. null when it can't be worked out. */
  keptLand: { acres: number; costCents: number; how: string } | null;
  /** Everything but the kept land's part. null when that part isn't known. */
  lotsCostCents: number | null;
  /** Cost that is on no lot and not on the kept land, because something is missing. */
  unplacedCents: number;
  /** What is missing or doesn't fit, one plain sentence each. */
  notes: string[];
}

/** Acres are recorded to the hundredth, so each lot's figure can be off by half of one. */
const ACRES_ROUNDING = 0.005;

// Exact products: cents times millionths of an acre pass 2^53.
const SCALE = 1_000_000;
const units = (n: number): number => Math.round(n * SCALE);
const portion = (cents: number, part: number, whole: number): number =>
  Number((BigInt(cents) * BigInt(part)) / BigInt(whole));

/** Whole cents over `parts`, adding up to `cents` exactly: largest remainder, ties to the later part. */
function divideCents(cents: number, parts: number[]): number[] {
  const whole = parts.reduce((s, p) => s + p, 0);
  if (whole <= 0) return parts.map(() => 0);
  const out = parts.map((p) => portion(cents, p, whole));
  const left = cents - out.reduce((s, c) => s + c, 0);
  parts
    .map((p, i) => ({ i, over: (BigInt(cents) * BigInt(p)) % BigInt(whole) }))
    .sort((a, b) => (a.over === b.over ? b.i - a.i : a.over < b.over ? 1 : -1))
    .slice(0, left)
    .forEach(({ i }) => { out[i] += 1; });
  return out;
}

const acresText = (acres: number): string => String(Math.round(acres * 100) / 100);
const named = (lots: CostSplitLot[]): string => {
  const names = lots.map((l) => l.name);
  if (names.length > 4) return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more lots`;
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
};
const recorded = (acres: number | null): acres is number => acres !== null && Number.isFinite(acres) && acres > 0;

/** Split a parcel's cost over its live lots and the land not in a lot. */
export function splitParcelCost(args: {
  parcelCostCents: number | null;
  parcelAcres: number | null;
  method: BasisAllocationMethod | null;
  lots: CostSplitLot[];
}): ParcelCostSplit {
  const { parcelCostCents, parcelAcres, method, lots } = args;
  const notes: string[] = [];
  const cost = new Map<number, LotCost>();
  const settle = (l: CostSplitLot, costCents: number, source: LotCost["source"], how: string) => cost.set(l.id, { id: l.id, costCents, source, how });
  for (const l of lots) {
    if (l.typedCostCents !== null) settle(l, l.typedCostCents, "typed", "Typed on the lot");
    else if (l.soldCostCents !== null) settle(l, l.soldCostCents, "sale", "As recorded when it sold");
  }
  const settledCents = () => [...cost.values()].reduce((s, c) => s + (c.costCents ?? 0), 0);
  const result = (keptLand: ParcelCostSplit["keptLand"]): ParcelCostSplit => ({
    parcelCostCents,
    method,
    lots: lots.map((l) => cost.get(l.id) ?? { id: l.id, costCents: null, source: null, how: null }),
    keptLand,
    lotsCostCents: parcelCostCents === null || keptLand === null ? null : parcelCostCents - keptLand.costCents,
    unplacedCents: parcelCostCents === null ? 0 : parcelCostCents - settledCents() - (keptLand?.costCents ?? 0),
    notes,
  });

  if (parcelCostCents === null) {
    notes.push("Add what the parcel cost (its purchase price) to split it.");
    return result(null);
  }
  if (lots.length === 0) return result(null);
  if (!recorded(parcelAcres)) {
    notes.push("Add the parcel's total acres. Without them, the share of the land not in a lot can't be worked out.");
    return result(null);
  }

  const typed = lots.filter((l) => l.typedCostCents !== null);
  const sold = lots.filter((l) => l.typedCostCents === null && l.soldCostCents !== null);
  const open = lots.filter((l) => !cost.has(l.id));
  if (settledCents() > parcelCostCents) {
    notes.push(`The costs already on lots come to ${formatCents(settledCents())}, more than the parcel's ${formatCents(parcelCostCents)}, so there is nothing left to split.`);
    return result(null);
  }

  const lotAcres = lots.reduce((s, l) => s + (recorded(l.acres) ? l.acres : 0), 0);
  const slack = ACRES_ROUNDING * (lots.length + 1);
  const spare = parcelAcres - lotAcres;
  const keptAcres = spare > slack ? spare : 0;
  if (spare < -slack) {
    notes.push(`The lots add up to ${acresText(lotAcres)} acres, more than the parcel's ${acresText(parcelAcres)}, so its whole cost is split across the lots.`);
  }

  const noAcres = lots.filter((l) => !recorded(l.acres));
  const measured = (l: CostSplitLot) => method !== null && (method === "acreage" || l.measure !== null);
  const pendingNote = () => {
    if (noAcres.length === 0) return;
    const waiting = result(null).unplacedCents;
    notes.push(`Add the acres of ${named(noAcres)}. Until then, what the land not in a lot costs isn't known${method !== null && waiting > 0 ? `, and ${formatCents(waiting)} is left out` : ""}.`);
  };
  // With acres missing on a lot whose share depends on them, no lot's share is known.
  const blocks = (l: CostSplitLot) => cost.has(l.id) || (method !== "acreage" && measured(l));
  if (noAcres.some(blocks)) {
    pendingNote();
    return result(null);
  }

  /** Split `cents` over `among` and the kept land. `setAside` says whether some lots came out first. */
  const divide = (cents: number, among: CostSplitLot[], setAside: boolean) => {
    const area = new Map(among.map((l) => [l.id, recorded(l.acres) ? units(l.acres) : 0]));
    const keptUnits = units(keptAcres);
    const whole = [...area.values()].reduce((s, a) => s + a, 0) + keptUnits;
    const tail = setAside ? ", after lots with their own cost" : "";
    const of = (acres: number) => `${acresText(acres)} of ${acresText(whole / SCALE)} acres${tail}`;
    const share = new Map<number, { cents: number; how: string }>();
    if (whole <= 0) return { share, of };
    const byArea = (ls: CostSplitLot[]) => portion(cents, ls.reduce((s, l) => s + (area.get(l.id) ?? 0), 0), whole);

    if (method === "acreage") {
      const withAcres = among.filter((l) => recorded(l.acres));
      // Same acres, same cost: the kept land takes the odd cents when there is any.
      const each = keptUnits > 0
        ? withAcres.map((l) => byArea([l]))
        : divideCents(cents, withAcres.map((l) => area.get(l.id) ?? 0));
      withAcres.forEach((l, i) => share.set(l.id, { cents: each[i], how: of(l.acres ?? 0) }));
    } else if (method !== null) {
      const group = among.filter(measured);
      const later = among.filter((l) => !measured(l));
      const pool = keptUnits > 0 ? byArea(group) : cents - byArea(later);
      const total = group.reduce((s, l) => s + (l.measure ?? 0), 0);
      const each = divideCents(pool, group.map((l) => units(l.measure ?? 0)));
      const round = (n: number) => (Math.round(n * 100) / 100).toLocaleString("en-US");
      const says = (m: number) =>
        method === "frontage" ? `${round(m)} of ${round(total)} road feet`
        : method === "appraisal" ? `${formatCents(Math.round(m * 100))} of ${formatCents(Math.round(total * 100))} in value`
        : `${round((m / total) * 100)}%`;
      group.forEach((l, i) => {
        if ((l.measure ?? 0) > 0) share.set(l.id, { cents: each[i], how: `${says(l.measure ?? 0)}, from the lots' part${tail}` });
      });
    }
    return { share, of };
  };

  // A sold lot's cost that is what today's split gives it needs no special
  // handling. Any other comes out first, with its acres.
  const typedCents = typed.reduce((s, l) => s + (l.typedCostCents ?? 0), 0);
  let split = divide(parcelCostCents - typedCents, [...sold, ...open], typed.length > 0);
  if (sold.some((l) => split.share.get(l.id)?.cents !== l.soldCostCents)) {
    split = divide(parcelCostCents - settledCents(), open, true);
  }
  for (const l of open) {
    const s = split.share.get(l.id);
    if (s) settle(l, s.cents, "split", s.how);
  }

  if (method !== null && method !== "acreage") {
    const blank = open.filter((l) => l.measure !== null && !(l.measure > 0));
    const later = open.filter((l) => l.measure === null);
    if (blank.length > 0) notes.push(`${named(blank)} had no ${method === "frontage" ? "road feet" : method === "appraisal" ? "value" : "share"} typed, so no cost was given to ${blank.length === 1 ? "it" : "them"}.`);
    if (later.length > 0) notes.push(`${named(later)} ${later.length === 1 ? "has" : "have"} no share yet. Split the cost again to include ${later.length === 1 ? "it" : "them"}.`);
  }
  if (noAcres.length > 0 && spare > slack) {
    pendingNote();
    return result(null);
  }
  if (noAcres.length > 0) notes.push(`Add the acres of ${named(noAcres)} to give ${noAcres.length === 1 ? "it" : "them"} a cost.`);

  // The kept land takes its acres' share plus the odd cents; a lot with no share
  // yet holds its own acres' part back rather than passing it to anyone.
  const waiting = open.filter((l) => !cost.has(l.id) && (l.measure === null || split.share.size === 0));
  const waitingAcres = method === "acreage" ? 0 : waiting.reduce((s, l) => s + (l.acres ?? 0), 0);
  const left = parcelCostCents - settledCents();
  const keptCents = keptAcres === 0 ? 0 : left - (waitingAcres > 0 ? portion(left, units(waitingAcres), units(waitingAcres) + units(keptAcres)) : 0);
  const kept = result({ acres: Math.round(keptAcres * 100) / 100, costCents: keptCents, how: split.of(keptAcres) });
  if (method !== null && kept.unplacedCents > 0 && open.length === 0) {
    notes.push(`${formatCents(kept.unplacedCents)} of the parcel's cost is on no lot: every lot has its own cost, and together they come to less than the parcel's.`);
  }
  return kept;
}

/** Typed shares are accepted when they sum to 1.0 within this tolerance. */
export const OVERRIDE_SUM_TOLERANCE = 0.001;

/**
 * Realize cost-of-goods-sold for a sold lot. A subdivided lot is inventory, not
 * a depreciable asset, so its COGS at sale is exactly its cost — never
 * re-derived and never assumed. Gain is sale price minus that COGS (it may be
 * negative — a loss is a real outcome, not clamped).
 */
export function realizeCogs(args: {
  allocatedBasisCents: number;
  salePriceCents: number;
}): { cogsCents: number; gainCents: number } {
  const cogsCents = args.allocatedBasisCents;
  return { cogsCents, gainCents: args.salePriceCents - cogsCents };
}
