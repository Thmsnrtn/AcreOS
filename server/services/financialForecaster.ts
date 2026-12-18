/**
 * Financial Forecaster — Sovereign Company Protocol v5
 *
 * Answers the CEO's most pressing question: "When will I hit $X MRR?"
 * Provides forward-looking projections with confidence bands,
 * runway calculations, and unit economics.
 *
 * NOT a replacement for an accountant — this is for quick pulse checks.
 */

import { db } from "../db";
import { organizations, payments, subscriptionEvents, mrrSnapshots } from "@shared/schema";
import { sql, gte, count, sum, desc, eq, and } from "drizzle-orm";
import { monthlyRevenueCentsFor } from "@shared/billing/tier-pricing";
import { SUBSCRIPTION_EVENT } from "@shared/billing/subscriptionEventVocabulary";
import { estimateMonthlyInfraUsd } from "./costModel";
import { clock } from "../utils/clock";

// A paying org is a priced tier AND an active subscription — the rule
// unitEconomics uses per org (DEFECT-0133). The tier alone counted trialing,
// past-due and cancelled orgs as revenue and as paying customers. For past
// months this is current state projected backwards, as the MRR history
// comment below already says; mrr_snapshots is the real history.
const payingOrg = () =>
  sql`${organizations.subscriptionTier} IS NOT NULL AND ${organizations.subscriptionTier} != 'free' AND ${organizations.subscriptionTier} != '' AND ${organizations.subscriptionStatus} = 'active'`;

/** Months of real MRR history (mrr_snapshots) a growth rate needs: two month-over-month changes. */
export const MIN_HISTORY_MONTHS_FOR_TREND = 3;

export interface MRRProjection {
  currentMRR: number;
  /** Mean month-over-month growth over REAL history; null until there is enough of it. */
  growthRatePct: number | null;
  /** Where the history came from — recorded snapshots only, never reconstructed. */
  historyBasis: "mrr_snapshots";
  /** The months of recorded MRR the trend was read from (latest snapshot in each month). */
  history: Array<{ month: string; mrr: number }>;
  /** Why there is no trend, when there is none. Null when growthRatePct is measured. */
  trendUnavailableReason: string | null;
  projections: Array<{
    month: string;                // "2026-04"
    projected: number;            // dollars
    low: number;                  // 90% confidence lower bound
    high: number;                 // 90% confidence upper bound
  }>;
  milestones: Array<{
    target: number;               // $5000, $10000, etc.
    estimatedDate: string | null; // "June 2026"; null if declining or not measured
    confidence: string;           // "high" | "medium" | "low" | "not measured"
  }>;
}

export interface RunwayResult {
  /** Null when AI spend could not be read: a burn without it is understated, not measured. */
  monthlyBurn: number | null;
  monthlyRevenue: number;
  netBurn: number | null;         // burn - revenue (negative = profitable); null = not measured
  isProfitable: boolean | null;   // null = not measured
  runwayMonths: number | null;    // null if profitable or no burn data
  recommendation: string;
}

export interface UnitEconomics {
  avgRevenuePerCustomer: number;  // ARPU
  totalCustomers: number;
  /** Null when no churn was observed: a lifetime cannot be estimated from zero exits. */
  customerLifetimeMonths: number | null;
  estimatedLTV: number | null;
  monthlyChurnRate: number;
  summary: string;
}

/**
 * Project MRR forward 6 months with confidence intervals.
 */
export async function projectMRR(): Promise<MRRProjection> {
  const now = clock.now();

  // CURRENT MRR: paid orgs as they are now, priced through tier-pricing (the
  // canonical source), or the fresh weekly snapshot (W4.5) when one exists —
  // it reflects actual billing state, not tier inference.
  const paidOrgs = await db.select({
    subscriptionTier: organizations.subscriptionTier,
  })
    .from(organizations)
    .where(payingOrg());
  let currentMRR = Math.round(
    paidOrgs.reduce((cents, o) => cents + monthlyRevenueCentsFor(o.subscriptionTier), 0) / 100,
  );

  // HISTORY: recorded mrr_snapshots only — the latest snapshot in each of the
  // last six calendar months, and a month with none is simply absent. The
  // history used to be today's paying orgs projected backwards by createdAt,
  // which can only ever rise, so every trend, confidence band and milestone
  // date read off it was manufactured (it never saw a churned customer).
  const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  let snapshots: Array<{ capturedAt: Date; mrrCents: number }> = [];
  try {
    snapshots = await db
      .select({ capturedAt: mrrSnapshots.capturedAt, mrrCents: mrrSnapshots.mrrCents })
      .from(mrrSnapshots)
      .where(gte(mrrSnapshots.capturedAt, sixMonthsAgo))
      .orderBy(desc(mrrSnapshots.capturedAt));
  } catch {
    // Snapshot table unavailable — no history, so no trend (said below).
  }
  const latestByMonth = new Map<string, { at: number; mrr: number }>();
  for (const snap of snapshots) {
    const at = new Date(snap.capturedAt);
    const month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`;
    const seen = latestByMonth.get(month);
    if (!seen || at.getTime() > seen.at) latestByMonth.set(month, { at: at.getTime(), mrr: Math.round(snap.mrrCents / 100) });
  }
  const monthlyData = [...latestByMonth.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({ month, mrr: v.mrr }));

  const newest = snapshots[0];
  if (newest && clock.nowMs() - new Date(newest.capturedAt).getTime() < 14 * 24 * 60 * 60 * 1000) {
    currentMRR = Math.round(newest.mrrCents / 100);
  }

  // Growth rates between consecutive RECORDED months only.
  const growthRates: number[] = [];
  for (let i = 1; i < monthlyData.length; i++) {
    const prev = monthlyData[i - 1].mrr;
    const curr = monthlyData[i].mrr;
    if (prev > 0) {
      growthRates.push((curr - prev) / prev);
    }
  }

  // Not enough real history: no trend, no bands, no milestone dates. The old
  // fallback invented a "30% variance" when it had one rate or none.
  if (growthRates.length < MIN_HISTORY_MONTHS_FOR_TREND - 1) {
    const reason =
      `Not measured: a trend needs ${MIN_HISTORY_MONTHS_FOR_TREND} months of recorded MRR snapshots ` +
      `with MRR above zero; ${monthlyData.length} month${monthlyData.length === 1 ? "" : "s"} recorded.`;
    return {
      currentMRR,
      growthRatePct: null,
      historyBasis: "mrr_snapshots",
      history: monthlyData,
      trendUnavailableReason: reason,
      projections: [],
      milestones: [5000, 10000, 25000, 50000, 100000]
        .filter((target) => currentMRR < target)
        .map((target) => ({ target, estimatedDate: null, confidence: "not measured" })),
    };
  }

  // Average growth rate and standard deviation
  const avgGrowthRate = growthRates.length > 0
    ? growthRates.reduce((a, b) => a + b, 0) / growthRates.length
    : 0;
  const growthStdDev = Math.sqrt(
    growthRates.reduce((sum, r) => sum + Math.pow(r - avgGrowthRate, 2), 0) / (growthRates.length - 1),
  );

  // Project forward 6 months
  const projections: MRRProjection["projections"] = [];
  let projectedMRR = currentMRR;

  for (let i = 1; i <= 6; i++) {
    const futureDate = new Date(now.getFullYear(), now.getMonth() + i, 1);
    const monthStr = futureDate.toLocaleString("en-US", { month: "short", year: "numeric" });

    projectedMRR *= (1 + avgGrowthRate);
    const low = currentMRR * Math.pow(1 + avgGrowthRate - 1.645 * growthStdDev, i);
    const high = currentMRR * Math.pow(1 + avgGrowthRate + 1.645 * growthStdDev, i);

    projections.push({
      month: monthStr,
      projected: Math.round(projectedMRR),
      low: Math.max(0, Math.round(low)),
      high: Math.round(high),
    });
  }

  // Calculate milestone dates
  const targets = [5000, 10000, 25000, 50000, 100000];
  const milestones: MRRProjection["milestones"] = [];

  for (const target of targets) {
    if (currentMRR >= target) continue; // Already passed this milestone
    if (avgGrowthRate <= 0) {
      milestones.push({ target, estimatedDate: null, confidence: "low" });
      continue;
    }

    // Months to reach target: log(target/current) / log(1+growth)
    const monthsNeeded = Math.log(target / currentMRR) / Math.log(1 + avgGrowthRate);
    const targetDate = new Date(now.getFullYear(), now.getMonth() + Math.ceil(monthsNeeded), 1);
    const dateStr = targetDate.toLocaleString("en-US", { month: "long", year: "numeric" });

    const confidence = growthStdDev / Math.abs(avgGrowthRate) < 0.5 ? "high"
      : growthStdDev / Math.abs(avgGrowthRate) < 1 ? "medium" : "low";

    milestones.push({ target, estimatedDate: dateStr, confidence });
  }

  return {
    currentMRR,
    growthRatePct: Math.round(avgGrowthRate * 1000) / 10,
    historyBasis: "mrr_snapshots",
    history: monthlyData,
    trendUnavailableReason: null,
    projections,
    milestones,
  };
}

/**
 * Calculate runway based on burn rate and revenue.
 */
export async function calculateRunway(): Promise<RunwayResult> {
  // Get current MRR
  const projection = await projectMRR();
  const monthlyRevenue = projection.currentMRR;

  // AI spend: trailing 7 days annualised to a month, via the ledger resolver.
  const { resolveAgentData } = await import("./agentDataResolvers");
  // An unreadable ledger is NOT zero AI spend: it used to fall through as 0,
  // understating burn and overstating runway. Not measured is said instead.
  const ledgerData = await resolveAgentData("ledger_finance").catch(() => null);
  // The resolver serves dollars as a fixed-2 string, and null when unread.
  const rawAiSpend = (ledgerData as { aiSpend7dDollars?: unknown } | null)?.aiSpend7dDollars;
  const parsedAiSpend =
    typeof rawAiSpend === "number" || (typeof rawAiSpend === "string" && rawAiSpend.trim() !== "")
      ? Number(rawAiSpend)
      : NaN;
  const aiSpendWeekly = Number.isFinite(parsedAiSpend) ? parsedAiSpend : null;
  if (aiSpendWeekly == null) {
    return {
      monthlyBurn: null,
      monthlyRevenue,
      netBurn: null,
      isProfitable: null,
      runwayMonths: null,
      recommendation: "Burn not measured: AI spend could not be read from the ledger, so no runway is given.",
    };
  }
  const monthlyAISpend = aiSpendWeekly * 4.3;

  // Infra + comms: the shared cost model (costModel.ts) — the same numbers
  // the nightly cost optimizer uses, replacing the old flat "$200 base"
  // guess that roughly doubled the real idle floor (2026-07-07 cost audit).
  const [payingCount] = await db.select({ c: count() })
    .from(organizations)
    .where(payingOrg());
  const customers = Number(payingCount?.c || 0);

  const monthlyBurn = monthlyAISpend + estimateMonthlyInfraUsd(customers);
  const netBurn = monthlyBurn - monthlyRevenue;
  const isProfitable = netBurn <= 0;

  // Honest runway: months of cash ÷ net burn. There is no bank feed, so the
  // numerator comes from the founder-set reserve (founder_settings key
  // `finance.cash_reserve_usd`). Without it we say so instead of inventing
  // a number — same no-fabrication stance as the null-CAC dashboard.
  let runwayMonths: number | null = null;
  let hasReserve = false;
  if (!isProfitable && netBurn > 0) {
    try {
      const { getSetting } = await import("./settings");
      const reserve = await getSetting<number>("finance.cash_reserve_usd", 0, {
        scope: "global",
        scopeRef: null,
      });
      if (typeof reserve === "number" && Number.isFinite(reserve) && reserve > 0) {
        hasReserve = true;
        runwayMonths = Math.max(0, Math.floor(reserve / netBurn));
      }
    } catch {
      // Settings unavailable — runway stays null (unknown, not fabricated).
    }
  }

  let recommendation: string;
  if (isProfitable) {
    recommendation = "You're profitable. Revenue exceeds costs.";
  } else if (runwayMonths !== null && runwayMonths > 12) {
    recommendation = `Comfortable runway. Roughly ${runwayMonths} months of reserve at current net burn.`;
  } else if (runwayMonths !== null && runwayMonths > 6) {
    recommendation = `Watch your burn. ~${runwayMonths} months of reserve remaining.`;
  } else if (runwayMonths !== null) {
    recommendation = `Reserve covers ~${runwayMonths} months at current net burn — costs need attention.`;
  } else if (hasReserve) {
    recommendation = "Reserve set but net burn is zero — runway not meaningful.";
  } else {
    recommendation =
      `Net burn is $${Math.round(netBurn)}/mo. Set founder_settings key ` +
      `finance.cash_reserve_usd to get a real runway figure — it is not estimated without one.`;
  }

  return { monthlyBurn, monthlyRevenue, netBurn, isProfitable, runwayMonths, recommendation };
}

/**
 * Calculate unit economics: ARPU, estimated LTV, churn rate.
 */
export async function calculateUnitEconomics(): Promise<UnitEconomics> {
  // Total active paying customers
  const [orgCount] = await db.select({ c: count() })
    .from(organizations)
    .where(payingOrg());

  const totalCustomers = Number(orgCount?.c || 0);

  // Current MRR / customers = ARPU
  const projection = await projectMRR();
  const avgRevenuePerCustomer = totalCustomers > 0
    ? Math.round(projection.currentMRR / totalCustomers)
    : 0;

  // Churn = paying orgs whose subscription ENDED in the last 30 days, from
  // the subscription event history the billing webhook writes (a 'cancel', or
  // a 'change' down to free), counting each org once and only if it has not
  // since come back. This was "any free-tier org whose row was touched in 30
  // days" — a free org that never paid, or was merely edited, read as churn,
  // and the rate set the lifetime and LTV below (DEFECT-0144). The rate is
  // over the customers the month started with: those still paying plus
  // those who left.
  const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 24 * 60 * 60 * 1000);
  const [churned] = await db.select({ c: sql<number>`count(distinct ${subscriptionEvents.organizationId})` })
    .from(subscriptionEvents)
    .innerJoin(organizations, eq(organizations.id, subscriptionEvents.organizationId))
    .where(and(
      gte(subscriptionEvents.createdAt, thirtyDaysAgo),
      sql`(${subscriptionEvents.eventType} = ${SUBSCRIPTION_EVENT.cancel} OR (${subscriptionEvents.eventType} = ${SUBSCRIPTION_EVENT.change} AND ${subscriptionEvents.toTier} = 'free'))`,
      sql`NOT (${payingOrg()})`,
    ));

  const churnedCount = Number(churned?.c || 0);
  const customersAtStart = totalCustomers + churnedCount;
  const monthlyChurnRate = customersAtStart > 0
    ? Math.round((churnedCount / customersAtStart) * 1000) / 10
    : 0;

  // LTV = ARPU / monthly churn rate
  // No observed churn is not a 24-month lifetime — that default was a number
  // presented as an estimate (DEFECT-0144). With zero exits there is nothing
  // to estimate from.
  const customerLifetimeMonths = monthlyChurnRate > 0
    ? Math.round(100 / monthlyChurnRate)
    : null;
  const estimatedLTV = customerLifetimeMonths === null ? null : avgRevenuePerCustomer * customerLifetimeMonths;

  let summary: string;
  if (totalCustomers === 0) {
    summary = "No paying customers yet.";
  } else {
    summary = `${totalCustomers} customer${totalCustomers > 1 ? "s" : ""} paying ~$${avgRevenuePerCustomer}/mo. ${estimatedLTV === null ? "LTV: not estimable yet (no cancellations in the last 30 days)" : `Estimated LTV: $${estimatedLTV.toLocaleString()}`}. Monthly churn: ${monthlyChurnRate}%.`;
  }

  return {
    avgRevenuePerCustomer,
    totalCustomers,
    customerLifetimeMonths,
    estimatedLTV,
    monthlyChurnRate,
    summary,
  };
}
