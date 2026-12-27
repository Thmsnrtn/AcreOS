/**
 * What to offer for a piece of land, worked out from the land.
 *
 * WHY THIS EXISTS (founder decision, 2026-12-23)
 * ----------------------------------------------
 * Five places suggested an offer, and each took money off when the owner looked
 * desperate: 60% of asking instead of 75% for a "distressed" seller, another 8%
 * off for a high intent score, 28% of value for a high motivation score against
 * 65% for a low one, the 20% tier for an out-of-state owner behind on taxes.
 * The founder's rule: the offer comes from the land's value, its condition, the
 * costs and the customer's target profit. Hardship never lowers the number.
 *
 * So `LandOfferFacts` has no field for the seller, on purpose. There is nowhere
 * to put a motivation, an urgency or a life event, and a caller that tries does
 * not type-check. Keep it that way: a suggested offer that needs to know how
 * badly somebody needs the money is the thing this file replaced.
 */
import {
  resolveLandDefaults,
  type LandDealDefaults,
  type LandDefaultSource,
} from "./landDealDefaults";

/**
 * The profit to aim for, as a percent of the resale price, until the customer
 * sets their own in Settings > Underwriting. A starting figure, shown as one.
 */
const STARTING_TARGET_PROFIT_PCT = 25;

export type LandOfferRules = Partial<LandDealDefaults> & { targetProfitPct?: number };

export interface LandOfferFacts {
  /** What the land would resell for, in dollars. */
  landValue: number;
  /** Where that value came from, in the customer's words ("your market value"). */
  valueBasis?: string;
  /** Cost of putting the land right: access, clearing, title. Dollars. */
  workNeeded?: number | null;
  /** The seller's price, when there is one. The offer never goes above it. */
  askingPrice?: number | null;
  /** The organization's saved land rules (`underwritingDefaults.landDeal`). */
  rules?: LandOfferRules | null;
}

export interface LandOffer {
  /** Whole dollars. The most that still leaves the target profit. */
  amount: number;
  landValue: number;
  closingCosts: number;
  holdingCosts: number;
  resaleCosts: number;
  workNeeded: number;
  targetProfit: number;
  targetProfitPct: number;
  targetProfitSource: LandDefaultSource;
  /** True when the seller is asking less than the figure worked out above. */
  heldAtAskingPrice: boolean;
  /** One paragraph the customer can check with a calculator. */
  howItWasWorkedOut: string;
}

export type LandOfferResult =
  | { ok: true; offer: LandOffer }
  | { ok: false; reason: string };

const positive = (n: unknown): number | null =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;

const dollars = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** The customer's own profit target, or the labelled starting figure. */
export function resolveTargetProfit(
  rules: LandOfferRules | null | undefined,
): { pct: number; source: LandDefaultSource } {
  const own = rules?.targetProfitPct;
  return typeof own === "number" && Number.isFinite(own) && own >= 0 && own < 100
    ? { pct: own, source: "org_rule" }
    : { pct: STARTING_TARGET_PROFIT_PCT, source: "platform_default" };
}

/** The land value on a property record, and what kind of value it is. */
export function landValueOnFile(
  property: { marketValue?: string | null; assessedValue?: string | null },
): { landValue: number; valueBasis: string } | null {
  const market = positive(Number(property.marketValue ?? NaN));
  if (market !== null) return { landValue: market, valueBasis: "the market value on this property" };
  const assessed = positive(Number(property.assessedValue ?? NaN));
  if (assessed !== null) return { landValue: assessed, valueBasis: "the county's assessed value" };
  return null;
}

/**
 * offer = (value − resale costs − holding − work − target profit) ÷ (1 + closing)
 *
 * Closing is a percent of the price paid, which is why it divides rather than
 * subtracts. The cost rules are the same ones the blind-offer exit model uses.
 */
export function workOutLandOffer(facts: LandOfferFacts): LandOfferResult {
  const landValue = positive(facts.landValue);
  if (landValue === null) {
    return { ok: false, reason: "Add what the land is worth to work out an offer." };
  }
  const { values } = resolveLandDefaults(facts.rules);
  const target = resolveTargetProfit(facts.rules);

  const resaleCosts = landValue * (values.dispositionCostPct / 100);
  const holdingCosts = landValue * (values.monthlyHoldingPctOfSale / 100) * values.holdMonths;
  const workNeeded = positive(facts.workNeeded) ?? 0;
  const targetProfit = landValue * (target.pct / 100);

  const left = landValue - resaleCosts - holdingCosts - workNeeded - targetProfit;
  const workedOut = Math.floor(left / (1 + values.closingAtBuyPct / 100));
  if (workedOut <= 0) {
    return {
      ok: false,
      reason: "At this value, the costs and your target profit leave nothing to offer.",
    };
  }

  const asking = positive(facts.askingPrice);
  const heldAtAskingPrice = asking !== null && asking < workedOut;
  const amount = heldAtAskingPrice ? Math.floor(asking) : workedOut;
  const closingCosts = amount * (values.closingAtBuyPct / 100);

  const basis = facts.valueBasis ? ` (${facts.valueBasis})` : "";
  const profitNote = target.source === "org_rule"
    ? "your target"
    : "a starting figure until you set your own in Settings";
  const parts = [
    `The land is worth about ${dollars(landValue)}${basis}.`,
    `Take off ${dollars(resaleCosts)} to resell it, ${dollars(holdingCosts)} to hold it` +
      (workNeeded > 0 ? `, ${dollars(workNeeded)} for the work it needs` : "") +
      ` and ${dollars(targetProfit)} profit (${target.pct}% of the value, ${profitNote}).`,
    `After closing costs, that leaves ${dollars(workedOut)}.`,
  ];
  if (heldAtAskingPrice) {
    parts.push(`The seller is asking ${dollars(asking)}, so there is no reason to offer more.`);
  }

  return {
    ok: true,
    offer: {
      amount,
      landValue: Math.round(landValue),
      closingCosts: Math.round(closingCosts),
      holdingCosts: Math.round(holdingCosts),
      resaleCosts: Math.round(resaleCosts),
      workNeeded: Math.round(workNeeded),
      targetProfit: Math.round(targetProfit),
      targetProfitPct: target.pct,
      targetProfitSource: target.source,
      heldAtAskingPrice,
      howItWasWorkedOut: parts.join(" "),
    },
  };
}

/**
 * Shown beside any advice about a seller who may be struggling. It says the
 * second half out loud because the reader may have learned the opposite here.
 */
export const HARD_SPOT_ADVICE =
  "This seller may be in a hard spot. Be patient, don't press for a quick answer, and give them " +
  "time to get advice from a lawyer or someone they trust. Their situation doesn't change your offer.";

/** Points that are true of an honest cash offer, whoever the seller is. */
export const HONEST_POINTS: readonly string[] = [
  "Explain how you worked the offer out: what the land is worth, the costs, and the profit you need.",
  "If you can close quickly, say so, and only give a date you can keep.",
  "If no agent is involved, point out that no commission comes out of their price.",
  "Tell them there's no rush, and that they're welcome to have a lawyer or someone they trust look it over.",
];

/**
 * The rules every generated seller script follows. The model writing the script
 * is given these and is never told what trouble the seller is in.
 */
export const HONEST_SCRIPT_RULES = `Rules for anything said to the seller:
- Never mention or hint at the seller's money, health, family, taxes or other personal troubles.
- Never warn about the risks of waiting, set a deadline, or say an offer will disappear.
- Never appeal to emotion, guilt or legacy to win agreement.
- Never say the price is the full value of the land, and never invent sales, buyers or figures.
- Do explain how the offer was worked out, and state the honest advantages: a quick close, and no agent commission when no agent is involved.
- Do tell the seller to take whatever time they need and to get advice from a lawyer or someone they trust.`;
