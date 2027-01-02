/**
 * Tax Optimization Engine
 *
 * Comprehensive year-end tax planning for real estate professionals:
 * - Capital gains analysis (short-term vs long-term)
 * - Depreciation optimization (cost segregation opportunities)
 * - 1031 exchange candidate identification
 * - Installment sale analysis
 * - Loss harvesting opportunities
 * - State tax considerations
 * - Dealer vs investor status analysis
 */

import { db } from "../db";
import { deals, notes } from "@shared/schema";
import { eq, and, inArray } from "drizzle-orm";
import { addDaysIso } from "@shared/dates/calendar";
import { recordedDay } from "@shared/dates/periods";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { costOfSale, readSalesBook, recordedDollars, type SaleDeal, type SalesBook } from "../storage/salesBook";
import { liveNote } from "../storage/liveNotes";
import { generateWithAutoRouting } from "./aiRouter";
import { TAX_ADVISORY_COPY } from "../utils/taxAdvisory";
import { clock } from "../utils/clock";
import { zoneTodayIso } from "../utils/orgToday";

// Migrated from direct OpenAI client to central aiRouter (P1-36).
// Cost tracking, semantic caching, prompt versioning all flow through aiRouter.

// ─── Tax Rate Tables ──────────────────────────────────────────────────────
//
// Every estimate uses three flat federal rates, not the brackets: 15% on a
// long-term gain, 24% on a short-term one, and 3.8% NIIT above $200,000 for a
// single filer. Checked for each year listed: all three rates were in force,
// and the $200,000 is set in the law and never adjusted for inflation. A year
// nobody has checked is REFUSED (assertTaxTableCovers), never estimated on
// another year's rates.

/** The tax years the flat rates have been checked for. 2027: IRS Rev. Proc. 2026-35 §§ 3.01 and 3.03, and Topic 559. */
export const TAX_TABLE_YEARS: readonly number[] = [2024, 2025, 2026, 2027];
/** How every estimate here is computed — returned with each estimate. */
const TAX_ESTIMATE_BASIS =
  "Flat 15% federal rate on long-term gains and 24% on short-term gains, plus 3.8% NIIT above the $200,000 single-filer threshold. Not computed from your income or filing status. A gain is the sale price less the purchase price and the closing and improvement costs recorded on the deals. Losses are not subtracted.";

export class TaxTableNotOnFileError extends Error {
  readonly reason = "tax_table_not_on_file";
  constructor(readonly requestedYear: number) {
    super(
      `No tax estimate for ${requestedYear}: the tax rates here are checked for ${TAX_TABLE_YEARS.join(", ")} only, and another year's rates may be different. Nothing was computed.`,
    );
    this.name = "TaxTableNotOnFileError";
  }
}

/** An estimate the records cannot support, in words the customer can act on. */
export class TaxEstimateRefusedError extends Error {
  constructor(readonly reason: "not_a_sale" | "no_sale_counted", message: string) {
    super(message);
    this.name = "TaxEstimateRefusedError";
  }
}

/** Refuse any estimate for a tax year the tables on file do not cover. */
function assertTaxTableCovers(taxYear: number): void {
  if (!TAX_TABLE_YEARS.includes(taxYear)) throw new TaxTableNotOnFileError(taxYear);
}

// Net Investment Income Tax (NIIT) applies at 3.8% above $200k (single)
const NIIT_THRESHOLD_SINGLE = 200000;
const NIIT_RATE = 0.038;

// ─── Types ────────────────────────────────────────────────────────────────

/** A closed sale. A null figure is one nobody recorded, never $0. */
export interface TaxableTransaction {
  dealId: number;
  propertyId: number;
  propertyAddress: string;
  county?: string;
  state?: string;
  owningEntity: string | null;
  /** Days, `YYYY-MM-DD`. */
  acquisitionDate: string | null;
  dispositionDate: string;
  acquisitionCost: number | null;
  saleProceeds: number | null;
  /** The sale price less the closing costs recorded on the sale deal. */
  netSaleProceeds: number | null;
  improvementCosts: number;
  closingCosts: number;
  realizedGain: number | null;
  holdingPeriodDays: number | null;
  isLongTerm: boolean | null;
  estimatedTax: number | null;
  /** What is missing and where to enter it. Empty when the sale is in the totals. */
  notKnown: string[];
  /** Special rules that go with who holds the property. */
  notes: string[];
}

/** A sale whose price, cost and dates are all on record: the only kind that is added up. */
type CountedSale = TaxableTransaction & {
  saleProceeds: number; netSaleProceeds: number; acquisitionCost: number;
  realizedGain: number; holdingPeriodDays: number; isLongTerm: boolean; estimatedTax: number;
};
const isCounted = (t: TaxableTransaction): t is CountedSale => t.notKnown.length === 0;

export interface TaxPositionSummary {
  taxYear: number;
  totalRealizedGains: number;
  longTermGains: number;
  shortTermGains: number;
  /** Over the holdings whose cost and market value are both recorded. */
  unrealizedGains: number;
  /** Holdings left out of `unrealizedGains` because one of the two is blank. */
  holdingsNotCounted: number;
  /** Losses on the counted sales. Not subtracted from any figure above or below. */
  potentialLosses: number;
  /** Sales in every total here. */
  salesCounted: number;
  /** Sales in `transactions` that no total includes, because a figure is missing. */
  salesLeftOut: number;
  /** The deals of closed sales with no closing date, so no tax year is known for them. */
  salesWithoutDate: number[];
  estimatedFederalTax: number;
  estimatedNIIT: number;
  totalEstimatedTax: number;
  transactions: TaxableTransaction[];
  recommendations: TaxRecommendation[];
  installmentSaleOpportunities: InstallmentSaleAnalysis[];
  exchange1031Candidates: Exchange1031Candidate[];
  generatedAt: Date;
  /**
   * Beatrice / compliance-debt §4 — centralized "informational, not tax advice"
   * framing. Always TAX_ADVISORY_COPY; render adjacent to every figure above.
   */
  disclaimer: string;
  /** The tax-table year and the basis every estimate above was computed on. */
  taxTable: { year: number; basis: string };
}

export interface TaxRecommendation {
  priority: "critical" | "high" | "medium" | "low";
  category: "1031_exchange" | "installment_sale" | "loss_harvesting" | "timing" | "dealer_status" | "depreciation" | "qoz";
  title: string;
  description: string;
  deadline?: string;
  actionItems: string[];
}

/** A sale the buyer is paying for over time: a note is recorded on the property. */
export interface InstallmentSaleAnalysis {
  dealId: number;
  propertyAddress: string;
  totalGain: number;
}

/** A closed sale whose 180 days have not passed. Only an exchange set up before closing can use them. */
export interface Exchange1031Candidate {
  dealId: number;
  propertyAddress: string;
  gain: number;
  estimatedTax: number;
  /** Days, `YYYY-MM-DD`. */
  deadline45Day: string;
  deadline180Day: string;
  /** The whole net sale price, not the tax: what must be reinvested to defer all of the gain. */
  requiredReplacementValue: number;
}

// ─── Entity Tax Flags ─────────────────────────────────────────────────────

/**
 * Returns entity-specific tax compliance flags based on the owning entity name.
 */
export function getEntityTaxFlags(owningEntity: string | null): string[] {
  if (!owningEntity) return [];

  const flags: string[] = [];

  // Self-directed IRA / SDIRA detection
  if (/\b(SD)?IRA\b/i.test(owningEntity)) {
    flags.push(
      "Self-directed IRA property — no personal use, no sweat equity, no self-dealing per IRC 4975"
    );
  }

  // LLC detection — recommend 1031 exchanges within the same entity
  if (/\bLLC\b/i.test(owningEntity)) {
    flags.push(
      "LLC-held property — 1031 exchanges should be conducted within this same entity for like-kind exchange qualification"
    );
  }

  return flags;
}

// ─── One sale's figures ───────────────────────────────────────────────────

/**
 * The first day a sale is long-term. The count starts the day after the
 * purchase and must be more than a year, so the anniversary itself is still
 * short-term. Day arithmetic, because 366 days is one year across a leap day.
 */
function longTermFrom(boughtOn: string): string {
  const [year, month, day] = addDaysIso(boughtOn, 1).split("-").map(Number);
  return new Date(Date.UTC(year + 1, month - 1, day)).toISOString().slice(0, 10);
}

const NO_SALE_PRICE = "The sale price isn't recorded. Enter the agreed price on the deal.";

function saleFigures(book: SalesBook, deal: SaleDeal, day: string, salePrice: number | null): TaxableTransaction {
  const property = book.parcels.get(deal.propertyId);
  const cost = costOfSale(book, deal, day);
  const saleClosingCosts = recordedDollars(deal.closingCosts) ?? 0;
  const improvementCosts = Math.max(0, Number(deal.analysisResults?.improvementCosts) || 0);
  const closingCosts = saleClosingCosts + cost.purchaseClosingCosts;
  const realizedGain = salePrice === null || cost.price === null ? null : salePrice - cost.price - improvementCosts - closingCosts;
  const isLongTerm = cost.boughtOn === null ? null : day >= longTermFrom(cost.boughtOn);
  const place = [property?.address || (property?.apn ? `APN ${property.apn}` : null), [property?.city, property?.state].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return {
    dealId: deal.id,
    propertyId: deal.propertyId,
    propertyAddress: place || `Deal #${deal.id}`,
    county: property?.county,
    state: property?.state,
    owningEntity: property?.owningEntity ?? null,
    acquisitionDate: cost.boughtOn,
    dispositionDate: day,
    acquisitionCost: cost.price,
    saleProceeds: salePrice,
    netSaleProceeds: salePrice === null ? null : salePrice - saleClosingCosts,
    improvementCosts,
    closingCosts,
    realizedGain,
    holdingPeriodDays: cost.boughtOn === null ? null : Math.round((Date.parse(day) - Date.parse(cost.boughtOn)) / 86_400_000),
    isLongTerm,
    estimatedTax: realizedGain === null || isLongTerm === null ? null : Math.max(0, realizedGain * (isLongTerm ? 0.15 : 0.24)),
    notKnown: [...(salePrice === null ? [NO_SALE_PRICE] : []), ...cost.notKnown],
    notes: getEntityTaxFlags(property?.owningEntity ?? null),
  };
}

// ─── Tax Optimizer Service ────────────────────────────────────────────────

class TaxOptimizerService {
  /**
   * Full year-end tax position analysis
   */
  async analyzeYearEndPosition(
    organizationId: number,
    taxYear: number
  ): Promise<TaxPositionSummary> {
    // Refused before any read: no position on rates the tables do not cover.
    assertTaxTableCovers(taxYear);
    const book = await readSalesBook(organizationId);

    // Every sale of the year is listed. One with a figure missing is in no total:
    // a blank cost is not a cost of $0, and a blank date is neither short- nor long-term.
    const transactions = book.sales
      .filter((d) => d.day?.startsWith(`${taxYear}-`))
      .map((d) => saleFigures(book, d, d.day!, recordedDollars(d.acceptedAmount) ?? recordedDollars(book.parcels.get(d.propertyId)?.soldPrice)));
    const counted = transactions.filter(isCounted);

    // Aggregate numbers
    const longTermGains = counted
      .filter(t => t.isLongTerm && t.realizedGain > 0)
      .reduce((sum, t) => sum + t.realizedGain, 0);

    const shortTermGains = counted
      .filter(t => !t.isLongTerm && t.realizedGain > 0)
      .reduce((sum, t) => sum + t.realizedGain, 0);

    const totalRealizedGains = longTermGains + shortTermGains;

    const potentialLosses = counted
      .filter(t => t.realizedGain < 0)
      .reduce((sum, t) => sum + Math.abs(t.realizedGain), 0);

    // Estimated tax
    const estimatedFederalTax =
      longTermGains * 0.15 +
      shortTermGains * 0.24;

    const estimatedNIIT = totalRealizedGains > NIIT_THRESHOLD_SINGLE
      ? (totalRealizedGains - NIIT_THRESHOLD_SINGLE) * NIIT_RATE
      : 0;

    const totalEstimatedTax = estimatedFederalTax + estimatedNIIT;

    const today = zoneTodayIso(book.timeZone);
    const installmentSaleOpportunities = await this.analyzeInstallmentSales(organizationId, counted);
    const recommendations = this.buildRecommendations(
      transactions,
      counted,
      longTermGains,
      installmentSaleOpportunities.length,
      taxYear,
      today
    );
    const exchange1031Candidates = this.find1031Candidates(counted, today);

    // Unrealized gain estimate from current holdings
    const holdings = [...book.parcels.values()]
      // A sale can be marked before its date is known; it is still not a holding.
      .filter(p => !p.soldDate && p.status !== "sold" && p.status !== "deleted")
      .filter(p => (p.status === "owned" || p.status === "listed" || p.purchaseDate) && !book.sampleParcels.has(p.id))
      .map(p => ({ value: recordedDollars(p.marketValue), cost: recordedDollars(p.purchasePrice) }));
    const unrealizedGains = holdings.reduce(
      (sum, h) => (h.value === null || h.cost === null ? sum : sum + Math.max(0, h.value - h.cost)), 0);

    return {
      taxYear,
      totalRealizedGains,
      longTermGains,
      shortTermGains,
      unrealizedGains,
      holdingsNotCounted: holdings.filter(h => h.value === null || h.cost === null).length,
      potentialLosses,
      salesCounted: counted.length,
      salesLeftOut: transactions.length - counted.length,
      salesWithoutDate: book.sales.filter(d => !d.day).map(d => d.id),
      estimatedFederalTax,
      estimatedNIIT,
      totalEstimatedTax,
      transactions,
      recommendations,
      installmentSaleOpportunities,
      exchange1031Candidates,
      generatedAt: clock.now(),
      disclaimer: TAX_ADVISORY_COPY,
      taxTable: { year: taxYear, basis: TAX_ESTIMATE_BASIS },
    };
  }

  private buildRecommendations(
    sales: TaxableTransaction[],
    transactions: CountedSale[],
    ltGains: number,
    installmentSales: number,
    taxYear: number,
    today: string
  ): TaxRecommendation[] {
    const recs: TaxRecommendation[] = [];

    // 1. Sales the buyer is paying for over time
    if (installmentSales > 0) {
      recs.push({
        priority: "medium",
        category: "installment_sale",
        title: "Sales paid over time",
        description: `${installmentSales} sale(s) with a gain have a note on the property. The gain on a sale like that is usually taxed as the payments come in, but the estimate here counts all of it in ${taxYear}.`,
        actionItems: [
          "Ask your CPA whether to report the sale on Form 6252",
          "Track the payments received each year",
        ],
      });
    }

    // 2. Short-term to long-term conversion
    const nearLongTerm = transactions.filter(
      t => !t.isLongTerm && t.holdingPeriodDays > 300 && t.realizedGain > 10000
    );
    if (nearLongTerm.length > 0) {
      recs.push({
        priority: "medium",
        category: "timing",
        title: "Timing of future sales",
        description: `${nearLongTerm.length} sale(s) closed close to the 1-year mark. A gain is long-term only when the property was held for more than one year.`,
        actionItems: [
          "Record the purchase date of every property you hold",
          "Before you sell a property held 10-11 months, ask your CPA what waiting would change",
        ],
      });
    }

    // 3. Losses
    const totalLosses = transactions.reduce((s, t) => s + Math.max(0, -t.realizedGain), 0);
    if (totalLosses > 0 && transactions.some(t => t.realizedGain > 0)) {
      recs.push({
        priority: "medium",
        category: "loss_harvesting",
        title: "Losses to report with your gains",
        description: `You have $${totalLosses.toLocaleString()} in realized losses. Capital losses can offset capital gains, but the estimate here does not subtract them.`,
        actionItems: [
          "Confirm losses are properly reported on Schedule D",
          "Ask your CPA about a carryforward if losses exceed gains",
        ],
      });
    }

    // 3b. Cross-entity tax-loss harvesting
    const entitiesWithGains = new Set(
      transactions.filter(t => t.realizedGain > 0 && t.owningEntity).map(t => t.owningEntity!)
    );
    const entitiesWithLosses = new Set(
      transactions.filter(t => t.realizedGain < 0 && t.owningEntity).map(t => t.owningEntity!)
    );
    const gainEntities = [...entitiesWithGains].filter(e => !entitiesWithLosses.has(e));
    const lossEntities = [...entitiesWithLosses].filter(e => !entitiesWithGains.has(e));
    if (gainEntities.length > 0 && lossEntities.length > 0) {
      recs.push({
        priority: "medium",
        category: "loss_harvesting",
        title: "Cross-Entity Tax-Loss Harvesting Opportunity",
        description: `Entities with gains (${gainEntities.join(", ")}) and entities with losses (${lossEntities.join(", ")}) may present tax-loss harvesting opportunities across entities. Consult your CPA — cross-entity loss harvesting has strict IRS attribution and related-party rules that must be followed.`,
        actionItems: [
          "Consult CPA regarding IRC Section 267 related-party loss disallowance rules",
          "Review entity ownership structures for common control",
          "Document business purpose for any cross-entity transactions",
          "Disclaimer: Cross-entity strategies require professional tax advice",
        ],
      });
    }

    // 4. Qualified Opportunity Zone, while a sale's 180 days are still running
    const stillOpen = transactions.filter(t => t.realizedGain > 0 && addDaysIso(t.dispositionDate, 180) >= today);
    const openGains = stillOpen.reduce((s, t) => s + t.realizedGain, 0);
    if (openGains > 50000) {
      recs.push({
        priority: "high",
        category: "qoz",
        title: "Qualified Opportunity Zone (QOZ) investment",
        description: `$${openGains.toLocaleString()} of gains came from sales in the last 180 days. A capital gain invested in a Qualified Opportunity Fund within 180 days of the sale may be taxed later. The rules depend on the date you invest.`,
        deadline: addDaysIso(stillOpen.map(t => t.dispositionDate).sort()[0], 180),
        actionItems: [
          "Ask your tax advisor whether a Qualified Opportunity Fund fits, and about Forms 8949 and 8997",
        ],
      });
    }

    // 5. Dealer status warning for high-volume
    if (sales.length >= 5) {
      recs.push({
        priority: "critical",
        category: "dealer_status",
        title: "Dealer vs. Investor Status Review",
        description: `With ${sales.length} property sales in ${taxYear}, the IRS may classify you as a real estate dealer rather than an investor. Dealer status means gains are taxed as ordinary income (up to 37%) instead of capital gains rates.`,
        actionItems: [
          "Review IRS criteria: frequency of sales, intent at purchase, holding period",
          "Document investment intent for each acquisition",
          "Consider using a separate LLC for dealer activity",
          "Consult with real estate tax attorney",
        ],
      });
    }

    // 6. Depreciation recapture planning
    if (ltGains > 25000) {
      recs.push({
        priority: "medium",
        category: "depreciation",
        title: "Depreciation Recapture Planning",
        description: "Land is not depreciable, but any improvements (buildings, roads, utilities) are subject to depreciation recapture at up to 25% on disposition.",
        actionItems: [
          "Track all improvement costs separately from land basis",
          "Calculate accumulated depreciation on any improvements",
          "Section 1250 unrecaptured depreciation taxed at up to 25%",
          "Cost segregation study can accelerate depreciation on future improvements",
        ],
      });
    }

    return recs.sort((a, b) => {
      const order = { critical: 0, high: 1, medium: 2, low: 3 };
      return order[a.priority] - order[b.priority];
    });
  }

  /** Only a sale the buyer pays for over time: one already paid in full can't become an installment sale. */
  private async analyzeInstallmentSales(organizationId: number, transactions: CountedSale[]): Promise<InstallmentSaleAnalysis[]> {
    const gains = transactions.filter(t => t.realizedGain > 0);
    if (gains.length === 0) return [];
    const noted = await db
      .select({ propertyId: notes.propertyId })
      .from(notes)
      .where(and(eq(notes.organizationId, organizationId), inArray(notes.propertyId, gains.map(t => t.propertyId)), liveNote()));
    const carried = new Set(noted.map(n => n.propertyId));
    return gains
      .filter(t => carried.has(t.propertyId))
      .map(t => ({ dealId: t.dealId, propertyAddress: t.propertyAddress, totalGain: t.realizedGain }));
  }

  private find1031Candidates(transactions: CountedSale[], today: string): Exchange1031Candidate[] {
    return transactions
      .filter(t => t.realizedGain > 25000 && t.isLongTerm && addDaysIso(t.dispositionDate, 180) >= today)
      .map(t => ({
        dealId: t.dealId,
        propertyAddress: t.propertyAddress,
        gain: t.realizedGain,
        estimatedTax: t.estimatedTax,
        deadline45Day: addDaysIso(t.dispositionDate, 45),
        deadline180Day: addDaysIso(t.dispositionDate, 180),
        requiredReplacementValue: t.netSaleProceeds,
      }));
  }

  /**
   * Get a quick tax estimate for a specific deal
   */
  async estimateDealTax(
    organizationId: number,
    dealId: number
  ): Promise<{
    gain: number | null;
    isLongTerm: boolean | null;
    estimatedFederalTax: number | null;
    estimatedNIIT: number | null;
    total: number | null;
    /** What is missing and where to enter it. Empty when the tax was estimated. */
    notKnown: string[];
    recommendations: string[];
    disclaimer: string;
    taxTable: { year: number; basis: string };
  }> {
    const [deal] = await db
      .select()
      .from(deals)
      .where(and(eq(deals.id, dealId), eq(deals.organizationId, organizationId)));

    if (!deal) throw new Error("Deal not found");

    const book = await readSalesBook(organizationId);
    const today = zoneTodayIso(book.timeZone);
    // The day it closes, else today: the tax year and the holding period both end there.
    const day = deal.closingDate ? recordedDay(deal.closingDate, book.timeZone) : today;
    const taxYear = Number(day.slice(0, 4));
    assertTaxTableCovers(taxYear);
    if (!book.isOwnSale(deal)) {
      throw new TaxEstimateRefusedError("not_a_sale", "There is no gain to estimate: this deal isn't a sale of a property you owned. Purchases, contracts assigned to a buyer, client deals and sample data have none.");
    }

    // A deal still open has no final price, so its offer stands in; a closed one is never guessed from the offer.
    const isClosed = (CLOSED_DEAL_STATUSES as readonly string[]).includes(deal.status);
    const salePrice = recordedDollars(deal.acceptedAmount)
      ?? recordedDollars(isClosed ? book.parcels.get(deal.propertyId)?.soldPrice : deal.offerAmount);
    const sale = saleFigures(book, deal, day, salePrice);
    const { realizedGain: gain, isLongTerm, estimatedTax } = sale;
    const estimatedNIIT = estimatedTax === null || gain === null ? null
      : gain > NIIT_THRESHOLD_SINGLE ? (gain - NIIT_THRESHOLD_SINGLE) * NIIT_RATE : 0;

    const recs: string[] = [];
    if (!isClosed && isCounted(sale)) {
      if (sale.realizedGain > 50000 && isLongTerm) recs.push("Ask your CPA about a 1031 exchange. It must be set up through a qualified intermediary before the sale closes, and property held for resale doesn't qualify");
      if (sale.realizedGain > 100000) recs.push("If the buyer pays you over more than one tax year, the gain is usually taxed as the payments come in");
      if (!isLongTerm && sale.realizedGain > 0 && sale.holdingPeriodDays > 330) recs.push(`The gain is long-term only if the sale closes on or after ${longTermFrom(sale.acquisitionDate!)}`);
    }

    return {
      gain,
      isLongTerm,
      estimatedFederalTax: estimatedTax,
      estimatedNIIT,
      total: estimatedTax === null || estimatedNIIT === null ? null : estimatedTax + estimatedNIIT,
      notKnown: sale.notKnown,
      recommendations: recs,
      disclaimer: TAX_ADVISORY_COPY,
      taxTable: { year: taxYear, basis: TAX_ESTIMATE_BASIS },
    };
  }

  /**
   * Generate AI-powered tax planning narrative
   */
  async generateTaxPlanningReport(
    organizationId: number,
    taxYear: number
  ): Promise<string> {
    const position = await this.analyzeYearEndPosition(organizationId, taxYear);
    const { salesCounted, salesLeftOut } = position;
    if (salesCounted === 0 && salesLeftOut > 0) {
      throw new TaxEstimateRefusedError("no_sale_counted", `No report for ${taxYear}: none of its ${salesLeftOut} closed sale(s) has its price, cost and purchase date recorded. The Transactions list says what to enter for each`);
    }

    const response = await generateWithAutoRouting(
      "tax_planning",
      "You are a tax advisor specializing in real estate and land investment tax strategy. Write clear, actionable tax planning advice.",
      `Tax position for ${taxYear}:
- Total realized gains: $${position.totalRealizedGains.toLocaleString()}
- Long-term gains: $${position.longTermGains.toLocaleString()}
- Short-term gains: $${position.shortTermGains.toLocaleString()}
- Estimated total tax: $${position.totalEstimatedTax.toLocaleString()}
- Realized losses, not subtracted from any figure above: $${position.potentialLosses.toLocaleString()}
- Closed sales in these figures: ${salesCounted}
- Closed sales left out because their price, cost or purchase date isn't recorded: ${salesLeftOut}
- Closed sales with no closing date, so their tax year isn't known: ${position.salesWithoutDate.length}
- Top recommendations: ${position.recommendations.slice(0, 3).map(r => r.title).join(", ")}

Write a 3-paragraph tax planning summary with specific action items for this real estate professional. Use only the dollar amounts above: do not work out or state any other amount, a tax saving or a result.
If any sales were left out, say how many, that the gains and tax above don't include them, and that their missing figures must be entered first. Do not guess their gain.
These sales have already closed. Do not suggest starting a 1031 exchange for them: it has to be set up before closing.`,
      { orgId: organizationId, taskTier: "standard" }, // tax-optimizer planning
    );

    // Beatrice / compliance-debt §4 — every tax-output path carries the
    // centralized non-advice framing. Append it to the AI narrative so the
    // disclaimer travels with the text wherever it is rendered or forwarded.
    const body = response.content || "Tax planning report unavailable.";
    return `${body}\n\n---\n${TAX_ADVISORY_COPY}`;
  }
}

export const taxOptimizerService = new TaxOptimizerService();
