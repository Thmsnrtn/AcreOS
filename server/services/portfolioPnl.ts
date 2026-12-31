/**
 * T46 — Portfolio P&L Dashboard Service
 *
 * The CFO view: unified profit & loss across the entire land investing business.
 *
 * Aggregates:
 *   - Total acquisition costs (closed deals)
 *   - Total sales proceeds (wholesale exits)
 *   - Total interest income (seller-financed notes)
 *   - Assignment fees (contracts assigned to a buyer)
 *   - Rehab, holding, closing and selling costs
 *   - Net profit by year and month
 *   - Cash-on-cash return and annualized IRR
 *   - Pipeline value at each stage
 *
 * Uses deals, notesReceivable, payments, and properties tables.
 */

import { db } from "../db";
import { deals, notes, payments, properties } from "@shared/schema";
import { countedPayment } from "../storage/countedPayments";
import { and, count, eq, gte, inArray, lt, lte, sql, sum } from "drizzle-orm";
import { centsFromDecimal } from "@shared/finance/cents";

import { ACTIVE_DEAL_STATUSES, CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { liveNote } from "../storage/liveNotes";
import { openNote } from "../storage/openNotes";
import { readAssignmentFees } from "../storage/assignmentFees";
import { liveProperty } from "../storage/liveBook";
import { readRehabCosts } from "../storage/rehabCosts";
import { recordedCents } from "@shared/outcomes/customerOutcome";
import { saleProfit, type RehabCosts } from "@shared/outcomes/saleProfit";
import { dayIn, dayStartsAt, recordedDay } from "@shared/dates/periods";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
export interface PnlPeriod {
  label: string; // "2025-Q3" or "2025-09"
  acquisitionCost: number;
  saleProceeds: number;
  interestIncome: number;
  assignmentFees: number;
  otherIncome: number;
  /** Rehab, holding, closing and selling costs. */
  otherCosts: number;
  totalRevenue: number;
  /** Revenue less the purchases, before `otherCosts`. */
  grossProfit: number;
  netProfit: number;
  grossMargin: number; // 0–1
  dealsAcquired: number;
  dealsSold: number;
}

export interface PortfolioPnlReport {
  orgId: number;
  periods: PnlPeriod[];
  totals: {
    acquisitionCost: number;
    saleProceeds: number;
    interestIncome: number;
    /** Fees on contracts assigned to a buyer, in the period the deal closed. In revenue and net profit. */
    assignmentFees: number;
    /** Rehab, holding, closing and selling costs. Taken off net profit, not gross profit. */
    otherCosts: number;
    totalRevenue: number;
    netProfit: number;
    // Both returns measure money put into land. An assigned contract took none,
    // so its fee is in neither.
    cocReturn: number; // ((netProfit - assignmentFees) / (acquisitionCost + otherCosts))
    irr: number | null; // annualized IRR estimate
  };
  rehabs: {
    /** Sold projects in this report with a cost nobody recorded, so net profit is before it. */
    soldWithCostsMissing: number;
    /** Those costs, in words. */
    missing: string[];
    /** Recorded on projects with no closed sale deal, in dollars, whatever the year. In no figure above. */
    notCountedYet: number;
  };
  /** Closed deals whose contract was assigned to a buyer: each one a fee, not a purchase or a sale. */
  dealsAssigned: number;
  /** Closed deals left out as the other half of an assigned trade, so its money is counted once. */
  dealsCountedAsFee: number;
  pipeline: {
    stage: string;
    count: number;
    totalValue: number;
  }[];
  notesReceivable: {
    outstanding: number;
    monthlyIncome: number;
    avgRate: number;
    count: number;
  };
  generatedAt: string;
}

/** `day` is the organization's own calendar day, `YYYY-MM-DD`. */
function periodLabel(day: string, granularity: "monthly" | "quarterly"): string {
  return granularity === "quarterly" ? `${day.slice(0, 4)}-Q${Math.ceil(Number(day.slice(5, 7)) / 3)}` : day.slice(0, 7);
}

/**
 * Annualised IRR over DATED cash flows (XIRR), or null (DEFECT-0108).
 *
 * The previous version discounted by array index — every flow one "period"
 * after the one before, with no dates — so a sale that closed a week after
 * its purchase and one that closed after five years produced the same
 * "annualised" number. It also mixed interest receipts into the same undated
 * sequence. Null when there are fewer than two flows, when the flows do not
 * change sign (no investment/return pair), or when the solver does not
 * converge: an IRR the data cannot support is not reported.
 */
function xirr(flows: Array<{ amount: number; at: Date }>): number | null {
  if (flows.length < 2) return null;
  if (!flows.some((f) => f.amount < 0) || !flows.some((f) => f.amount > 0)) return null;
  const t0 = Math.min(...flows.map((f) => f.at.getTime()));
  const years = flows.map((f) => (f.at.getTime() - t0) / (365 * 86_400_000));
  let rate = 0.1;
  for (let iter = 0; iter < 200; iter++) {
    let npv = 0;
    let dnpv = 0;
    for (let i = 0; i < flows.length; i++) {
      const d = Math.pow(1 + rate, years[i]);
      npv += flows[i].amount / d;
      dnpv -= (years[i] * flows[i].amount) / (d * (1 + rate));
    }
    if (dnpv === 0 || !Number.isFinite(dnpv)) return null;
    const next = rate - npv / dnpv;
    if (!Number.isFinite(next) || next <= -0.9999) return null;
    if (Math.abs(next - rate) < 1e-7) return next;
    rate = next;
  }
  return null;
}

/**
 * When a rehab project's costs count. A line's spend has no date, so the whole
 * project (its closing costs on the purchase included) comes off on the day its
 * sale deal closed. A parcel sold twice counts it on the later sale. A project
 * with no closed sale deal is in no period, and is added up on its own.
 */
async function rehabCostsBySale(orgId: number, priceNotCounted: ReadonlySet<number>) {
  const all = await readRehabCosts(orgId);
  if (all.size === 0) return { rehabs: all, onSale: new Map<number, RehabCosts & { buyClosingCents: number | null }>(), notCountedCents: 0 };
  const live = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), inArray(properties.id, [...all.keys()]), liveProperty()));
  const rehabs = new Map(live.flatMap((p) => { const r = all.get(p.id); return r ? [[p.id, r] as const] : []; }));
  const closed = rehabs.size === 0 ? [] : await db
    .select({ id: deals.id, propertyId: deals.propertyId, type: deals.type, price: sql<string | null>`coalesce(${deals.acceptedAmount}, ${deals.offerAmount})`, closingCosts: deals.closingCosts, closedAt: deals.closingDate })
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), inArray(deals.propertyId, [...rehabs.keys()]), inArray(deals.status, [...CLOSED_DEAL_STATUSES])));
  const counted = closed.filter((d) => !priceNotCounted.has(d.id));

  const onSale = new Map<number, RehabCosts & { buyClosingCents: number | null }>();
  let notCountedCents = 0;
  for (const [propertyId, rehab] of rehabs) {
    const sale = counted
      .filter((d) => d.propertyId === propertyId && d.type === "disposition" && d.closedAt && centsFromDecimal(d.price) > 0)
      .sort((a, b) => b.closedAt!.getTime() - a.closedAt!.getTime() || b.id - a.id)[0];
    if (!sale) { notCountedCents += projectCents(rehab); continue; }
    const buyClosingCents = counted
      .filter((d) => d.propertyId === propertyId && d.type === "acquisition")
      .map((d) => recordedCents(d.closingCosts))
      .find((cents) => cents !== null) ?? null;
    onSale.set(sale.id, { ...rehab, buyClosingCents });
  }
  return { rehabs, onSale, notCountedCents };
}

/** Everything written down on a rehab project except the purchase price, which is on the purchase deal. */
const projectCents = (r: RehabCosts): number =>
  r.rehabSpentCents + r.holdingEntriesTotalCents + (r.purchaseClosingCents ?? 0) + (r.sellingCostsCents ?? 0);

export async function getPortfolioPnl(
  orgId: number,
  /** The first and last day counted, `YYYY-MM-DD`, on the organization's own calendar. */
  fromDay: string,
  toDay: string,
  granularity: "monthly" | "quarterly" = "quarterly"
): Promise<PortfolioPnlReport> {
  const timeZone = await resolveOrgTimeZone(orgId);
  const startsAt = dayStartsAt(fromDay, timeZone);
  const dayAfter = new Date(Date.parse(toDay) + 86_400_000).toISOString().slice(0, 10);
  const endsBefore = dayStartsAt(dayAfter, timeZone);

  // Closed deals. `deals.type` says which side of the trade each one is
  // (DEFECT-0108): an ACQUISITION is money out at its agreed price, a
  // DISPOSITION is money in. This used to read every closed deal as both —
  // `offerAmount` as the purchase and `acceptedAmount` as the sale of the SAME
  // deal — so an acquisition's agreed price was counted as sale proceeds.
  const datedDeals = await db
    .select({
      id: deals.id,
      propertyId: deals.propertyId,
      type: deals.type,
      offerAmount: deals.offerAmount,
      acceptedAmount: deals.acceptedAmount,
      closingCosts: deals.closingCosts,
      closedAt: deals.closingDate,
      status: deals.status,
    })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, orgId),
        inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
        // Wide by a day each side: a picked closing date is stored at UTC
        // midnight, so the day it names is settled below.
        gte(deals.closingDate, new Date(Date.parse(fromDay) - 86_400_000)),
        lte(deals.closingDate, new Date(Date.parse(dayAfter) + 86_400_000))
      )
    );
  const closedDeals = datedDeals.flatMap((d) => {
    if (!d.closedAt) return [];
    const day = recordedDay(d.closedAt, timeZone);
    return day >= fromDay && day <= toDay ? [{ ...d, closedAt: d.closedAt, day }] : [];
  });

  // A contract assigned to a buyer closes, but the organization never paid its
  // price: counting it charged a wholesaler for land they did not buy. What it
  // earned is the fee.
  const { earned, otherHalves, priceNotCounted } = await readAssignmentFees(orgId, timeZone);
  const feesInPeriod = earned.flatMap((f) => (f.day !== null && f.day >= fromDay && f.day <= toDay ? [{ ...f, day: f.day }] : []));

  const { rehabs, onSale, notCountedCents } = await rehabCostsBySale(orgId, priceNotCounted);

  // Interest income from note payments
  const notePayments = await db
    .select({
      amount: payments.amount,
      interestPortion: payments.interestAmount,
      principalPortion: payments.principalAmount,
      paidAt: payments.paymentDate,
    })
    .from(payments)
    .where(
      and(
        eq(payments.organizationId, orgId),
        countedPayment(),
        gte(payments.paymentDate, startsAt),
        lt(payments.paymentDate, endsBefore)
      )
    );

  // Group by period
  const periodMap = new Map<string, PnlPeriod>();

  const ensurePeriod = (label: string): PnlPeriod => {
    if (!periodMap.has(label)) {
      periodMap.set(label, {
        label,
        acquisitionCost: 0,
        saleProceeds: 0,
        interestIncome: 0,
        assignmentFees: 0,
        otherIncome: 0,
        otherCosts: 0,
        totalRevenue: 0,
        grossProfit: 0,
        netProfit: 0,
        grossMargin: 0,
        dealsAcquired: 0,
        dealsSold: 0,
      });
    }
    return periodMap.get(label)!;
  };

  // W3.3: all money accumulates in INTEGER CENTS; the period/report fields
  // convert to dollars exactly once after the loops. The old float `+=`
  // drifted across periods (and the IRR cash-flow series inherited it).
  const cashFlows: Array<{ amount: number; at: Date }> = [];
  let totalAcquisitionCents = 0;
  let totalSaleCents = 0;
  let totalOtherCostCents = 0;
  let soldWithCostsMissing = 0;
  const missing = new Set<string>();

  for (const deal of closedDeals) {
    if (priceNotCounted.has(deal.id)) continue;
    const date = new Date(deal.closedAt);
    const label = periodLabel(deal.day, granularity);
    const period = ensurePeriod(label);
    // The agreed price is `acceptedAmount`; a closed deal without one falls
    // back to the recorded offer (both are figures on the deal record).
    const priceCents = centsFromDecimal(deal.acceptedAmount ?? deal.offerAmount);
    if (priceCents <= 0) continue;

    if (deal.type === "acquisition") {
      period.acquisitionCost += priceCents;
      period.dealsAcquired++;
      totalAcquisitionCents += priceCents;
      cashFlows.push({ amount: -priceCents / 100, at: date });
    } else if (deal.type === "disposition") {
      period.saleProceeds += priceCents;
      period.dealsSold++;
      totalSaleCents += priceCents;
      cashFlows.push({ amount: priceCents / 100, at: date });
    } else {
      continue;
    }

    // Closing costs count on the day the deal closed, unless the parcel's rehab
    // project recorded the same money: that comes off with the project.
    const rehab = rehabs.get(deal.propertyId);
    const onProject = deal.type === "acquisition" ? rehab?.purchaseClosingCents : rehab?.sellingCostsCents;
    const closingCents = (onProject ?? null) === null ? (recordedCents(deal.closingCosts) ?? 0) : 0;
    const project = onSale.get(deal.id);
    const costCents = closingCents + (project ? projectCents(project) : 0);
    if (project) {
      const notRecorded = saleProfit({
        salePriceCents: priceCents,
        purchasePriceCents: 0,
        buyClosingCents: project.buyClosingCents,
        sellClosingCents: null,
        rehab: project,
      }).missing;
      if (notRecorded.length > 0) soldWithCostsMissing++;
      for (const what of notRecorded) missing.add(what);
    }
    if (costCents === 0) continue;
    period.otherCosts += costCents;
    totalOtherCostCents += costCents;
    cashFlows.push({ amount: -costCents / 100, at: date });
  }

  let totalFeeCents = 0;
  for (const fee of feesInPeriod) {
    ensurePeriod(periodLabel(fee.day, granularity)).assignmentFees += fee.feeCents;
    totalFeeCents += fee.feeCents;
  }

  let totalInterestCents = 0;
  for (const payment of notePayments) {
    if (!payment.paidAt) continue;
    const date = new Date(payment.paidAt);
    const label = periodLabel(dayIn(date, timeZone), granularity);
    const period = ensurePeriod(label);

    // Interest is the INTEREST portion. `?? payment.amount` counted a whole
    // payment — principal included — as interest income whenever the split
    // was missing (the column is NOT NULL, so a missing split is a data
    // problem to surface, not to paper over).
    if (payment.interestPortion == null) continue;
    const interestCents = centsFromDecimal(payment.interestPortion);
    period.interestIncome += interestCents;
    totalInterestCents += interestCents;
    cashFlows.push({ amount: interestCents / 100, at: date });
  }

  // Compute period totals — converting the accumulated cents to dollars.
  for (const period of periodMap.values()) {
    const revenueCents = period.saleProceeds + period.interestIncome + period.assignmentFees + period.otherIncome;
    const profitCents = revenueCents - period.acquisitionCost;
    period.grossMargin = revenueCents > 0 ? profitCents / revenueCents : 0;
    period.acquisitionCost = period.acquisitionCost / 100;
    period.saleProceeds = period.saleProceeds / 100;
    period.interestIncome = period.interestIncome / 100;
    period.assignmentFees = period.assignmentFees / 100;
    period.otherIncome = period.otherIncome / 100;
    period.netProfit = (profitCents - period.otherCosts) / 100;
    period.otherCosts = period.otherCosts / 100;
    period.totalRevenue = revenueCents / 100;
    period.grossProfit = profitCents / 100;
  }
  const totalAcquisition = totalAcquisitionCents / 100;
  const totalSale = totalSaleCents / 100;
  const totalInterest = totalInterestCents / 100;
  const totalFees = totalFeeCents / 100;
  const totalRevenue = (totalSaleCents + totalInterestCents + totalFeeCents) / 100;

  // Notes receivable summary
  const [noteSummary] = await db
    .select({
      outstanding: sum(notes.currentBalance),
      monthlyIncome: sum(notes.monthlyPayment),
      avgRate: sql<number>`avg(interest_rate)`,
      noteCount: count(),
    })
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), openNote(), liveNote()));

  // Pipeline by stage
  const pipelineRows = await db
    .select({
      stage: deals.status,
      dealCount: count(),
      totalValue: sum(deals.offerAmount),
    })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, orgId),
        // `lost` is not a deal status; the terminals are `closed` and
        // `cancelled`. Derived so the open-pipeline breakdown cannot drift
        // from the vocabulary again.
        inArray(deals.status, ACTIVE_DEAL_STATUSES)
      )
    )
    .groupBy(deals.status);

  const otherCosts = totalOtherCostCents / 100;
  const netProfit = (totalSaleCents + totalInterestCents + totalFeeCents - totalAcquisitionCents - totalOtherCostCents) / 100;
  const cocReturn = totalAcquisition > 0 ? (netProfit - totalFees) / (totalAcquisition + otherCosts) : 0;
  const irr = xirr(cashFlows);

  return {
    orgId,
    periods: [...periodMap.values()].sort((a, b) => a.label.localeCompare(b.label)),
    totals: {
      acquisitionCost: totalAcquisition,
      saleProceeds: totalSale,
      interestIncome: totalInterest,
      assignmentFees: totalFees,
      otherCosts,
      totalRevenue,
      netProfit,
      cocReturn,
      irr,
    },
    rehabs: { soldWithCostsMissing, missing: [...missing], notCountedYet: notCountedCents / 100 },
    dealsAssigned: feesInPeriod.length,
    dealsCountedAsFee: closedDeals.filter((d) => otherHalves.has(d.id)).length,
    pipeline: pipelineRows.map(r => ({
      stage: r.stage ?? "unknown",
      count: Number(r.dealCount),
      totalValue: Number(r.totalValue ?? 0),
    })),
    notesReceivable: {
      outstanding: Number(noteSummary?.outstanding ?? 0),
      monthlyIncome: Number(noteSummary?.monthlyIncome ?? 0),
      avgRate: Number(noteSummary?.avgRate ?? 0),
      count: Number(noteSummary?.noteCount ?? 0),
    },
    generatedAt: clock.now().toISOString(),
  };
}
