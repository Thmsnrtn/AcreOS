/**
 * Agent Data Resolvers — Sovereign Company Protocol v2
 *
 * Each agent has a resolver that queries REAL services for live metrics.
 * No more pre-aggregated numbers — agents see actual platform state.
 *
 * These resolvers are called by:
 *   - generateReport() for CEO Briefing
 *   - /agent-chat for grounded conversations
 *   - agentProactiveEngine for decision-making
 */

import { db } from "../db";
import { SUBSCRIPTION_EVENT } from "@shared/billing/subscriptionEventVocabulary";
import {
  organizations, supportTickets, systemAlerts, jobHealthLogs,
  payments, subscriptionEvents, apiUsageLogs, activityLog,
  campaigns, featureRequests, churnRiskScores, leads, properties,
  deals, decisionsInboxItems, revenueProtectionInterventions,
} from "@shared/schema";
import { eq, and, gte, desc, count, sum, sql, inArray, ne } from "drizzle-orm";
import { REVERSED_PAYMENT_STATUS } from "@shared/notes/handRecordedPayment";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { liveMrrDetail } from "./finance/runwayModel";
import { LIST_PRICE_MRR_BASIS, LIST_PRICE_MRR_LABEL } from "./finance/mrrTrajectory";

export type AgentDataResolver = () => Promise<Record<string, any>>;

const resolvers: Record<string, AgentDataResolver> = {};

// Every value below reaches an agent prompt, the morning briefing or the
// proactive engine as fact. A query that did not run is NOT a zero, and a
// rate over a zero denominator is NOT 0% or 100%: both are null, "not
// measured" (agentResolversNeverInventNumbers.test.ts).
type SettledRows = PromiseSettledResult<Array<Record<string, unknown>>>;

/** A single aggregate read under allSettled: its number, or null when the query did not run. */
function settledNumber(r: SettledRows, key = "count"): number | null {
  return r.status === "fulfilled" ? Number(r.value[0]?.[key] || 0) : null;
}

/** A percentage, or null when either side is unmeasured or the denominator is zero. */
function pct(part: number | null, whole: number | null): number | null {
  return part != null && whole != null && whole > 0 ? Math.round((part / whole) * 100) : null;
}

// ─── ATLAS CTO ──────────────────────────────────────────────────────────────
resolvers.atlas_cto = async () => {
  const now = clock.now();
  const yesterday = new Date(now.getTime() - 86400000);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000);

  const [jobLogs, critAlerts, totalAlerts] = await Promise.allSettled([
    db.select().from(jobHealthLogs)
      .where(gte(jobHealthLogs.runStartedAt, yesterday))
      .orderBy(desc(jobHealthLogs.runStartedAt)).limit(100),
    db.select({ count: count() }).from(systemAlerts)
      .where(and(eq(systemAlerts.severity, "critical"), gte(systemAlerts.createdAt, yesterday))),
    db.select({ count: count() }).from(systemAlerts)
      .where(gte(systemAlerts.createdAt, sevenDaysAgo)),
  ]);

  // Unreadable job logs are null, never "0 jobs, 0 failed, 100% success";
  // and a day with NO job runs has no success rate (a dead scheduler is not
  // a healthy one).
  const jobs = jobLogs.status === "fulfilled" ? jobLogs.value : null;
  const healthy = jobs ? jobs.filter((j) => j.status === "success").length : null;
  const failed = jobs ? jobs.filter((j) => j.status === "failed").length : null;
  const failedNames = jobs ? [...new Set(jobs.filter((j) => j.status === "failed").map((j) => j.jobName))] : null;

  return {
    jobsRunLast24h: jobs ? jobs.length : null,
    jobsHealthy: healthy,
    jobsFailed: failed,
    failedJobNames: failedNames,
    successRate: pct(healthy, jobs ? jobs.length : null),
    criticalAlertsLast24h: settledNumber(critAlerts),
    totalAlertsLast7d: settledNumber(totalAlerts),
    // NOT MEASURED, and null says so rather than 0.
    //
    // This was a count over `api_usage_logs` with `sql`status_code >= 500``.
    // That table records service / action / count / estimated cost — it has NO
    // status column and never has, so the query threw "column status_code does
    // not exist" on EVERY run. `Promise.allSettled` swallowed the rejection and
    // the `: 0` fallback reported ZERO SERVER ERRORS IN 24 HOURS to the agent:
    // a permanent all-clear manufactured out of a query that could not run.
    //
    // Nothing in this schema records an HTTP status for inbound API calls
    // (`webhook_deliveries.status_code` is outbound webhook delivery, a
    // different measurement), so there is no honest number to put here.
    serverErrorsLast24h: null,
  };
};

// ─── SOPHIE CSM ─────────────────────────────────────────────────────────────
resolvers.sophie_csm = async () => {
  const yesterday = new Date(clock.nowMs() - 86400000);
  const sevenDaysAgo = new Date(clock.nowMs() - 7 * 86400000);

  const [openTickets, resolvedBysophie7d, totalResolved7d, totalOrgs] = await Promise.allSettled([
    db.select({ count: count() }).from(supportTickets)
      .where(eq(supportTickets.status, "open")),
    db.select({ count: count() }).from(supportTickets)
      .where(and(
        sql`${supportTickets.resolvedAt} IS NOT NULL`,
        gte(supportTickets.resolvedAt, sevenDaysAgo),
        eq(supportTickets.assignedAgent, "sophie"),
      )),
    db.select({ count: count() }).from(supportTickets)
      .where(and(
        sql`${supportTickets.resolvedAt} IS NOT NULL`,
        gte(supportTickets.resolvedAt, sevenDaysAgo),
      )),
    db.select({ count: count() }).from(organizations),
  ]);

  // The denominator is the real count. It used to read `count || 1`, which
  // reported ONE resolved ticket in a week with none and divided by it.
  const sophieCount = settledNumber(resolvedBysophie7d);
  const totalCount = settledNumber(totalResolved7d);

  return {
    // null = the ticket count could not be read (not measured) — never "inbox clear".
    openTickets: openTickets.status === "fulfilled" ? Number(openTickets.value[0]?.count || 0) : null,
    autoResolutionRate7d: pct(sophieCount, totalCount),
    sophieResolved7d: sophieCount,
    totalResolved7d: totalCount,
    totalOrganizations: settledNumber(totalOrgs),
  };
};

// ─── FORGE REVENUE ──────────────────────────────────────────────────────────
resolvers.forge_revenue = async () => {
  const now = clock.now();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000);

  // AcreOS MRR is liveMrrDetail(): list price (tier price x billing interval)
  // summed over active orgs — billed, not collected — and it travels with its
  // label into every prompt this resolver feeds. This used to SUM a column
  // organizations does not have; the statement threw on every run and
  // Promise.allSettled turned that into "MRR $0" for Forge, the morning
  // briefing and the CEO command bridge. Unreadable is null (not measured).
  const [liveMrr, orgStats, cancels30d, cancels7d, churnRisk, dunning] = await Promise.allSettled([
    liveMrrDetail(),
    db.select({
      total: count(),
      active: sql<number>`count(*) filter (where subscription_status = 'active')`,
      paying: sql<number>`count(*) filter (where subscription_tier not in ('free') and subscription_status = 'active')`,
    }).from(organizations),
    db.select({ count: count() }).from(subscriptionEvents)
      .where(and(eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel), gte(subscriptionEvents.createdAt, thirtyDaysAgo))),
    db.select({ count: count() }).from(subscriptionEvents)
      .where(and(eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel), gte(subscriptionEvents.createdAt, sevenDaysAgo))),
    db.select({ count: count() }).from(churnRiskScores)
      .where(sql`${churnRiskScores.riskBand} IN ('red', 'critical')`),
    db.select({ count: count() }).from(organizations)
      .where(sql`${organizations.dunningStage} IN ('restricted', 'suspended')`),
  ]);

  if (liveMrr.status === "rejected") {
    logger.warn("[AgentDataResolver] forge_revenue: list-price MRR unreadable; reporting not measured", {
      metadata: { error: liveMrr.reason instanceof Error ? liveMrr.reason.message : String(liveMrr.reason) },
    });
  }
  const listPriceMrrCents = liveMrr.status === "fulfilled" ? liveMrr.value.cents : null;
  const totalOrgCount = settledNumber(orgStats, "total");
  const activeOrgCount = settledNumber(orgStats, "active");
  const payingCount = settledNumber(orgStats, "paying");
  const cancelCount = settledNumber(cancels30d);

  return {
    listPriceMrrCents,
    listPriceArrCents: listPriceMrrCents == null ? null : listPriceMrrCents * 12,
    mrrBasis: LIST_PRICE_MRR_BASIS,
    mrrLabel: LIST_PRICE_MRR_LABEL,
    totalOrgs: totalOrgCount,
    activeOrgs: activeOrgCount,
    payingOrgs: payingCount,
    // A percentage string to two places, as before; null when not measured
    // or when there are no paying orgs to churn.
    churnRate30d: cancelCount != null && payingCount != null && payingCount > 0
      ? ((cancelCount / payingCount) * 100).toFixed(2)
      : null,
    cancellations30d: cancelCount,
    cancellations7d: settledNumber(cancels7d),
    orgsAtChurnRisk: settledNumber(churnRisk),
    orgsDunningRestricted: settledNumber(dunning),
  };
};

// ─── BEACON MARKETING ───────────────────────────────────────────────────────
resolvers.beacon_marketing = async () => {
  const sevenDaysAgo = new Date(clock.nowMs() - 7 * 86400000);

  const [campaignCount, emailActivity, signups7d, orgStats] = await Promise.allSettled([
    db.select({ count: count() }).from(campaigns)
      .where(eq(campaigns.status, "active")),
    db.select({ count: count() }).from(activityLog)
      .where(and(gte(activityLog.createdAt, sevenDaysAgo), sql`action LIKE 'email_%' OR action LIKE 'campaign_%'`)),
    db.select({ count: count() }).from(organizations)
      .where(gte(organizations.createdAt, sevenDaysAgo)),
    db.select({
      total: count(),
      active: sql<number>`count(*) filter (where subscription_status = 'active')`,
    }).from(organizations),
  ]);

  return {
    activeCampaigns: settledNumber(campaignCount),
    emailActionsLast7d: settledNumber(emailActivity),
    newSignupsLast7d: settledNumber(signups7d),
    totalOrgs: settledNumber(orgStats, "total"),
    activeOrgs: settledNumber(orgStats, "active"),
  };
};

// ─── SENTINEL DEVOPS ────────────────────────────────────────────────────────
resolvers.sentinel_devops = async () => {
  const yesterday = new Date(clock.nowMs() - 86400000);

  const [critAlerts, openAlerts, jobLogs] = await Promise.allSettled([
    db.select({ count: count() }).from(systemAlerts)
      .where(and(eq(systemAlerts.severity, "critical"), gte(systemAlerts.createdAt, yesterday))),
    db.select({ count: count() }).from(systemAlerts)
      .where(inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ])),
    db.select().from(jobHealthLogs)
      .where(gte(jobHealthLogs.runStartedAt, yesterday))
      .orderBy(desc(jobHealthLogs.runStartedAt)).limit(100),
  ]);

  // An unreadable job log is NOT MEASURED (null), never "0 failed": the
  // morning briefing's all-clear and health score read jobsFailed, and a
  // swallowed query error used to arrive there as a clean night. A success
  // rate over zero runs is not 100% either — there is nothing to rate.
  const jobs = jobLogs.status === "fulfilled" ? jobLogs.value : null;
  const healthy = jobs ? jobs.filter((j: any) => j.status === "success").length : null;
  const failed = jobs ? jobs.filter((j: any) => j.status === "failed").length : null;

  return {
    criticalAlertsLast24h: critAlerts.status === "fulfilled" ? Number(critAlerts.value[0]?.count || 0) : null,
    openAlerts: openAlerts.status === "fulfilled" ? Number(openAlerts.value[0]?.count || 0) : null,
    jobsHealthy: healthy,
    jobsFailed: failed,
    jobSuccessRate: jobs && jobs.length > 0 && healthy != null ? Math.round((healthy / jobs.length) * 100) : null,
    totalJobRuns: jobs ? jobs.length : null,
  };
};

// ─── LEDGER FINANCE ─────────────────────────────────────────────────────────
resolvers.ledger_finance = async () => {
  const sevenDaysAgo = new Date(clock.nowMs() - 7 * 86400000);
  const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 86400000);

  const [aiCost7d, aiCost30d, notePayments30d, payingOrgs] = await Promise.allSettled([
    db.select({ total: sum(apiUsageLogs.estimatedCostCents) }).from(apiUsageLogs)
      .where(gte(apiUsageLogs.createdAt, sevenDaysAgo)),
    db.select({ total: sum(apiUsageLogs.estimatedCostCents) }).from(apiUsageLogs)
      .where(gte(apiUsageLogs.createdAt, thirtyDaysAgo)),
    db.select({ total: sum(payments.amount) }).from(payments)
      .where(and(gte(payments.createdAt, thirtyDaysAgo), ne(payments.status, REVERSED_PAYMENT_STATUS))),
    db.select({ count: count() }).from(organizations)
      .where(sql`subscription_tier NOT IN ('free') AND subscription_status = 'active'`),
  ]);

  // A failed read is null (not measured), never $0 of spend: a zero here
  // understated burn and overstated runway in the forecast that reads it.
  const aiWeek = aiCost7d.status === "fulfilled" ? Number(aiCost7d.value[0]?.total || 0) : null;
  const aiMonth = aiCost30d.status === "fulfilled" ? Number(aiCost30d.value[0]?.total || 0) : null;

  return {
    aiSpend7dCents: aiWeek,
    aiSpend7dDollars: aiWeek == null ? null : (aiWeek / 100).toFixed(2),
    aiSpend30dCents: aiMonth,
    aiSpend30dDollars: aiMonth == null ? null : (aiMonth / 100).toFixed(2),
    // Borrower note payments customers RECEIVED from their borrowers, summed
    // across all orgs, in DOLLARS (payments.amount is numeric dollars). Not
    // AcreOS revenue: AcreOS MRR is liveMrrDetail() at list price. null = not read.
    customerNotePaymentsReceived30dUsd: notePayments30d.status === "fulfilled" ? Number(notePayments30d.value[0]?.total || 0) : null,
    payingOrgs: settledNumber(payingOrgs),
    // null when either side is unmeasured or there are no paying orgs: zero
    // cents per org would read as "AI is free".
    aiCostPerOrgCents: (() => {
      const paying = settledNumber(payingOrgs);
      return aiMonth != null && paying != null && paying > 0 ? Math.round(aiMonth / paying) : null;
    })(),
  };
};

// ─── SHIELD LEGAL ───────────────────────────────────────────────────────────
// Nothing monitors regulatory change. This used to return "Compliance
// monitoring active. No regulatory changes detected requiring action." with a
// fresh audit timestamp on every call: an all-clear for a check that never
// ran. It now says what is true.
resolvers.shield_legal = async () => {
  return {
    complianceStatus: "not_monitored",
    lastAuditCheck: null,
    note: "No regulatory-change monitoring is wired; nothing was checked. Treat compliance as unknown.",
  };
};

// ─── ORACLE ANALYTICS ───────────────────────────────────────────────────────
resolvers.oracle_analytics = async () => {
  const sevenDaysAgo = new Date(clock.nowMs() - 7 * 86400000);
  const fourteenDaysAgo = new Date(clock.nowMs() - 14 * 86400000);

  const [orgsThisWeek, orgsLastWeek, payingNow, cancelsThisWeek] = await Promise.allSettled([
    db.select({ count: count() }).from(organizations)
      .where(gte(organizations.createdAt, sevenDaysAgo)),
    db.select({ count: count() }).from(organizations)
      .where(and(gte(organizations.createdAt, fourteenDaysAgo), sql`created_at < ${sevenDaysAgo.toISOString()}`)),
    db.select({ count: count() }).from(organizations)
      .where(sql`subscription_tier NOT IN ('free') AND subscription_status = 'active'`),
    db.select({ count: count() }).from(subscriptionEvents)
      .where(and(eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel), gte(subscriptionEvents.createdAt, sevenDaysAgo))),
  ]);

  // An unreadable count is null (not measured); a figure derived from one is
  // null too, never a difference against an invented 0.
  const thisWeek = orgsThisWeek.status === "fulfilled" ? Number(orgsThisWeek.value[0]?.count || 0) : null;
  const lastWeek = orgsLastWeek.status === "fulfilled" ? Number(orgsLastWeek.value[0]?.count || 0) : null;
  const cancelsWeek = cancelsThisWeek.status === "fulfilled" ? Number(cancelsThisWeek.value[0]?.count || 0) : null;
  const wow = thisWeek != null && lastWeek != null && lastWeek > 0 ? Math.round(((thisWeek - lastWeek) / lastWeek) * 100) : null;

  return {
    newOrgsThisWeek: thisWeek,
    newOrgsLastWeek: lastWeek,
    signupGrowthWoW: wow,
    payingOrgs: settledNumber(payingNow),
    cancellationsThisWeek: cancelsWeek,
    netNewThisWeek: thisWeek != null && cancelsWeek != null ? thisWeek - cancelsWeek : null,
  };
};

// ─── COMPASS PM ─────────────────────────────────────────────────────────────
resolvers.compass_pm = async () => {
  const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 86400000);

  const [totalRequests, recentRequests, pendingDecisions] = await Promise.allSettled([
    db.select({ count: count() }).from(featureRequests),
    db.select({ count: count() }).from(featureRequests)
      .where(gte(featureRequests.createdAt, thirtyDaysAgo)),
    db.select({ count: count() }).from(decisionsInboxItems)
      .where(and(eq(decisionsInboxItems.status, "pending"), eq(decisionsInboxItems.itemType, "feature_request_flagged"))),
  ]);

  return {
    totalFeatureRequests: settledNumber(totalRequests),
    requestsLast30d: settledNumber(recentRequests),
    pendingFeatureDecisions: settledNumber(pendingDecisions),
  };
};

// ─── CRUCIBLE QA ────────────────────────────────────────────────────────────
resolvers.crucible_qa = async () => {
  const yesterday = new Date(clock.nowMs() - 86400000);

  const [jobLogs] = await Promise.allSettled([
    db.select().from(jobHealthLogs)
      .where(gte(jobHealthLogs.runStartedAt, yesterday)).limit(100),
  ]);

  const jobs = jobLogs.status === "fulfilled" ? jobLogs.value : null;
  const healthy = jobs ? jobs.filter((j) => j.status === "success").length : null;
  const failed = jobs ? jobs.filter((j) => j.status === "failed").length : null;

  return {
    jobsHealthy: healthy,
    jobsFailed: failed,
    jobSuccessRate: pct(healthy, jobs ? jobs.length : null),
    // NOT MEASURED — see serverErrorsLast24h in atlas_cto for the whole story.
    // The same impossible `status_code` count sat here, reporting 0, which also
    // meant the one alarm that reads this value (`apiErrorsLast24h > 10` in
    // agentProactiveEngine) could never fire.
    apiErrorsLast24h: null,
  };
};

// ─── Exports ────────────────────────────────────────────────────────────────

export async function resolveAgentData(codename: string): Promise<Record<string, any>> {
  const resolver = resolvers[codename];
  if (!resolver) return {};
  try {
    return await resolver();
  } catch (err) {
    logger.error(`[AgentDataResolver] Error resolving ${codename}`, err);
    return { resolverError: true };
  }
}

export function hasResolver(codename: string): boolean {
  return codename in resolvers;
}
