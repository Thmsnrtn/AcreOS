/**
 * Financial Operating System (EPIC 7 — Land's QuickBooks)
 *
 * Real estate professionals have zero good tools for their financial back office.
 * RangeMeridian should own this entirely.
 *
 * Expert land investing financial wisdom:
 *
 * THE FINANCIAL SYSTEMS EVERY REAL ESTATE PROFESSIONAL NEEDS:
 *
 * 1. DEAL TRACKING (what you paid, what you sold for, what your net was)
 *    - Purchase price + closing costs = total acquisition cost
 *    - Sale price - closing costs - direct mail costs = gross profit
 *    - Net profit = gross profit - G&A overhead allocation
 *    - ROI = net profit / acquisition cost
 *    Expert insight: Most real estate professionals don't track their true cost per deal.
 *    They forget to include: mailing cost, due diligence, holding costs, closing fees.
 *
 * 2. 1031 EXCHANGE MANAGEMENT
 *    - 45-day identification window from sale closing
 *    - 180-day exchange window from sale closing
 *    - Must be "like-kind" property (land → land, or land → commercial = fine)
 *    - Must use a Qualified Intermediary (cannot touch the funds yourself)
 *    Expert insight: Every land flip over ~$50K should evaluate 1031.
 *    Deferring capital gains = more capital to deploy = faster wealth building.
 *
 * 3. NOTE SERVICING (for seller-financed deals)
 *    - Monthly payment schedule with amortization
 *    - Annual 1098 mortgage interest statements for buyers
 *    - Late payment tracking and notice process
 *    - Payoff calculation on demand
 *    Expert insight: Owner-financed notes are the most passive income
 *    in real estate. Set it up correctly from day one — collect forever.
 *
 * 4. TAX OPTIMIZATION
 *    - Land held < 1 year = ordinary income
 *    - Land held > 1 year = long-term capital gains (lower rate)
 *    - Dealer vs. investor classification matters enormously
 *    - Schedule D vs. Schedule C treatment
 *    Expert insight: Many active real estate professionals are classified as "dealers"
 *    by the IRS — this means ordinary income rates (up to 37%) on ALL gains.
 *    1031 exchanges and note income can help restructure this.
 */

import { db } from "../db";
import { computePayoffQuote } from "./notePaymentMath";
import { deals, notes, payments, organizations, properties } from "@shared/schema";
import { eq, and, desc, gte, inArray, sql } from "drizzle-orm";
import { addDays, addMonths, format, differenceInDays } from "date-fns";

import { calculateDealPnL as bookkeepingDealPnL, type DealExpense } from "./bookkeeping";
import { centsFromDecimal, sumCents } from "@shared/finance/cents";
import { clock } from "../utils/clock";
// ---------------------------------------------------------------------------
// 1031 Exchange Clock
//
// After a land sale closes, a 1031 exchange gives you 45 days to identify
// replacement property and 180 days to close. Missing these deadlines
// means you owe ALL deferred capital gains taxes immediately.
// ---------------------------------------------------------------------------

export interface Exchange1031 {
  id: string;
  organizationId: number;
  relinquishedDealId: number; // The deal that was sold (triggering the exchange)
  relinquishedClosingDate: Date;
  salePrice: number;
  adjustedBasis: number; // Cost basis in the sold property
  capitalGainDeferred: number; // Estimated gain being deferred
  qualifiedIntermediaryName?: string;
  qualifiedIntermediaryContact?: string;

  // Key dates
  identificationDeadline: Date; // Day 45 from closing
  exchangeDeadline: Date; // Day 180 from closing
  daysToIdentification: number; // Days remaining
  daysToExchange: number; // Days remaining

  // Identified properties (up to 3 properties, or 200% rule, or 95% rule)
  identifiedProperties: Array<{
    address: string;
    county: string;
    state: string;
    acquisitionPriceTarget: number;
    isUnderContract: boolean;
    isAcquired: boolean;
  }>;

  status:
    | "active_identification"
    | "identified"
    | "exchange_in_progress"
    | "completed"
    | "failed"
    | "cancelled";

  alertLevel: "green" | "yellow" | "orange" | "red"; // Based on days remaining
}

export function computeExchange1031Status(exchange: {
  relinquishedClosingDate: Date;
  identifiedProperties?: Exchange1031["identifiedProperties"];
}): {
  identificationDeadline: Date;
  exchangeDeadline: Date;
  daysToIdentification: number;
  daysToExchange: number;
  alertLevel: Exchange1031["alertLevel"];
  statusMessage: string;
  urgencyActions: string[];
} {
  const closingDate = new Date(exchange.relinquishedClosingDate);
  const identificationDeadline = addDays(closingDate, 45);
  const exchangeDeadline = addDays(closingDate, 180);
  const now = clock.now();

  const daysToIdentification = Math.max(0, differenceInDays(identificationDeadline, now));
  const daysToExchange = Math.max(0, differenceInDays(exchangeDeadline, now));

  const hasIdentified = (exchange.identifiedProperties?.length || 0) > 0;
  const urgencyActions: string[] = [];

  let alertLevel: Exchange1031["alertLevel"] = "green";
  let statusMessage = "";

  if (daysToIdentification > 0 && !hasIdentified) {
    // In identification window
    if (daysToIdentification <= 3) {
      alertLevel = "red";
      statusMessage = `🚨 CRITICAL: ${daysToIdentification} day(s) left to identify replacement property!`;
      urgencyActions.push("IMMEDIATELY identify at least 1 replacement property in writing");
      urgencyActions.push("Contact your Qualified Intermediary today");
      urgencyActions.push("Submit written identification to QI by midnight on Day 45");
    } else if (daysToIdentification <= 10) {
      alertLevel = "red";
      statusMessage = `⚡ URGENT: ${daysToIdentification} days left to identify — act now!`;
      urgencyActions.push("Search Deal Hunter for replacement properties in your target counties");
      urgencyActions.push("You can identify up to 3 properties (no purchase obligation until Day 180)");
    } else if (daysToIdentification <= 20) {
      alertLevel = "orange";
      statusMessage = `⚠️ ${daysToIdentification} days to identify replacement property`;
      urgencyActions.push("Begin seriously evaluating replacement properties");
      urgencyActions.push("Tip: You can identify 3 properties and only purchase one — use this flexibility");
    } else {
      alertLevel = "yellow";
      statusMessage = `${daysToIdentification} days remain in identification window`;
      urgencyActions.push("Start evaluating replacement property options using Deal Hunter");
    }
  } else if (hasIdentified && daysToExchange > 0) {
    // In exchange window, property identified
    if (daysToExchange <= 10) {
      alertLevel = "red";
      statusMessage = `🚨 ${daysToExchange} days to CLOSE replacement property!`;
      urgencyActions.push("Confirm closing date with title company — must close by Day 180");
      urgencyActions.push("Wire purchase funds through your Qualified Intermediary ONLY");
    } else if (daysToExchange <= 30) {
      alertLevel = "orange";
      statusMessage = `⚠️ ${daysToExchange} days to close replacement property`;
      urgencyActions.push("Confirm closing is scheduled and all contingencies are cleared");
    } else {
      alertLevel = "green";
      statusMessage = `✅ Property identified. ${daysToExchange} days to close`;
    }
  } else if (daysToIdentification === 0 && !hasIdentified) {
    alertLevel = "red";
    statusMessage = "❌ Identification window closed without identifying property — capital gains now due";
  } else if (daysToExchange === 0 && hasIdentified) {
    const allAcquired = exchange.identifiedProperties?.every((p) => p.isAcquired) || false;
    if (allAcquired) {
      alertLevel = "green";
      statusMessage = "✅ 1031 Exchange completed successfully";
    } else {
      alertLevel = "red";
      statusMessage = "❌ Exchange deadline passed — unacquired properties trigger capital gains";
    }
  }

  return {
    identificationDeadline,
    exchangeDeadline,
    daysToIdentification,
    daysToExchange,
    alertLevel,
    statusMessage,
    urgencyActions,
  };
}

// ---------------------------------------------------------------------------
// Note Amortization & Servicing
//
// Expert note structure for seller-financed land:
// Down: 10% | Rate: 9.9% | Term: 60 months | No balloon
// "Simple interest, monthly payments, one late fee (5% or $50, whichever is greater)"
// ---------------------------------------------------------------------------

export interface NoteAmortizationSchedule {
  paymentNumber: number;
  dueDate: Date;
  principalPayment: number;
  interestPayment: number;
  totalPayment: number;
  remainingBalance: number;
}

export function generateAmortizationSchedule(params: {
  principal: number;
  annualInterestRate: number; // e.g., 0.099 for 9.9%
  termMonths: number;
  firstPaymentDate: Date;
}): NoteAmortizationSchedule[] {
  const { principal, annualInterestRate, termMonths, firstPaymentDate } = params;
  const monthlyRate = annualInterestRate / 12;

  // Monthly payment: P * r * (1+r)^n / ((1+r)^n - 1)
  const monthlyPayment =
    (principal * monthlyRate * Math.pow(1 + monthlyRate, termMonths)) /
    (Math.pow(1 + monthlyRate, termMonths) - 1);

  const schedule: NoteAmortizationSchedule[] = [];
  let balance = principal;

  for (let i = 1; i <= termMonths; i++) {
    const interestPayment = balance * monthlyRate;
    const principalPayment = monthlyPayment - interestPayment;
    balance = Math.max(0, balance - principalPayment);

    schedule.push({
      paymentNumber: i,
      dueDate: addMonths(firstPaymentDate, i - 1),
      principalPayment: Math.round(principalPayment * 100) / 100,
      interestPayment: Math.round(interestPayment * 100) / 100,
      totalPayment: Math.round(monthlyPayment * 100) / 100,
      remainingBalance: Math.round(balance * 100) / 100,
    });
  }

  return schedule;
}

/**
 * Live-ledger payoff. Replaces the prior schedule-replay implementation
 * (which indexed generateAmortizationSchedule at paymentsReceived - 1)
 * because that branch diverged from reality the moment a borrower paid
 * early, late, partial, or curtailed principal. The acquired-notes ledger
 * carries currentBalanceCents on every row; this function consumes that
 * truth and adds per-diem interest since lastPaymentDate.
 *
 * Convention: daily rate = APR / 365 (matches routes-borrower
 * /api/borrower/payoff-quote and the prior /365 here).
 *
 * Inputs:
 *   currentBalanceCents — the live principal balance in integer cents.
 *   annualInterestRate  — APR as a decimal (e.g. 0.099 for 9.9%).
 *   lastPaymentDate     — the payment_date of the most recent posting.
 *   payoffDate          — the requested payoff date.
 */
export function calculateNotePayoff(params: {
  currentBalanceCents: number;
  annualInterestRate: number;
  lastPaymentDate: Date;
  payoffDate: Date;
}): {
  principalBalance: number;
  accruedInterest: number;
  totalPayoff: number;
  payoffDateStr: string;
} {
  // DEFECT-0100: delegates to the canonical engine instead of re-deriving the
  // per-diem here. `annualInterestRate` is a fraction (0.09 = 9%).
  const { currentBalanceCents, annualInterestRate, lastPaymentDate, payoffDate } = params;
  const quote = computePayoffQuote({
    principalBalanceCents: currentBalanceCents,
    annualRateBps: annualInterestRate * 10_000,
    accrualStartDate: lastPaymentDate,
    payoffDate,
  });
  return {
    principalBalance: quote.principalBalanceCents / 100,
    accruedInterest: quote.accruedInterestCents / 100,
    totalPayoff: quote.totalPayoffCents / 100,
    payoffDateStr: format(payoffDate, "MMMM d, yyyy"),
  };
}

// ---------------------------------------------------------------------------
// Deal P&L Calculator
//
// Expert-validated formula for land deal profitability:
// True profit accounts for ALL costs, not just purchase vs. sale price
// ---------------------------------------------------------------------------

export interface DealPnLInput {
  // Acquisition costs
  purchasePrice: number;
  closingCostsAtPurchase: number; // Title insurance, recording fees
  dueDiligenceCosts: number; // Skip trace, title search, survey
  mailingCosts: number; // Letters sent to find this deal
  travelCosts: number; // Site visits

  // Holding costs
  holdingMonths: number;
  annualTaxes: number; // Property taxes during hold
  insuranceCost: number; // If any
  lienPayoffs: number; // Any liens cleared at acquisition

  // Sale/financing costs
  salePrice: number;
  closingCostsAtSale: number;
  agentCommission: number; // If sold through agent
  marketingCosts: number; // Signs, ads for resale

  // Financing (if any debt used)
  loanAmount: number;
  interestPaid: number;

  // For owner-finance: projected future income
  isOwnerFinanced: boolean;
  downPaymentReceived?: number;
  monthlyPayment?: number;
  termMonths?: number;
  annualInterestRate?: number;
}

export function calculateDealPnL(input: DealPnLInput): {
  totalAcquisitionCost: number;
  totalHoldingCost: number;
  totalDispositionCost: number;
  netSaleProceeds: number;
  grossProfit: number;
  netProfit: number;
  roi: number; // %
  annualizedRoi: number; // %
  cashOnCash: number; // % — differs from roi exactly when the deal is financed
  holdingMonths: number;
  profitPerMonth: number;

  // For owner-finance
  ownerFinanceProjection?: {
    downPayment: number;
    totalMonthlyPayments: number;
    totalCollected: number;
    totalInterestEarned: number;
    totalProfitProjected: number;
    projectedRoi: number;
  };

  breakdown: Array<{ category: string; amount: number; type: "cost" | "income" }>;
} {
  // ── The shared figures come from ONE owner ────────────────────────────────
  //
  // Unit 114, founder ruling (picker, 2026-08-15): `bookkeeping.calculateDealPnL`
  // is canonical for grossProfit, netProfit and roi. This function used to
  // compute them itself and DISAGREED. On one deal — bought 100k with 8k of
  // closing/DD costs, sold 140k with 6k of selling costs, unleveraged, held 12
  // months — the two mounted endpoints answered:
  //
  //     grossProfit   40,000  vs  32,000
  //     roi           22.81%  vs  24.07%
  //     netProfit     26,000  vs  26,000   (the one they agreed on)
  //
  // Not rounding — different DEFINITIONS. `grossProfit` was `salePrice -
  // totalAcquisitionCost` here, i.e. already net of acquisition costs: a net
  // figure wearing a gross label. `roi` divided by cash invested rather than
  // total investment, which is the cash-on-cash question, not the ROI one.
  //
  // So the costs below are mapped into the canonical engine's expense vocabulary
  // and it answers. What stays here is what it does not compute: the holding /
  // disposition split, annualisation, the owner-finance projection and the
  // breakdown rows.
  const expenses: DealExpense[] = ([
    { category: "title", description: "Closing costs (purchase)", amount: input.closingCostsAtPurchase, date: "" },
    { category: "other", description: "Due diligence", amount: input.dueDiligenceCosts, date: "" },
    { category: "marketing", description: "Mailing", amount: input.mailingCosts, date: "" },
    { category: "other", description: "Travel", amount: input.travelCosts, date: "" },
    { category: "other", description: "Lien payoffs", amount: input.lienPayoffs, date: "" },
    { category: "carrying", description: "Property taxes (hold)", amount: (input.annualTaxes / 12) * input.holdingMonths, date: "" },
    { category: "carrying", description: "Insurance", amount: input.insuranceCost, date: "" },
    { category: "carrying", description: "Interest paid", amount: input.interestPaid, date: "" },
    { category: "title", description: "Closing costs (sale)", amount: input.closingCostsAtSale, date: "" },
    { category: "legal", description: "Agent commission", amount: input.agentCommission, date: "" },
    { category: "marketing", description: "Resale marketing", amount: input.marketingCosts, date: "" },
  ] as DealExpense[]).filter((e) => e.amount !== 0);

  // The canonical engine is date-driven; this one is month-driven. Deriving the
  // dates from holdingMonths keeps a single source for holdingDays/taxTreatment
  // instead of a second calendar convention. Epoch-anchored and UTC so the
  // result is deterministic — see shared/dates/calendar.ts for why this repo
  // does not build dates from `new Date()` in computation paths.
  const purchaseDate = new Date(Date.UTC(2000, 0, 1));
  const saleDate = new Date(Date.UTC(2000, 0, 1));
  saleDate.setUTCMonth(saleDate.getUTCMonth() + Math.max(0, Math.round(input.holdingMonths)));

  const core = bookkeepingDealPnL(
    input.purchasePrice,
    input.salePrice,
    expenses,
    purchaseDate,
    saleDate,
    input.isOwnerFinanced ? "seller_finance" : "flip",
    input.downPaymentReceived,
  );

  // ── The figures this engine adds, in integer cents ────────────────────────
  const holdingTaxes = (input.annualTaxes / 12) * input.holdingMonths;
  const totalAcquisitionCost =
    sumCents([
      input.purchasePrice,
      input.closingCostsAtPurchase,
      input.dueDiligenceCosts,
      input.mailingCosts,
      input.travelCosts,
      input.lienPayoffs,
    ]) / 100;
  const totalHoldingCost =
    sumCents([holdingTaxes, input.insuranceCost, input.interestPaid]) / 100;
  const totalDispositionCost =
    sumCents([input.closingCostsAtSale, input.agentCommission, input.marketingCosts]) / 100;
  const netSaleProceeds =
    (centsFromDecimal(input.salePrice) - centsFromDecimal(totalDispositionCost)) / 100;

  const { grossProfit, netProfit } = core;
  const roi = core.roi;
  const annualizedRoi =
    input.holdingMonths > 0 ? roi / (input.holdingMonths / 12) : roi;
  const profitPerMonth =
    input.holdingMonths > 0 ? netProfit / input.holdingMonths : 0;

  // CASH-ON-CASH IS NOT ROI. It used to be computed by an expression identical
  // to `roi` above, so the two fields could never differ — while the field's own
  // comment read "% for financed deals", which is precisely the case where they
  // must differ. Cash-on-cash asks what the money YOU actually put in returned,
  // so financing and any down payment received come out of the denominator.
  const totalInvestment =
    (centsFromDecimal(input.purchasePrice) + centsFromDecimal(core.totalCosts)) / 100;
  const cashInvested =
    (centsFromDecimal(totalInvestment) -
      centsFromDecimal(input.loanAmount) -
      centsFromDecimal(input.downPaymentReceived ?? 0)) / 100;
  const cashOnCash = cashInvested > 0 ? (netProfit / cashInvested) * 100 : 0;

  // Owner finance projection
  let ownerFinanceProjection: ReturnType<typeof calculateDealPnL>["ownerFinanceProjection"];
  if (
    input.isOwnerFinanced &&
    input.monthlyPayment &&
    input.termMonths &&
    input.downPaymentReceived !== undefined
  ) {
    const totalMonthlyPayments = (centsFromDecimal(input.monthlyPayment) * input.termMonths) / 100;
    const totalCollected =
      (centsFromDecimal(input.downPaymentReceived) + centsFromDecimal(totalMonthlyPayments)) / 100;
    // DEFECT-0109: interest is everything collected above the sale price.
    // `totalCollected` already INCLUDES the down payment, so subtracting only
    // the financed balance (salePrice − down) counted the down payment as
    // interest: $10k sale, $2k down, $9k of installments → $3k "interest"
    // instead of $1k.
    const totalInterestEarned =
      (centsFromDecimal(totalCollected) - centsFromDecimal(input.salePrice)) / 100;
    const totalProfitProjected =
      (centsFromDecimal(totalCollected) -
        centsFromDecimal(totalAcquisitionCost) -
        centsFromDecimal(totalHoldingCost)) / 100;
    const projectedRoi =
      cashInvested > 0 ? (totalProfitProjected / cashInvested) * 100 : 0;

    ownerFinanceProjection = {
      downPayment: input.downPaymentReceived,
      totalMonthlyPayments,
      totalCollected,
      totalInterestEarned,
      totalProfitProjected,
      projectedRoi: Math.round(projectedRoi * 100) / 100,
    };
  }

  const breakdown: ReturnType<typeof calculateDealPnL>["breakdown"] = [
    { category: "Purchase Price", amount: -input.purchasePrice, type: "cost" as const },
    { category: "Closing Costs (Purchase)", amount: -input.closingCostsAtPurchase, type: "cost" as const },
    { category: "Due Diligence", amount: -input.dueDiligenceCosts, type: "cost" as const },
    { category: "Direct Mail / Marketing", amount: -input.mailingCosts, type: "cost" as const },
    { category: "Property Taxes (Hold)", amount: -holdingTaxes, type: "cost" as const },
    { category: "Interest Paid", amount: -input.interestPaid, type: "cost" as const },
    { category: "Sale Price", amount: input.salePrice, type: "income" as const },
    { category: "Agent Commission", amount: -input.agentCommission, type: "cost" as const },
    { category: "Closing Costs (Sale)", amount: -input.closingCostsAtSale, type: "cost" as const },
  ].filter((item) => item.amount !== 0);

  return {
    totalAcquisitionCost,
    totalHoldingCost,
    totalDispositionCost,
    netSaleProceeds,
    grossProfit,
    netProfit,
    roi,
    annualizedRoi: Math.round(annualizedRoi * 100) / 100,
    cashOnCash: Math.round(cashOnCash * 100) / 100,
    holdingMonths: input.holdingMonths,
    profitPerMonth,
    ownerFinanceProjection,
    breakdown,
  };
}

// ---------------------------------------------------------------------------
// Schedule E / Schedule D Tax Report Generator
// Helps real estate professionals prepare for tax season
// ---------------------------------------------------------------------------

export interface TaxableTransaction {
  dealId: number;
  propertyDescription: string;
  county: string;
  state: string;
  acquiredDate: string;
  soldDate: string;
  /** `properties.purchase_price`, as recorded. */
  purchasePrice: number;
  /** `properties.sold_price`, as recorded. Never the list price. */
  salePrice: number;
  /** `deals.closing_costs`, or null when the org never recorded them. Never an
   *  assumed percentage of the purchase price. */
  closingCostsTotal: number | null;
  /** Always null: no column in this schema records capital improvements, so
   *  there is no figure to report. Previously asserted as 0. */
  improvementsAdded: number | null;
  /** purchasePrice + closingCostsTotal (when recorded). */
  adjustedBasis: number;
  /** True when closing costs were not recorded, so `adjustedBasis` omits them
   *  and `gainOrLoss` is therefore an UPPER bound, not a filing figure. */
  basisExcludesUnrecordedCosts: boolean;
  /** salePrice as recorded. Selling costs are not tracked anywhere, so none are
   *  deducted — this is the gross amount realized, not net proceeds. */
  grossSaleProceeds: number;
  gainOrLoss: number; // grossSaleProceeds - adjustedBasis
  holdingPeriodMonths: number;
  isLongTerm: boolean; // >= 12 months
  taxTreatment: "schedule_d_long" | "schedule_d_short" | "schedule_c_dealer";
}

/**
 * A closed deal that cannot be placed on a Schedule D line, and the specific
 * fields that would make it reportable.
 *
 * These are excluded from every total. A tax report that silently substitutes a
 * plausible number for a missing one produces a filing figure nobody can trace
 * back to a source, which is the failure mode this whole return shape exists to
 * prevent.
 */
export interface UnreportableTransaction {
  dealId: number;
  propertyDescription: string;
  missing: string[];
}

/** A `numeric` column as a number, or null when absent/blank/unparseable. */
function recordedAmount(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export async function generateTaxReport(
  organizationId: number,
  taxYear: number
): Promise<{
  shortTermGains: number;
  longTermGains: number;
  /**
   * Always null. Dealer-vs-investor is a professional classification with a
   * facts-and-circumstances test, made by the filer's CPA — not by RangeMeridian, and
   * not by counting rows. This previously returned a hardcoded 0, which reads
   * as "we checked and there is none" rather than "we do not make this call."
   */
  dealerIncome: null;
  totalTaxableGain: number;
  transactions: TaxableTransaction[];
  /** Closed deals excluded from every total above, each naming what it lacks. */
  unreportableTransactions: UnreportableTransaction[];
  summaryNarrative: string;
  recommendedTaxActions: string[];
}> {
  const yearStart = new Date(taxYear, 0, 1);
  const yearEnd = new Date(taxYear, 11, 31);

  // deals uses closingDate (timestamp), not a closedDate string column.
  const closedDeals = await db
    .select()
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, organizationId),
        eq(deals.status, "closed"),
        gte(deals.closingDate, yearStart)
      )
    );

  const inYear = closedDeals.filter((d) => {
    const closedDate = new Date(d.closingDate || "");
    return closedDate <= yearEnd;
  });
  // The sold price is the property's, so its purchase deal reads it too. Where
  // a sale deal has closed, that deal is the sale, in its own year: once.
  const otherParcels = inYear.filter((d) => d.type !== "disposition" && d.propertyId).map((d) => d.propertyId);
  const saleDeals = otherParcels.length === 0 ? [] : await db
    .select()
    .from(deals)
    .where(and(eq(deals.organizationId, organizationId), eq(deals.status, "closed"), eq(deals.type, "disposition"), inArray(deals.propertyId, otherParcels)));
  const hasSaleDeal = new Set(saleDeals.filter((d) => d.type === "disposition").map((d) => d.propertyId));
  const filteredDeals = inYear.filter((d) => d.type === "disposition" || !hasSaleDeal.has(d.propertyId));

  let shortTermGains = 0;
  let longTermGains = 0;
  const transactions: TaxableTransaction[] = [];
  const unreportableTransactions: UnreportableTransaction[] = [];
  let anyBasisIncomplete = false;

  for (const deal of filteredDeals) {
    // purchasePrice/soldPrice/purchaseDate live on the related property, not
    // the deal row. Fetch the property for these financial figures.
    const dealProperty = await db.query.properties.findFirst({
      where: eq(properties.id, deal.propertyId),
    });
    const propertyDescription = `Land - ${dealProperty?.address || dealProperty?.apn || `deal ${deal.id}`}`;

    // ── EVERY FIGURE BELOW IS READ, OR THE TRANSACTION IS NOT REPORTED ──────
    // This loop previously manufactured all four of the numbers that determine
    // a Schedule D line, and each real column it needed already existed:
    //
    //   salePrice         = properties.list_price      — the ASKING price, on a
    //                                                    CLOSED deal, while
    //                                                    properties.sold_price
    //                                                    holds the real one.
    //   adjustedBasis     = purchasePrice * 1.03       — closing costs invented
    //                                                    at 3%, while
    //                                                    deals.closing_costs
    //                                                    exists.
    //   grossSaleProceeds = salePrice * 0.96           — selling costs invented
    //                                                    at 4%; nothing records
    //                                                    them.
    //   improvementsAdded = 0                          — asserted as none.
    //   acquired          = purchaseDate || offerDate || createdAt || yearStart
    //                                                  — the ROW CREATION date
    //                                                    deciding short vs long
    //                                                    term, i.e. the rate.
    //
    // `parseFloat(x || "0")` compounded it: a property with no recorded
    // purchase price got a cost basis of zero, making the entire sale price a
    // taxable gain — the single most expensive possible wrong answer, produced
    // silently. A missing figure now excludes the deal from every total and
    // names itself. This is a Schedule D input; no number beats a plausible one.
    const missing: string[] = [];

    const purchasePrice = recordedAmount(dealProperty?.purchasePrice);
    if (purchasePrice === null) missing.push("property.purchasePrice (cost basis)");

    const salePrice = recordedAmount(dealProperty?.soldPrice);
    if (salePrice === null) missing.push("property.soldPrice (amount realized)");

    const acquired = dealProperty?.purchaseDate ?? null;
    if (acquired === null) missing.push("property.purchaseDate (holding period start)");

    const sold = dealProperty?.soldDate ?? deal.closingDate ?? null;
    if (sold === null) missing.push("property.soldDate or deal.closingDate (disposition date)");

    if (purchasePrice === null || salePrice === null || acquired === null || sold === null) {
      unreportableTransactions.push({ dealId: deal.id, propertyDescription, missing });
      continue;
    }

    const holdingMonths = Math.max(
      0,
      Math.floor((sold.getTime() - acquired.getTime()) / (30 * 24 * 60 * 60 * 1000))
    );
    const isLongTerm = holdingMonths >= 12;

    // Recorded, or absent. Absent means the basis omits them and the gain is an
    // upper bound — stated in the row and in the narrative, not smoothed over.
    const closingCostsTotal = recordedAmount(deal.closingCosts);
    const basisExcludesUnrecordedCosts = closingCostsTotal === null;
    if (basisExcludesUnrecordedCosts) anyBasisIncomplete = true;

    const adjustedBasis = purchasePrice + (closingCostsTotal ?? 0);
    const grossSaleProceeds = salePrice;
    const gainOrLoss = grossSaleProceeds - adjustedBasis;

    if (isLongTerm) {
      longTermGains += gainOrLoss;
    } else {
      shortTermGains += gainOrLoss;
    }

    transactions.push({
      dealId: deal.id,
      propertyDescription,
      county: dealProperty?.county || "",
      state: dealProperty?.state || "",
      acquiredDate: format(acquired, "MM/dd/yyyy"),
      soldDate: format(sold, "MM/dd/yyyy"),
      purchasePrice,
      salePrice,
      closingCostsTotal,
      improvementsAdded: null,
      adjustedBasis,
      basisExcludesUnrecordedCosts,
      grossSaleProceeds,
      gainOrLoss,
      holdingPeriodMonths: holdingMonths,
      isLongTerm,
      taxTreatment: isLongTerm ? "schedule_d_long" : "schedule_d_short",
    });
  }

  const totalTaxableGain = shortTermGains + longTermGains;

  const recommendedTaxActions: string[] = [];
  if (shortTermGains > 10000) {
    recommendedTaxActions.push("Consider holding future acquisitions 12+ months before selling to achieve long-term capital gains rates");
  }
  if (totalTaxableGain > 50000) {
    recommendedTaxActions.push("Evaluate 1031 exchange for current open transactions to defer capital gains");
    recommendedTaxActions.push("Consult a CPA who specializes in real estate to review dealer vs. investor classification");
  }
  if (filteredDeals.length > 10) {
    recommendedTaxActions.push("High transaction volume may trigger IRS 'dealer' classification — discuss with your CPA immediately");
  }

  // The narrative states the report's own coverage. A summary that reports a
  // total without saying how many closed deals were left out of it is a
  // different claim from the one the numbers support.
  const coverageLines: string[] = [];
  if (unreportableTransactions.length > 0) {
    coverageLines.push(
      "",
      `EXCLUDED: ${unreportableTransactions.length} of ${filteredDeals.length} closed deal(s) are not in the totals above,`,
      "because a figure a Schedule D line requires was never recorded. See",
      "`unreportableTransactions` for the specific missing field on each. These",
      "are omissions, not zeroes — the totals above are incomplete by that many",
      "transactions.",
    );
  }
  if (anyBasisIncomplete) {
    coverageLines.push(
      "",
      "BASIS INCOMPLETE: one or more transactions have no recorded closing costs,",
      "so their cost basis omits them. Gains for those rows are an UPPER bound.",
      "Rows carrying this are flagged `basisExcludesUnrecordedCosts`.",
    );
  }
  coverageLines.push(
    "",
    "NOT DEDUCTED: selling costs are not tracked in RangeMeridian, so `grossSaleProceeds`",
    "is the gross amount realized. Capital improvements are not tracked either and",
    "are reported as null rather than zero.",
  );

  const summaryNarrative = `
Tax Year ${taxYear} Land Investing Summary for Organization ${organizationId}:
  - Closed transactions reported: ${transactions.length} of ${filteredDeals.length}
  - Short-term capital gains (held < 12 mo): $${shortTermGains.toLocaleString()}
  - Long-term capital gains (held 12+ mo): $${longTermGains.toLocaleString()}
  - Total net gain/loss: $${totalTaxableGain.toLocaleString()}
${coverageLines.join("\n")}

IMPORTANT: This is a worksheet assembled from figures recorded in RangeMeridian, not a
tax return and not tax advice. Every amount above traces to a column a user
filled in; RangeMeridian does not estimate, impute or infer any of them. Dealer-vs-
investor classification is a facts-and-circumstances determination made by your
CPA — RangeMeridian does not make it, which is why \`dealerIncome\` is null rather than 0.
Consult a licensed CPA or tax professional before filing.
  `.trim();

  return {
    shortTermGains,
    longTermGains,
    dealerIncome: null,
    totalTaxableGain,
    transactions,
    unreportableTransactions,
    summaryNarrative,
    recommendedTaxActions,
  };
}

export default {
  computeExchange1031Status,
  generateAmortizationSchedule,
  calculateNotePayoff,
  calculateDealPnL,
  generateTaxReport,
};
