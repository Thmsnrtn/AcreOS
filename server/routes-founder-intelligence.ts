/**
 * Founder Intelligence API
 *
 * The founder's command center for passive platform management.
 * Philosophy: The founder should be able to know everything critical
 * in a 5-minute daily scan — and ideally not need to look at all.
 *
 * Endpoints:
 * GET /api/founder/intelligence/pulse        — Daily health pulse (5-min scan)
 * GET /api/founder/intelligence/mrr          — MRR history at list price (snapshots)
 * GET /api/founder/intelligence/churn        — Churn risk signals
 * GET /api/founder/intelligence/automation   — Automation health (what's running autonomously)
 * GET /api/founder/intelligence/growth       — Growth signals & opportunities
 * GET /api/founder/intelligence/ai-cost      — AI cost efficiency tracking
 * POST /api/founder/intelligence/digest      — Generate daily AI digest email for founder
 */

import { Router, type Request, type Response } from "express";
import { SUBSCRIPTION_EVENT, classifyTierChange, tierRank } from "@shared/billing/subscriptionEventVocabulary";
import { getClerkAuth, getUserId, type AuthenticatedRequest } from "./types/request";
import { Errors, sendError } from "./utils/errors";
import { db } from "./db";
import { dbForReads } from "./db-replica";
import {
  organizations, users, mrrSnapshots, deals, leads, properties,
  supportTickets, subscriptionEvents, systemAlerts, activityLog,
  notes, campaigns, apiUsageLogs,
  decisionsInboxItems, jobHealthLogs, churnRiskScores, revenueProtectionInterventions,
  founderDigestHistory, companyAgents, companyBriefingCache,
  agentConversations, agentActionLog, agentGoals, trustEvolutionLog,
  agentActionUndoLog,
  providerHealth, circuitBreakerState, discoveredEndpoints,
} from "@shared/schema";
import { sql, desc, eq, and, gte, lte, lt, count, sum, ne, inArray } from "drizzle-orm";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { isFounderIdentity } from "./services/founder";
import { benchmarkFor, BENCHMARK_KEYS } from "./services/benchmarks";

/**
 * OUR churn alarm thresholds, in percent. An internal policy decision, not a
 * claim about the industry — which is precisely the distinction that was lost
 * when both the bar and the verdict read from the same uncited 2.5.
 */
const CHURN_STATUS_THRESHOLDS = { healthyAtOrBelowPct: 2.5, watchAtOrBelowPct: 5 } as const;
import { CMO_REVIEW_REQUIRED_MESSAGE, CmoReviewRequired, decisionsInboxService } from "./services/decisionsInbox";
import {
  DEFAULT_APPLY_MAX_DAYS,
  DEFAULT_APPLY_MIN_DAYS,
  DEFAULT_APPLY_RESOLVER,
} from "@shared/decisions/defaultApply";
import { FOUNDER_AWAY_AFTER_DAYS_MAX, FOUNDER_AWAY_AFTER_DAYS_MIN } from "@shared/decisions/awayPosture";
import {
  DefaultApplyIneligibleError,
  enableAllEligibleDefaults,
  listDecisionDefaults,
  setDecisionDefault,
} from "./services/decisionDefaults";
import { awayStatus, heldForFounder, setAwayAfterDays } from "./services/founderAway";
import { founderDigestService } from "./services/founderDigest";
import { companyAgentService } from "./services/companyAgents";
import { agentCommsService } from "./services/agentComms";
import { routeAITask, TaskComplexity } from "./services/aiRouter";
import { resolveAgentData } from "./services/agentDataResolvers";
import { executeUndo } from "./services/undoRegistry";
import { getWeeklyTrends, getMonthlyTrends } from "./services/trendAnalyzer";
import { getActivePriorities, createPriority, deactivatePriority } from "./services/strategicCompass";
import { getQuietHoursConfig, setQuietHours } from "./services/quietHours";
import { learnFromOverride } from "./services/overrideLearner";
import { recordFounderPrecedent } from "./services/solene/founderPrecedent";
import type { DecisionCardOption } from "./services/decisionsInbox";
import { generateBriefingUpdates, generateHeadlineInsight } from "./services/aiBriefingWriter";
import { logger } from "./utils/logger";
import { liveMrrDetail } from "./services/finance/runwayModel";
import {
  LIST_PRICE_MRR_BASIS,
  LIST_PRICE_MRR_LABEL,
  describeListPriceMrr,
  monthBounds,
  monthlyMrrFromSnapshots,
  mrrChangePct,
  trailingMonthKeys,
} from "./services/finance/mrrTrajectory";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { mapboxToken } from "./utils/mapboxToken";
import { z } from "zod";
import { variantWeightsSumTo100 } from "./services/decisionExperimentRules";

const router = Router();

/** Fixed copy for a value the canonical settings catalog refuses (P12-1a). */
const SETTING_OUTSIDE_CATALOG_COPY =
  "That value is outside the range the settings catalog allows for this key. The setting was not changed.";

/**
 * POST /experiments body. The weight rule is the service's own predicate
 * (variantWeightsSumTo100), so the route and createExperiment cannot drift.
 */
const experimentInputSchema = z
  .object({
    name: z.string().trim().min(1),
    description: z.string(),
    category: z.string().trim().min(1),
    itemType: z.string().optional(),
    variants: z
      .array(
        z.object({
          key: z.string().trim().min(1),
          label: z.string().trim().min(1),
          weight: z.number().finite().min(0).max(100),
          config: z.record(z.string(), z.unknown()).default({}),
        }),
      )
      .min(2),
    successMetric: z.string().trim().min(1),
  })
  .refine((v) => variantWeightsSumTo100(v.variants), {
    path: ["variants"],
    message: "Variant weights must sum to 100",
  });

// ── Auth guard ─────────────────────────────────────────────────────────────

function requireFounder(req: any, res: any, next: any) {
  const userId = getClerkAuth(req)?.userId ?? req.user?.clerkUserId ?? req.user?.id ?? null;
  const userEmail = req.user?.email ?? null;
  if (!isFounderIdentity({ email: userEmail, userId })) {
    return Errors.notFound(res, "Resource");
  }
  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/morning-briefing — v3 Conversational Briefing
//
// The CEO's one-screen morning summary. Each agent "speaks" their update
// in character. Consolidates the 3 competing digest systems into one voice.
// ─────────────────────────────────────────────────────────────────────────────

router.get("/morning-briefing", requireFounder, async (req: Request, res: Response) => {
  try {
    const now = clock.now();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const hour = now.getHours();

    // Greeting based on time of day
    const timeGreeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

    // ── Gather data from all agent resolvers in parallel ──────────────
    const [
      forgeData,
      sentinelData,
      sophieData,
      oracleData,
      ledgerData,
    ] = await Promise.all([
      resolveAgentData("forge_revenue").catch(() => ({})),
      resolveAgentData("sentinel_devops").catch(() => ({})),
      resolveAgentData("sophie_csm").catch(() => ({})),
      resolveAgentData("oracle_analytics").catch(() => ({})),
      resolveAgentData("ledger_finance").catch(() => ({})),
    ]);

    // Eighty Chains MRR is the forge resolver's liveMrrDetail() figure (list price,
    // billed not collected); null = not measured, never $0. The at-risk count
    // is the resolver's `orgsAtChurnRisk` — the keys this used to read
    // (`mrrCents` off a column organizations does not have, `mrrGrowthPct`,
    // `criticalChurnOrgs`) were never produced, so the briefing said
    // "Revenue data loading" and "No accounts at risk" whatever was true.
    const forge = forgeData as Record<string, unknown>;
    const forgeListPriceMrrCents = typeof forge.listPriceMrrCents === "number" ? forge.listPriceMrrCents : null;
    const forgeAtRisk = typeof forge.orgsAtChurnRisk === "number" ? forge.orgsAtChurnRisk : null;

    // Every other figure is read by the key its resolver RETURNS, and a
    // figure that is not a number is null (not measured) — never `|| 0`. This
    // read `healthyJobs` / `failedJobs`, keys the sentinel resolver has never
    // produced (it returns jobsHealthy / jobsFailed), so the briefing said
    // "All 0 jobs healthy", failed jobs were always 0, and the all-clear and
    // health score could not see a failure. agentResolverKeysAreDeclared.test.ts.
    const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const sentinel = sentinelData as Record<string, unknown>;
    const jobsHealthy = num(sentinel.jobsHealthy);
    const jobsFailed = num(sentinel.jobsFailed);
    const jobRuns = num(sentinel.totalJobRuns);
    const ticketsOpen = num((sophieData as Record<string, unknown>).openTickets);
    const oracle = oracleData as Record<string, unknown>;
    const newOrgsThisWeek = num(oracle.newOrgsThisWeek);
    const netNewThisWeek = num(oracle.netNewThisWeek);
    const ledger = ledgerData as Record<string, unknown>;
    const aiSpend7dDollars = typeof ledger.aiSpend7dDollars === "string" ? ledger.aiSpend7dDollars : null;

    // ── Count pending decisions ────────────────────────────────────────
    const dailyReader = await dbForReads("founder.intelligence.daily");
    const pendingResult = await dailyReader.select({ c: count() })
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.status, "pending"));
    const pendingDecisions = Number(pendingResult[0]?.c || 0);

    // ── Get recent agent actions (last 24h) ───────────────────────────
    const recentActions = await dailyReader.select({
      agentCodename: agentActionLog.agentCodename,
      total: count(),
      succeeded: sql<number>`count(*) filter (where outcome = 'success')`,
    })
      .from(agentActionLog)
      .where(gte(agentActionLog.createdAt, yesterday))
      .groupBy(agentActionLog.agentCodename);

    const actionsByAgent = Object.fromEntries(
      recentActions.map(a => [a.agentCodename, { total: Number(a.total), succeeded: Number(a.succeeded) }])
    );

    // ── Get trust changes ─────────────────────────────────────────────
    const trustChanges = await dailyReader.select()
      .from(trustEvolutionLog)
      .where(and(
        gte(trustEvolutionLog.createdAt, yesterday),
        sql`${trustEvolutionLog.promotionSuggested} = true`,
      ))
      .orderBy(desc(trustEvolutionLog.createdAt))
      .limit(3);

    // ── Build agent-voiced updates (v5: AI-generated with template fallback) ──
    const agents = await companyAgentService.getAllIncludingPaused();
    let agentUpdates: any[];

    try {
      // v5: Use AI to generate agent briefings in their authentic voice
      const briefingInputs = agents
        .filter(a => ["forge_revenue", "sentinel_devops", "sophie_csm", "oracle_analytics", "ledger_finance"].includes(a.codename))
        .map(a => ({
          codename: a.codename,
          title: a.title,
          role: a.title,
          personalityPrompt: a.personalityPrompt || "",
          metrics: {
            forge_revenue: forgeData,
            sentinel_devops: sentinelData,
            sophie_csm: sophieData,
            oracle_analytics: oracleData,
            ledger_finance: ledgerData,
          }[a.codename] || {},
          recentActions: actionsByAgent[a.codename] || { total: 0, succeeded: 0 },
          trustScore: a.trustScore,
        }));
      agentUpdates = await generateBriefingUpdates(briefingInputs);
    } catch {
      // Fallback: template strings (v3 style)
      agentUpdates = [];
      const forgeActions = actionsByAgent["forge_revenue"];
      let forgeMsg = `${describeListPriceMrr(forgeListPriceMrrCents)}. `;
      if (forgeAtRisk == null) { forgeMsg += "Churn risk not measured."; }
      else if (forgeAtRisk > 0) { forgeMsg += `${forgeAtRisk} account${forgeAtRisk > 1 ? "s" : ""} at churn risk.`; }
      else { forgeMsg += "No accounts at risk."; }
      agentUpdates.push({ agent: "forge_revenue", role: "Revenue Lead", message: forgeMsg, hasActivity: !!forgeActions?.total });

      const sentinelMsg =
        jobsFailed == null || jobsHealthy == null || jobRuns == null ? "Background job health not measured."
        : jobsFailed > 0 ? `${jobsFailed} failed job run${jobsFailed > 1 ? "s" : ""} in the last 24h.`
        : jobRuns === 0 ? "No background job runs recorded in the last 24h."
        : `No failed job runs in the last 24h (${jobsHealthy} of ${jobRuns} succeeded).`;
      agentUpdates.push({ agent: "sentinel_devops", role: "Infrastructure", message: sentinelMsg, hasActivity: !!actionsByAgent["sentinel_devops"]?.total });

      const sophieMsg = ticketsOpen == null ? "Open tickets not measured." : ticketsOpen > 0 ? `${ticketsOpen} open tickets.` : "Support inbox clear.";
      agentUpdates.push({ agent: "sophie_csm", role: "Customer Success", message: sophieMsg, hasActivity: !!actionsByAgent["sophie_csm"]?.total });

      // These two used to be fixed strings ("Metrics trending normally." /
      // "Financials on track.") that asserted a state nobody had measured.
      const oracleMsg = newOrgsThisWeek == null
        ? "Signup metrics not measured."
        : `${newOrgsThisWeek} new org${newOrgsThisWeek === 1 ? "" : "s"} this week; net new ${netNewThisWeek ?? "not measured"}.`;
      agentUpdates.push({ agent: "oracle_analytics", role: "Analytics", message: oracleMsg, hasActivity: !!actionsByAgent["oracle_analytics"]?.total });
      const ledgerMsg = aiSpend7dDollars == null ? "AI spend not measured." : `AI spend this week: $${aiSpend7dDollars}.`;
      agentUpdates.push({ agent: "ledger_finance", role: "Finance", message: ledgerMsg, hasActivity: !!actionsByAgent["ledger_finance"]?.total });
    }

    // ── Build trust change messages ───────────────────────────────────
    const agentNames = Object.fromEntries(agents.map(a => [a.codename, a.title]));

    const trustUpdates = trustChanges.map(tc => {
      const name = agentNames[tc.agentCodename] || tc.agentCodename;
      if (tc.promotionAction?.includes("Level 0")) {
        return { agent: tc.agentCodename, message: `${name} has been flawless. Ready to let them handle everything independently?` };
      }
      return { agent: tc.agentCodename, message: `${name} is ready for more responsibility. Promote them?` };
    });

    // ── Determine headline (v5: AI-generated with fallback) ─────────
    const totalActions = Object.values(actionsByAgent).reduce((sum: number, a: any) => sum + (a.total || 0), 0);
    // All-clear only on MEASURED zeros: an unmeasured job log or churn-risk
    // count is not an all-clear, and neither is a night with no job runs.
    const allClear =
      pendingDecisions === 0 && jobsFailed === 0 && jobRuns != null && jobRuns > 0 && forgeAtRisk === 0;
    let headline: string;
    try {
      headline = await generateHeadlineInsight({ listPriceMrrCents: forgeListPriceMrrCents, pendingDecisions, totalAgentActions: totalActions, atRiskAccounts: forgeAtRisk });
    } catch {
      // Fallback — says "running smoothly" only when the all-clear is measured.
      if (pendingDecisions > 0) {
        headline = `${pendingDecisions} decision${pendingDecisions > 1 ? "s" : ""} need your attention.`;
      } else if (allClear) {
        headline = "Your company is running smoothly.";
      } else {
        const notes: string[] = [];
        if (jobsFailed != null && jobsFailed > 0) notes.push(`${jobsFailed} failed job run${jobsFailed > 1 ? "s" : ""} in the last 24h`);
        if (forgeAtRisk != null && forgeAtRisk > 0) notes.push(`${forgeAtRisk} account${forgeAtRisk > 1 ? "s" : ""} at churn risk`);
        if (jobRuns === 0) notes.push("no background job runs recorded in the last 24h");
        if (jobsFailed == null || jobRuns == null || forgeAtRisk == null) notes.push("some health signals are not measured");
        headline = `No decisions waiting — ${notes.join("; ")}.`;
      }
    }

    // ── Compute company health score (0-100) ──────────────────────────
    // Deducts only for MEASURED problems; it does not by itself say a
    // signal was measured — `allClear` is the field that does.
    let healthScore = 100;
    if (jobsFailed != null && jobsFailed > 0) healthScore -= 10 * Math.min(jobsFailed, 3);
    if (forgeAtRisk != null && forgeAtRisk > 0) healthScore -= 5 * Math.min(forgeAtRisk, 4);
    if (pendingDecisions > 3) healthScore -= 10;
    if (ticketsOpen != null && ticketsOpen > 5) healthScore -= 5;
    healthScore = Math.max(0, healthScore);

    // ── Full 12-agent activity roll-up ────────────────────────────────
    // The primary agentUpdates[] above only covers the 5 agents the
    // AI-voiced briefing speaks for. But the company has 12 agents,
    // and a silent agent could mean "nothing to do" (fine) or
    // "broken" (not fine). Surface all 12 so the founder can see who
    // worked and who didn't.
    const fullAgentActivity = agents.map((a) => {
      const actions = actionsByAgent[a.codename];
      return {
        codename: a.codename,
        title: a.title,
        wing: (a as any).wing ?? null,
        trustScore: a.trustScore,
        status: a.status,
        actionsToday: actions?.total ?? 0,
        actionsSucceeded: actions?.succeeded ?? 0,
        silent: !actions || actions.total === 0,
      };
    });

    // ── Budget health roll-up ────────────────────────────────────────
    // Layperson summary: how much has the system spent this month,
    // any agents near their cap, any unreviewed spend anomalies.
    let budgetHealth: {
      totalSpentCents: number;
      totalBudgetCents: number;
      utilizationPct: number;
      nearCap: Array<{ agentCodename: string; utilizationPct: number }>;
      pendingAnomalies: number;
      hardCapCents: number;
    } | null = null;
    try {
      const { financialAuthorityGate } = await import("./services/financialAuthorityGate");
      const summary = await financialAuthorityGate.getBudgetSummary();
      const totalBudgetCents = summary.envelopes.reduce((s, e) => s + e.budgetCents, 0);
      const totalSpentCents = summary.envelopes.reduce((s, e) => s + e.spentCents, 0);
      budgetHealth = {
        totalSpentCents,
        totalBudgetCents,
        utilizationPct: totalBudgetCents > 0 ? Math.round((totalSpentCents / totalBudgetCents) * 100) : 0,
        nearCap: summary.envelopes
          .filter((e) => e.warningLevel !== "ok")
          .map((e) => ({ agentCodename: e.agentCodename, utilizationPct: e.utilizationPct })),
        pendingAnomalies: summary.pendingAnomalies,
        hardCapCents: summary.hardCapCents,
      };
    } catch {
      /* budget rollup non-fatal — briefing still ships */
    }

    res.json({
      greeting: `${timeGreeting}, Thomas.`,
      headline,
      healthScore,
      allClear,
      agentUpdates,
      fullAgentActivity,
      budgetHealth,
      pendingDecisions,
      trustUpdates,
      generatedAt: now.toISOString(),
    });
  } catch (err) {
    logger.error("[MorningBriefing] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/pulse
// The 5-minute daily scan — everything critical in one response
// ─────────────────────────────────────────────────────────────────────────────

router.get("/pulse", requireFounder, async (req: Request, res: Response) => {
  try {
    const now = clock.now();
    const yesterday = new Date(now.getTime() - 86400000);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 86400000);
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86400000);

    // Pillar 8.6 — route the pulse aggregation block to the read replica.
    const reader = await dbForReads("founder.intelligence.pulse");

    const [
      orgStats,
      listPriceMrr,
      newOrgsToday,
      newOrgsLast7d,
      cancelledLast7d,
      openTickets,
      criticalAlerts,
      aiCostLast7d,
      activeAutomations,
      topGrowthOrgs,
    ] = await Promise.allSettled([
      // Org stats
      reader.select({
        total: count(),
        active: sql<number>`count(*) filter (where subscription_status = 'active')`,
        paying: sql<number>`count(*) filter (where subscription_tier not in ('free') and subscription_status = 'active')`,
      }).from(organizations),

      // Eighty Chains MRR — the canonical list-price figure (billed, not
      // collected). Never the `payments` table: those are borrower note
      // payments, money customers' borrowers paid the CUSTOMERS, in dollars.
      liveMrrDetail(),

      // New orgs today
      reader.select({ count: count() })
        .from(organizations)
        .where(gte(organizations.createdAt, yesterday)),

      // New orgs last 7d
      reader.select({ count: count() })
        .from(organizations)
        .where(gte(organizations.createdAt, sevenDaysAgo)),

      // Cancellations last 7d
      reader.select({ count: count() })
        .from(subscriptionEvents)
        .where(
          and(
            eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel),
            gte(subscriptionEvents.createdAt, sevenDaysAgo)
          )
        ),

      // Open support tickets
      reader.select({ count: count() })
        .from(supportTickets)
        .where(eq(supportTickets.status, "open")),

      // Critical alerts
      reader.select({ count: count() })
        .from(systemAlerts)
        .where(
          and(
            eq(systemAlerts.severity, "critical"),
            // Every unresolved critical alert. This compared against "open",
            // a status only the health monitor ever wrote, so it counted that
            // monitor's alerts and missed every other critical alert.
            inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ])
          )
        ),

      // AI cost last 7d
      reader.select({ total: sum(apiUsageLogs.estimatedCostCents) })
        .from(apiUsageLogs)
        .where(gte(apiUsageLogs.createdAt, sevenDaysAgo)),

      // Count of active automated jobs (by checking recent activity)
      reader.select({ count: count() })
        .from(activityLog)
        .where(
          and(
            gte(activityLog.createdAt, sevenDaysAgo),
            sql`metadata->>'automated' = 'true'`
          )
        ),

      // Top growth orgs (most active this week)
      reader.select({
        id: organizations.id,
        name: organizations.name,
        tier: organizations.subscriptionTier,
        activityCount: count(activityLog.id),
      })
        .from(organizations)
        .leftJoin(activityLog, and(
          eq(activityLog.organizationId, organizations.id),
          gte(activityLog.createdAt, sevenDaysAgo)
        ))
        .groupBy(organizations.id, organizations.name, organizations.subscriptionTier)
        .orderBy(desc(count(activityLog.id)))
        .limit(5),
    ]);

    const orgData = orgStats.status === "fulfilled" ? orgStats.value[0] : { total: 0, active: 0, paying: 0 };
    // null = could not be read: rendered "not measured", never $0.
    const listPriceMrrCents = listPriceMrr.status === "fulfilled" ? listPriceMrr.value.cents : null;
    const newToday = newOrgsToday.status === "fulfilled" ? Number(newOrgsToday.value[0]?.count || 0) : 0;
    const newLast7d = newOrgsLast7d.status === "fulfilled" ? Number(newOrgsLast7d.value[0]?.count || 0) : 0;
    const cancels7d = cancelledLast7d.status === "fulfilled" ? Number(cancelledLast7d.value[0]?.count || 0) : 0;
    const openTicketCount = openTickets.status === "fulfilled" ? Number(openTickets.value[0]?.count || 0) : 0;
    const criticalAlertCount = criticalAlerts.status === "fulfilled" ? Number(criticalAlerts.value[0]?.count || 0) : 0;
    const aiCost7d = aiCostLast7d.status === "fulfilled" ? Number(aiCostLast7d.value[0]?.total || 0) : 0;
    const automationCount = activeAutomations.status === "fulfilled" ? Number(activeAutomations.value[0]?.count || 0) : 0;
    const growthOrgs = topGrowthOrgs.status === "fulfilled" ? topGrowthOrgs.value : [];

    // Net new this week (signups - cancels)
    const netNew7d = newLast7d - cancels7d;

    // Platform health score (0-100)
    let healthScore = 100;
    if (criticalAlertCount > 0) healthScore -= criticalAlertCount * 10;
    if (openTicketCount > 20) healthScore -= 5;
    if (cancels7d > newLast7d) healthScore -= 15; // Losing more than gaining
    healthScore = Math.max(0, Math.min(100, healthScore));

    // Founder attention items (things that actually need eyes on)
    const attentionItems: Array<{ priority: "critical" | "high" | "medium"; item: string; action: string }> = [];

    if (criticalAlertCount > 0) {
      attentionItems.push({
        priority: "critical",
        item: `${criticalAlertCount} critical system alert(s) open`,
        action: "Review and resolve in Admin > Alerts",
      });
    }
    if (openTicketCount > 10) {
      attentionItems.push({
        priority: "high",
        item: `${openTicketCount} support tickets open (Sophie may need help)`,
        action: "Review escalations in Founder Dashboard > Support",
      });
    }
    if (cancels7d > 3) {
      attentionItems.push({
        priority: "high",
        item: `${cancels7d} cancellations this week`,
        action: "Review exit reasons and consider outreach",
      });
    }
    if (aiCost7d > 5000) { // $50 in AI costs = worth reviewing
      attentionItems.push({
        priority: "medium",
        item: `$${(aiCost7d / 100).toFixed(2)} in AI costs last 7 days`,
        action: "Review AI cost breakdown in Founder Dashboard > AI Costs",
      });
    }

    // ── Traffic light computations for ThePulse component ──────────────────
    const pendingInboxItems = await reader.select({ c: count() })
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.status, "pending"));
    const pendingInboxCount = Number(pendingInboxItems[0]?.c ?? 0);

    // Job health: count unhealthy jobs
    const recentJobFailures = await reader.select({ jobName: jobHealthLogs.jobName })
      .from(jobHealthLogs)
      .where(and(eq(jobHealthLogs.status, "failed"), gte(jobHealthLogs.runStartedAt, sevenDaysAgo)));
    const failingJobNames = new Set(recentJobFailures.map((r: any) => r.jobName));

    // Sophie auto-resolution rate (last 7d)
    const sophieResolved7d = await reader.select({ c: count() })
      .from(supportTickets)
      .where(and(
        sql`${supportTickets.resolvedAt} IS NOT NULL`,
        gte(supportTickets.resolvedAt, sevenDaysAgo),
        eq(supportTickets.assignedAgent, "sophie"),
      ));
    const totalResolved7d = await reader.select({ c: count() })
      .from(supportTickets)
      .where(and(
        sql`${supportTickets.resolvedAt} IS NOT NULL`,
        gte(supportTickets.resolvedAt, sevenDaysAgo),
      ));
    const sophieResolvedCount = Number(sophieResolved7d[0]?.c ?? 0);
    const totalResolvedCount = Number(totalResolved7d[0]?.c ?? 1);
    const sophieAutoResolutionRate = totalResolvedCount > 0 ? (sophieResolvedCount / totalResolvedCount) * 100 : 100;

    // Churn: orgs in red/critical band
    const criticalChurnOrgs = await reader.select({ c: count() })
      .from(churnRiskScores)
      .where(sql`${churnRiskScores.riskBand} IN ('red', 'critical')`);
    const criticalChurnCount = Number(criticalChurnOrgs[0]?.c ?? 0);

    // Dunning restricted+ orgs
    const restrictedOrgs = await reader.select({ c: count() })
      .from(organizations)
      .where(sql`${organizations.dunningStage} IN ('restricted', 'suspended')`);
    const restrictedCount = Number(restrictedOrgs[0]?.c ?? 0);

    const pulseStatus = {
      revenueHealth: {
        green: netNew7d >= 0 && restrictedCount === 0,
        label: netNew7d >= 0 && restrictedCount === 0 ? "Healthy" : "Attention",
        detail: `Net ${netNew7d >= 0 ? "+" : ""}${netNew7d} orgs this week${restrictedCount > 0 ? `, ${restrictedCount} restricted` : ""}`,
      },
      systemHealth: {
        green: criticalAlertCount === 0 && failingJobNames.size === 0,
        label: criticalAlertCount === 0 && failingJobNames.size === 0 ? "All Clear" : "Issues Detected",
        detail: `${criticalAlertCount} critical alerts, ${failingJobNames.size} failing jobs`,
      },
      sophieHealth: {
        green: sophieAutoResolutionRate >= 80 && pendingInboxCount <= 3,
        label: sophieAutoResolutionRate >= 80 && pendingInboxCount <= 3 ? "Operating Well" : "Needs Review",
        detail: `${Math.round(sophieAutoResolutionRate)}% auto-resolution rate, ${pendingInboxCount} inbox items`,
      },
      churnRisk: {
        green: criticalChurnCount === 0,
        label: criticalChurnCount === 0 ? "Low Risk" : `${criticalChurnCount} At Risk`,
        detail: `${criticalChurnCount} org(s) in red/critical churn band`,
      },
      allClear: criticalAlertCount === 0 && pendingInboxCount === 0 && failingJobNames.size === 0 && criticalChurnCount === 0,
      decisionsInboxCount: pendingInboxCount,
    };

    res.json({
      generatedAt: clock.now().toISOString(),
      pulseStatus,
      platformHealth: {
        score: healthScore,
        status: healthScore >= 90 ? "excellent" : healthScore >= 70 ? "good" : healthScore >= 50 ? "fair" : "needs_attention",
        totalOrgs: Number(orgData.total || 0),
        activeOrgs: Number(orgData.active || 0),
        payingOrgs: Number(orgData.paying || 0),
      },
      revenue: {
        basis: LIST_PRICE_MRR_BASIS,
        label: LIST_PRICE_MRR_LABEL,
        listPriceMrrCents,
        // Annualized run rate of the same list-price figure.
        listPriceArrCents: listPriceMrrCents == null ? null : listPriceMrrCents * 12,
      },
      growth: {
        newOrgsToday: newToday,
        newOrgsLast7d: newLast7d,
        cancellationsLast7d: cancels7d,
        netNewLast7d: netNew7d,
        netGrowthPositive: netNew7d > 0,
        topActiveOrgs: growthOrgs,
      },
      operations: {
        openSupportTickets: openTicketCount,
        criticalAlerts: criticalAlertCount,
        automatedActionsLast7d: automationCount,
        aiCostLast7dCents: aiCost7d,
        // Passive score: 0-100, how passive is this platform running?
        passiveScore: calculatePassiveScore(criticalAlertCount, openTicketCount, automationCount),
      },
      attentionItems,
      dailyVibe: attentionItems.length === 0
        ? "🟢 Platform running passively — no action required today."
        : attentionItems[0].priority === "critical"
        ? "🔴 Critical items need your attention."
        : "🟡 A few items worth reviewing when you have time.",
    });
  } catch (err: any) {
    // A pulse that could not be read is an error, never an all-clear.
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/mrr
// Eighty Chains MRR history at LIST PRICE (billed, not collected): the newest weekly
// `mrr_snapshots` row in each calendar month, plus today's live figure from
// liveMrrDetail(). A month with no snapshot is null ("not measured"), never 0.
// No forecast and no confidence figure: there is nothing to calibrate one on.
// ─────────────────────────────────────────────────────────────────────────────

router.get("/mrr", requireFounder, async (req: Request, res: Response) => {
  try {
    const requested = parseInt(req.query.months as string, 10);
    const months = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 36) : 12;
    const now = clock.now();
    const monthKeys = trailingMonthKeys(now, months);
    const windowStart = monthBounds(monthKeys[0]).start;

    // Pillar 8.6 — MRR roll-up is pure analytics, route to replica.
    const reader = await dbForReads("founder.intelligence.mrr");

    const [live, snapshots] = await Promise.allSettled([
      liveMrrDetail(),
      reader.select({ capturedAt: mrrSnapshots.capturedAt, mrrCents: mrrSnapshots.mrrCents })
        .from(mrrSnapshots)
        .where(gte(mrrSnapshots.capturedAt, windowStart)),
    ]);
    const snapshotRows = snapshots.status === "fulfilled" ? snapshots.value : null;
    const mrrHistory = snapshotRows ? monthlyMrrFromSnapshots(snapshotRows, monthKeys) : null;

    const history: Array<{ month: string; mrrCents: number | null; snapshotAt: string | null; newOrgs: number; churned: number; net: number }> = [];
    for (const [i, month] of monthKeys.entries()) {
      const { start, end } = monthBounds(month);
      const [newOrgsResult, churnResult] = await Promise.all([
        reader.select({ count: count() })
          .from(organizations)
          .where(and(gte(organizations.createdAt, start), lt(organizations.createdAt, end))),
        reader.select({ count: count() })
          .from(subscriptionEvents)
          .where(and(
            eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel),
            gte(subscriptionEvents.createdAt, start),
            lt(subscriptionEvents.createdAt, end)
          )),
      ]);
      const newOrgs = Number(newOrgsResult[0]?.count || 0);
      const churned = Number(churnResult[0]?.count || 0);
      history.push({
        month,
        mrrCents: mrrHistory ? mrrHistory[i].mrrCents : null,
        snapshotAt: mrrHistory ? mrrHistory[i].snapshotAt : null,
        newOrgs,
        churned,
        net: newOrgs - churned,
      });
    }

    const currentMrrCents = live.status === "fulfilled" ? live.value.cents : null;
    // Previous calendar month's newest snapshot (null when not measured).
    const prevMonthMrrCents = history.length >= 2 ? history[history.length - 2].mrrCents : null;

    res.json({
      basis: LIST_PRICE_MRR_BASIS,
      label: LIST_PRICE_MRR_LABEL,
      history,
      summary: {
        currentMrrCents,
        currentArrCents: currentMrrCents == null ? null : currentMrrCents * 12,
        prevMonthMrrCents,
        momChangePct: mrrChangePct(currentMrrCents, prevMonthMrrCents),
        monthsMeasured: history.filter((h) => h.mrrCents != null).length,
        snapshotHistoryReadable: snapshotRows != null,
      },
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/automation
// What's running autonomously — the platform's "passive engine"
// ─────────────────────────────────────────────────────────────────────────────

router.get("/automation", requireFounder, async (req: Request, res: Response) => {
  try {
    const sevenDaysAgo = new Date(clock.nowMs() - 7 * 86400000);
    const oneDayAgo = new Date(clock.nowMs() - 86400000);

    // Pillar 8.6 — automation roll-up is pure analytics, route to replica.
    const reader = await dbForReads("founder.intelligence.automation");

    // Check automation activity by querying activity logs for automated events
    const [
      leadNurturerActivity,
      campaignActivity,
      scoreActivity,
      sophieActivity,
      enrichmentActivity,
      sentinelActivity,
      workflowActivity,
      dealProgressionActivity,
    ] = await Promise.allSettled([
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action = 'lead_nurtured' or action = 'follow_up_sent'`
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action like 'campaign_%'`
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action = 'lead_scored' or action = 'score_updated'`
        )),
      reader.select({ count: count() }).from(supportTickets)
        .where(and(
          gte(supportTickets.createdAt, sevenDaysAgo),
          eq(supportTickets.aiHandled, true)
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action like 'enrich%'`
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action like 'sentinel%' or action like 'portfolio_monitor%'`
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action like 'workflow_%' or action like 'automation_%'`
        )),
      reader.select({ count: count() }).from(activityLog)
        .where(and(
          gte(activityLog.createdAt, sevenDaysAgo),
          sql`action like 'deal_%' or action like 'offer_%'`
        )),
    ]);

    // Check credential health to factor into score (missing creds = lower automation capability)
    const env = process.env;
    const hasAI = !!(env.AI_INTEGRATIONS_OPENROUTER_API_KEY || env.OPENAI_API_KEY);
    const hasEmail = !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY);
    const hasStripe = !!(env.STRIPE_SECRET_KEY);
    const hasMaps = mapboxToken.resolve(env) !== null;
    const hasDirectMail = !!(env.LOB_API_KEY);
    const hasSMS = !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
    const hasRedis = !!(env.REDIS_URL);

    // Credential penalties — services can't be "active" without creds
    const credScore = (
      (hasAI ? 25 : 0) +
      (hasEmail ? 20 : 0) +
      (hasStripe ? 15 : 0) +
      (hasMaps ? 10 : 0) +
      (hasDirectMail ? 10 : 0) +
      (hasSMS ? 10 : 0) +
      (hasRedis ? 10 : 0)
    ); // max 100

    // Open decisions: founder manual action needed reduces passive score
    const openDecisions = await reader.select({ count: count() }).from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.status, "pending"))
      .catch(() => [{ count: 0 }]);
    const pendingDecisions = Number(openDecisions[0]?.count || 0);

    // Job failures reduce score
    const recentJobFailures = await reader.select({ count: count() }).from(jobHealthLogs)
      .where(and(
        gte(jobHealthLogs.runStartedAt, oneDayAgo),
        eq(jobHealthLogs.status, "failed")
      )).catch(() => [{ count: 0 }]);
    const jobFailures = Number(recentJobFailures[0]?.count || 0);

    function derivePassiveScore(actionsLast7d: number, credActive: boolean, weight: number): number {
      if (!credActive) return 30; // Creds missing — cannot be truly passive
      const activityBonus = Math.min(30, actionsLast7d > 0 ? Math.log10(actionsLast7d + 1) * 15 : 0);
      return Math.round(Math.min(100, 70 + activityBonus)); // floor 70 if creds present, up to 100
    }

    const automationStatus = [
      {
        name: "Lead Nurturer",
        description: "Follows up with seller leads automatically based on behavior and timeline",
        actionsLast7d: leadNurturerActivity.status === "fulfilled" ? Number(leadNurturerActivity.value[0]?.count || 0) : 0,
        status: hasAI && hasEmail ? "active" : "degraded",
        icon: "users",
        passiveScore: derivePassiveScore(
          leadNurturerActivity.status === "fulfilled" ? Number(leadNurturerActivity.value[0]?.count || 0) : 0,
          hasAI && hasEmail, 1),
        note: (!hasAI || !hasEmail) ? "Requires AI + email credentials" : undefined,
      },
      {
        name: "Campaign Engine",
        description: "Deploys email, SMS, and direct mail campaigns on schedule",
        actionsLast7d: campaignActivity.status === "fulfilled" ? Number(campaignActivity.value[0]?.count || 0) : 0,
        status: hasEmail || hasSMS || hasDirectMail ? "active" : "degraded",
        icon: "target",
        passiveScore: derivePassiveScore(
          campaignActivity.status === "fulfilled" ? Number(campaignActivity.value[0]?.count || 0) : 0,
          hasEmail || hasSMS || hasDirectMail, 1),
        note: (!hasEmail && !hasSMS && !hasDirectMail) ? "Configure email, SMS, or direct mail" : undefined,
      },
      {
        name: "AcreScore Engine",
        description: "Scores and ranks seller leads by investment opportunity automatically",
        actionsLast7d: scoreActivity.status === "fulfilled" ? Number(scoreActivity.value[0]?.count || 0) : 0,
        status: hasAI ? "active" : "degraded",
        icon: "zap",
        passiveScore: derivePassiveScore(
          scoreActivity.status === "fulfilled" ? Number(scoreActivity.value[0]?.count || 0) : 0,
          hasAI, 1),
        note: !hasAI ? "Requires AI credentials (OpenRouter)" : undefined,
      },
      {
        name: "Sophie AI Support",
        description: "Handles support tickets and user onboarding without human intervention",
        actionsLast7d: sophieActivity.status === "fulfilled" ? Number(sophieActivity.value[0]?.count || 0) : 0,
        status: hasAI ? "active" : "degraded",
        icon: "message-circle",
        passiveScore: derivePassiveScore(
          sophieActivity.status === "fulfilled" ? Number(sophieActivity.value[0]?.count || 0) : 0,
          hasAI, 1),
        note: hasAI ? "Escalates only when genuinely stuck" : "Requires AI credentials",
      },
      {
        name: "Property Enrichment",
        description: "Enriches parcels with flood zones, soil types, and comparable sales data",
        actionsLast7d: enrichmentActivity.status === "fulfilled" ? Number(enrichmentActivity.value[0]?.count || 0) : 0,
        status: hasAI ? "active" : "degraded",
        icon: "database",
        passiveScore: derivePassiveScore(
          enrichmentActivity.status === "fulfilled" ? Number(enrichmentActivity.value[0]?.count || 0) : 0,
          hasAI, 1),
      },
      {
        name: "Portfolio Sentinel",
        description: "Monitors note performance and default risk around the clock",
        actionsLast7d: sentinelActivity.status === "fulfilled" ? Number(sentinelActivity.value[0]?.count || 0) : 0,
        status: "active",
        icon: "shield",
        passiveScore: derivePassiveScore(
          sentinelActivity.status === "fulfilled" ? Number(sentinelActivity.value[0]?.count || 0) : 0,
          true, 1),
      },
      {
        name: "Workflow Automations",
        description: "Triggers deal stage updates, tasks, and notifications automatically",
        actionsLast7d: workflowActivity.status === "fulfilled" ? Number(workflowActivity.value[0]?.count || 0) : 0,
        status: hasRedis ? "active" : "limited",
        icon: "workflow",
        passiveScore: derivePassiveScore(
          workflowActivity.status === "fulfilled" ? Number(workflowActivity.value[0]?.count || 0) : 0,
          true, 1),
        note: !hasRedis ? "Redis recommended for reliable job scheduling" : undefined,
      },
      {
        name: "Deal Progression AI",
        description: "Generates offer letters, comps, and next-action guidance automatically",
        actionsLast7d: dealProgressionActivity.status === "fulfilled" ? Number(dealProgressionActivity.value[0]?.count || 0) : 0,
        status: hasAI ? "active" : "degraded",
        icon: "briefcase",
        passiveScore: derivePassiveScore(
          dealProgressionActivity.status === "fulfilled" ? Number(dealProgressionActivity.value[0]?.count || 0) : 0,
          hasAI, 1),
      },
    ];

    const totalAutomatedActions = automationStatus.reduce((sum, a) => sum + a.actionsLast7d, 0);
    const avgAutomationScore = automationStatus.reduce((sum, a) => sum + a.passiveScore, 0) / automationStatus.length;

    // Composite passive score:
    // 40% from credential readiness (can the automations even run?)
    // 40% from automation scores (are they producing output?)
    // 20% from operational health (open decisions, job failures)
    const operationalHealth = Math.max(0, 100 - (pendingDecisions * 5) - (jobFailures * 10));
    const overallPassiveScore = Math.round(
      (credScore * 0.4) +
      (avgAutomationScore * 0.4) +
      (Math.min(100, operationalHealth) * 0.2)
    );

    const scoreLabel =
      overallPassiveScore >= 90 ? "Fully passive — platform running itself"
      : overallPassiveScore >= 75 ? "Highly automated — minimal daily intervention"
      : overallPassiveScore >= 60 ? "Partially automated — some services need configuration"
      : overallPassiveScore >= 40 ? "Degraded — key credentials missing"
      : "Manual mode — configure services to enable automation";

    const missingCreds = [
      !hasAI && "AI (OpenRouter)",
      !hasEmail && "Email (AWS SES)",
      !hasStripe && "Stripe Billing",
      !hasMaps && "Mapbox",
    ].filter(Boolean);

    res.json({
      overallPassiveScore,
      totalAutomatedActionsLast7d: totalAutomatedActions,
      humanActionsRequiredLast7d: pendingDecisions,
      automations: automationStatus,
      credentialHealth: {
        score: credScore,
        hasAI, hasEmail, hasStripe, hasMaps, hasDirectMail, hasSMS, hasRedis,
        missingCreds,
      },
      operationalHealth: {
        score: Math.min(100, operationalHealth),
        pendingDecisions,
        jobFailures24h: jobFailures,
      },
      passiveIncomeStatement: overallPassiveScore >= 70
        ? `Platform completed ${totalAutomatedActions.toLocaleString()} automated actions last 7 days. ${scoreLabel}.`
        : `${scoreLabel}. Configure missing services to reach full automation: ${missingCreds.join(", ") || "all credentials set"}.`,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/churn
// Churn risk signals and at-risk accounts
// ─────────────────────────────────────────────────────────────────────────────

router.get("/churn", requireFounder, async (req: Request, res: Response) => {
  try {
    const fourteenDaysAgo = new Date(clock.nowMs() - 14 * 86400000);
    const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 86400000);

    // Pillar 8.6 — churn analytics is pure-read, route to replica.
    const reader = await dbForReads("founder.intelligence.churn");

    // Find organizations that were active before but not recently
    const atRiskOrgs = await reader
      .select({
        id: organizations.id,
        name: organizations.name,
        tier: organizations.subscriptionTier,
        createdAt: organizations.createdAt,
        // Real last-activity timestamp, stamped by the getOrCreateOrg heartbeat.
        // Falls back to updatedAt for orgs not yet stamped (avoids a misleading
        // "no activity / high churn" reading during the backfill window).
        lastActiveAt: sql<Date | null>`COALESCE(${organizations.lastActiveAt}, ${organizations.updatedAt})`,
      })
      .from(organizations)
      .where(
        and(
          sql`subscription_tier not in ('free')`,
          sql`subscription_status = 'active'`,
          // Active > 14 days ago but not recently
          lte(organizations.updatedAt, fourteenDaysAgo),
        )
      )
      .orderBy(organizations.updatedAt)
      .limit(20);

    // Recent cancellations with tier data
    const recentCancels = await reader
      .select({
        organizationId: subscriptionEvents.organizationId,
        fromTier: subscriptionEvents.fromTier,
        toTier: subscriptionEvents.toTier,
        createdAt: subscriptionEvents.createdAt,
      })
      .from(subscriptionEvents)
      .where(
        and(
          eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel),
          gte(subscriptionEvents.createdAt, thirtyDaysAgo)
        )
      )
      .orderBy(desc(subscriptionEvents.createdAt))
      .limit(20);

    // Calculate churn rate
    const [totalPayingResult, cancelCountResult] = await Promise.all([
      reader.select({ count: count() }).from(organizations)
        .where(sql`subscription_tier not in ('free') and subscription_status = 'active'`),
      reader.select({ count: count() }).from(subscriptionEvents)
        .where(and(
          eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel),
          gte(subscriptionEvents.createdAt, thirtyDaysAgo)
        )),
    ]);

    const totalPaying = Number(totalPayingResult[0]?.count || 0);
    const cancelCount30d = Number(cancelCountResult[0]?.count || 0);
    const monthlyChurnRate = totalPaying > 0 ? (cancelCount30d / totalPaying) * 100 : 0;

    res.json({
      churnMetrics: {
        monthlyChurnRate: monthlyChurnRate.toFixed(2),
        totalPayingOrgs: totalPaying,
        cancellationsLast30d: cancelCount30d,
        // Was `industryBenchmark: 2.5, // SaaS average monthly churn %` — an
        // uncited claim about an entire industry, rendered as a comparison bar.
        // Null until someone registers one with its publisher and year.
        industryBenchmark: benchmarkFor(BENCHMARK_KEYS.saasMonthlyChurn),
        // The status thresholds are OURS and are named as such. They used to
        // reuse the 2.5 as though the industry average set our alarm, which
        // gave an invented number authority over a categorical verdict. These
        // are an internal policy — a decision, which a constant may be.
        status:
          monthlyChurnRate <= CHURN_STATUS_THRESHOLDS.healthyAtOrBelowPct
            ? "healthy"
            : monthlyChurnRate <= CHURN_STATUS_THRESHOLDS.watchAtOrBelowPct
              ? "watch"
              : "critical",
      },
      atRiskOrgs: atRiskOrgs.map(org => ({
        ...org,
        daysSinceLastActive: org.lastActiveAt
          ? Math.round((clock.nowMs() - new Date(org.lastActiveAt).getTime()) / 86400000)
          : null,
        churnSignal: getRiskLevel(org.lastActiveAt),
      })),
      recentCancellations: recentCancels,
      recommendations: generateChurnRecommendations(monthlyChurnRate, atRiskOrgs.length),
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/growth
// Growth signals, conversion funnel, expansion revenue
// ─────────────────────────────────────────────────────────────────────────────

router.get("/growth", requireFounder, async (req: Request, res: Response) => {
  try {
    const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 86400000);

    // Pillar 8.6 — growth roll-up is pure analytics, route to replica.
    const reader = await dbForReads("founder.intelligence.growth");

    // An upgrade or downgrade is a `change` event classified by tier rank —
    // the writers never emit subscription_upgraded / _downgraded, so the
    // counts that filtered on those names were always 0 (DEFECT-0149).
    const [
      tierDistribution,
      tierChanges30d,
    ] = await Promise.allSettled([
      // Current tier distribution
      reader.select({
        tier: organizations.subscriptionTier,
        count: count(),
      })
        .from(organizations)
        .where(eq(organizations.subscriptionStatus, "active"))
        .groupBy(organizations.subscriptionTier)
        .orderBy(desc(count())),

      reader.select({ fromTier: subscriptionEvents.fromTier, toTier: subscriptionEvents.toTier })
        .from(subscriptionEvents)
        .where(and(
          eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.change),
          gte(subscriptionEvents.createdAt, thirtyDaysAgo)
        )),
    ]);

    if (tierDistribution.status === "rejected") throw tierDistribution.reason;
    if (tierChanges30d.status === "rejected") throw tierChanges30d.reason;
    const tiers = tierDistribution.value;
    const totalOrgs = tiers.reduce((sum, t) => sum + Number(t.count), 0);
    const changes = tierChanges30d.value;
    const upgradeCount = changes.filter((c) => classifyTierChange(c.fromTier, c.toTier) === "upgrade").length;
    const downgradeCount = changes.filter((c) => classifyTierChange(c.fromTier, c.toTier) === "downgrade").length;
    // Free → any paid tier.
    const freeConversions = changes.filter((c) => classifyTierChange(c.fromTier, c.toTier) === "upgrade" && tierRank(c.fromTier) === 0).length;

    const freeOrgs = tiers.find(t => t.tier === "free");
    const freeToPayConversionRate = freeOrgs && Number(freeOrgs.count) > 0
      ? (freeConversions / Number(freeOrgs.count)) * 100
      : 0;

    res.json({
      tierDistribution: tiers.map(t => ({
        tier: t.tier,
        count: Number(t.count),
        percentage: totalOrgs > 0 ? Math.round((Number(t.count) / totalOrgs) * 100) : 0,
      })),
      expansionSignals: {
        upgrades30d: upgradeCount,
        downgrades30d: downgradeCount,
        netExpansion: upgradeCount - downgradeCount,
        freeToPayConversions30d: freeConversions,
        freeToPayConversionRate: freeToPayConversionRate.toFixed(1),
      },
      growthOpportunities: [
        freeOrgs && Number(freeOrgs.count) > 50 ? `${Number(freeOrgs.count)} free accounts ready to convert — consider targeted in-app upgrade prompts` : null,
        upgradeCount > downgradeCount ? `Net positive expansion: ${upgradeCount - downgradeCount} more upgrades than downgrades` : null,
      ].filter(Boolean),
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// UTILITY FUNCTIONS
// ─────────────────────────────────────────────────────────────────────────────

function calculatePassiveScore(criticalAlerts: number, openTickets: number, automatedActions: number): number {
  let score = 70; // Base score
  if (automatedActions > 100) score += 15;
  else if (automatedActions > 50) score += 10;
  else if (automatedActions > 10) score += 5;

  if (criticalAlerts === 0) score += 10;
  else score -= criticalAlerts * 5;

  if (openTickets <= 3) score += 5;
  else if (openTickets > 20) score -= 10;

  return Math.max(0, Math.min(100, score));
}

function getRiskLevel(lastActiveAt: Date | string | null): "high" | "medium" | "low" {
  if (!lastActiveAt) return "high";
  const days = (clock.nowMs() - new Date(lastActiveAt).getTime()) / 86400000;
  if (days > 60) return "high";
  if (days > 30) return "medium";
  return "low";
}

function generateChurnRecommendations(churnRate: number, atRiskCount: number): string[] {
  const recs: string[] = [];
  if (churnRate > 5) recs.push("High churn: consider in-app success check-ins for new users in their first 30 days");
  if (churnRate > 3) recs.push("Review onboarding sequence — early activation drives long-term retention");
  if (atRiskCount > 5) recs.push(`${atRiskCount} accounts inactive 14+ days — Sophie can send proactive check-in messages`);
  recs.push("Feature announcement emails to re-engage dormant accounts consistently reduce churn");
  return recs;
}

// ─────────────────────────────────────────────────────────────────────────────
// DECISIONS INBOX
// ─────────────────────────────────────────────────────────────────────────────

router.get("/decisions-inbox", requireFounder, async (req: Request, res: Response) => {
  try {
    // Re-open any deferred items whose deferral window has passed
    await decisionsInboxService.processDeferredItems();

    const items = await decisionsInboxService.getPendingItems();
    const totalPending = items.length;
    const byType = items.reduce((acc: any, item: any) => {
      acc[item.itemType] = (acc[item.itemType] ?? 0) + 1;
      return acc;
    }, {});

    res.json({ items, totalPending, stats: { byType } });
  } catch (err: any) {
    logger.error("[decisions-inbox] Error fetching inbox", undefined, { metadata: { detail: err.message } });
    res.json({ items: [], totalPending: 0, stats: { byType: {} } });
  }
});

// Jarvis 2.3 defect ledger — Class-C arrivals (status=suppressed). Each one
// is a defect signal: something escalated that policy says should have been
// handled silently. Read-only surface for the /founder/decisions page.
router.get("/decisions-inbox/defects", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const raw = Number(req.query.days ?? 30);
    const days = Number.isFinite(raw) ? Math.max(1, Math.min(365, Math.floor(raw))) : 30;
    const { items, byType, total } = await decisionsInboxService.getSuppressedDefects(days);
    res.json({ items, byType, total, windowDays: days });
  } catch (err) {
    Errors.internal(res, err);
  }
});

/**
 * Jarvis 2.3 — resolve a `chosenOption` key from the request body against
 * the item's contextBundle.options. Returns null when the key doesn't match
 * a stored option (callers fail closed with a 400 — approve executes an
 * action payload, so an unknown key must never silently pass through).
 */
function resolveChosenOption(
  item: { contextBundle: Record<string, any> | null } | undefined,
  chosenOptionKey: unknown,
): DecisionCardOption | null {
  if (typeof chosenOptionKey !== "string" || chosenOptionKey.length === 0) return null;
  const options = item?.contextBundle?.options;
  if (!Array.isArray(options)) return null;
  const opt = options.find((o: any) => o && o.key === chosenOptionKey);
  return opt && typeof opt.label === "string" ? (opt as DecisionCardOption) : null;
}

router.post("/decisions-inbox/:id/approve", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const { chosenOption } = req.body ?? {};

    // Horizon A3 — letter-reply confirm cards resolve EXCLUSIVELY through
    // confirmLetterReply (witnessed admission: the tap on the shown-back
    // parse is the only path to precedent memory / the dispatch queue). The
    // generic approve path must never double-handle them, and a plain
    // approve without an explicit option is refused — the invariant demands
    // a witnessed tap on a named option. The item is read up front so this
    // guard also covers option-less approves.
    let item: typeof decisionsInboxItems.$inferSelect | undefined =
      (await db.select().from(decisionsInboxItems).where(eq(decisionsInboxItems.id, id)).limit(1))[0];
    if (item?.itemType === "letter_reply_confirm") {
      if (chosenOption == null) {
        return Errors.badRequest(res, "Letter-reply cards resolve only via an explicit chosenOption");
      }
      const { confirmLetterReply, LetterReplyError } = await import("./services/solene/letterReply");
      try {
        const result = await confirmLetterReply(id, String(chosenOption));
        return res.json({ success: true, ...result });
      } catch (err: any) {
        if (err instanceof LetterReplyError) return Errors.badRequest(res, err.message);
        throw err;
      }
    }

    // Jarvis 2.3 phone-answerable cards: an option tap arrives as chosenOption.
    let chosen: DecisionCardOption | null = null;
    if (chosenOption != null) {
      chosen = resolveChosenOption(item, chosenOption);
      if (!chosen) return Errors.badRequest(res, "Unknown chosenOption for this decision");
    }

    // Horizon A1 — an answered outcome check-in writes the founder's score
    // back to the ORIGINAL decision BEFORE the card resolves (a retap after
    // a partial failure re-applies the same answer; the ledger is
    // first-answer-wins on the original row).
    if (item && chosen && item.itemType === "outcome_check_in") {
      const { applyCheckInAnswer } = await import("./services/outcomeLedger");
      await applyCheckInAnswer({ checkInItem: item, optionKey: chosen.key });
    }

    // Horizon A2 — a shadow-promotion card is the ONLY path a promotion card
    // widens a domain's autonomy through, and it requires exactly this: the
    // founder's tap (Sovereign Principle 10 — no agent may unilaterally
    // expand its own authority; promotions are Class B). Applied BEFORE the
    // card resolves (A1 pattern, retappable). Positive exchange of controls:
    // widening autonomy requires the founder to EXPLICITLY pick the grant
    // option — an ambiguous swipe-approve resolves conservative ("hold"),
    // never as a grant. The level write itself is stale-guarded inside
    // applyPromotionAnswer, so it never loosens a gate the circuit breaker
    // has since tightened.
    if (item && item.itemType === "shadow_promotion_request") {
      const { applyPromotionAnswer } = await import("./services/autopilot/promotionRequest");
      await applyPromotionAnswer({ item, optionKey: chosen?.key ?? "hold" });
    }

    const result = await decisionsInboxService.approve(
      id,
      chosen ? `option:${chosen.key} — ${chosen.label}` : undefined,
    );

    // Jarvis 2.3 precedent write-back — only when an explicit option was
    // chosen (plain approvals carry no reusable rule; the service enforces
    // admission either way). Fire-and-forget: the service is fail-open.
    // Outcome check-in answers are calibration ground truth, not reusable
    // rulings — they never become precedents. A2: promotion answers are the
    // founder ruling on the MACHINE's authority, not on a recommendation —
    // they feed the Trust Ledger exclusively, never precedents.
    if (item && chosen && item.itemType !== "outcome_check_in" && item.itemType !== "shadow_promotion_request") {
      recordFounderPrecedent({
        itemId: id,
        itemType: item.itemType,
        question: `${item.sophieAnalysis} — recommended: ${item.recommendedActionLabel}`,
        answer: { outcome: "approved", chosenOptionLabel: chosen.label },
        organizationId: item.organizationId,
      }).catch(() => {});
    }

    res.json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof CmoReviewRequired) return sendError(res, 409, "CMO_REVIEW_REQUIRED", CMO_REVIEW_REQUIRED_MESSAGE);
    Errors.internal(res, err);
  }
});

router.post("/decisions-inbox/:id/reject", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const { reason } = req.body;

    // Fetch the decision item before rejecting so we can learn from it.
    // (decisionsInboxService has no getById(); read the row directly.)
    const item = (await db.select().from(decisionsInboxItems).where(eq(decisionsInboxItems.id, id)).limit(1))[0];

    // Horizon A3 — a reject (swipe-left) on a letter-reply confirm card is a
    // discard: it resolves through confirmLetterReply's single implementation
    // ('discard' exists on every letter-reply card) and stores nothing. The
    // generic learn-from-override / rejection-notes / precedent path below is
    // a category error for the founder's own words and must not run.
    if (item?.itemType === "letter_reply_confirm") {
      const { confirmLetterReply, LetterReplyError } = await import("./services/solene/letterReply");
      try {
        const result = await confirmLetterReply(id, "discard");
        return res.json({ success: true, ...result });
      } catch (err: any) {
        if (err instanceof LetterReplyError) return Errors.badRequest(res, err.message);
        throw err;
      }
    }

    // Horizon A2 — swipe-left on a shadow-promotion card means "not yet":
    // apply the hold (clean-cycle counter → threshold/2, so the re-ask is
    // re-earned rather than re-fired next tick) and resolve the card. The
    // founder's ruling on the machine's own authority is not agent-override
    // material — the generic learn/precedent paths below must not run.
    if (item?.itemType === "shadow_promotion_request") {
      const { applyPromotionAnswer } = await import("./services/autopilot/promotionRequest");
      await applyPromotionAnswer({ item, optionKey: "hold" });
      await decisionsInboxService.reject(id, reason ?? "hold — keep earning");
      return res.json({ success: true });
    }

    await decisionsInboxService.reject(id, reason);

    // v4: Learn from the override so agents improve over time
    if (item) {
      try {
        await learnFromOverride({
          agentCodename: item.ownerAgentCodename || "unknown",
          actionName: item.itemType || "decision",
          originalRecommendation: item.recommendedActionLabel || item.sophieAnalysis || "",
          ceoOverrideAction: "reject",
          ceoOverrideNotes: reason,
          decisionId: id,
        });
      } catch (learnErr: any) {
        logger.error("[decisions-inbox] Override learning failed (non-blocking)", undefined, { metadata: { detail: learnErr.message } });
      }

      // Phase B-2: also record into the cross-agent rejection notes table so
      // the next time this agent generates LLM-driven content it sees the
      // founder's feedback in its system prompt. Best-effort — never block
      // the reject path on rejection-context bookkeeping.
      try {
        const { recordRejection } = await import("./services/agentRejectionContext");
        await recordRejection({
          agentCodename: item.ownerAgentCodename || "unknown",
          decisionsInboxItemId: id,
          tags: [],
          note: reason,
          rejectedBy: (req.user?.email as string | undefined) ?? "founder",
        });
      } catch (rejErr: any) {
        logger.warn(`[decisions-inbox] agent_rejection_notes mirror failed: ${rejErr?.message ?? rejErr}`);
      }

      // Jarvis 2.3 precedent write-back — admission control lives in the
      // service (only reasons ≥ 20 chars become reusable rules). Fire-and-
      // forget: the service is fail-open, never the resolve path's problem.
      recordFounderPrecedent({
        itemId: id,
        itemType: item.itemType,
        question: `${item.sophieAnalysis} — recommended: ${item.recommendedActionLabel}`,
        answer: { outcome: "rejected", reason },
        organizationId: item.organizationId,
      }).catch(() => {});
    }

    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof CmoReviewRequired) return sendError(res, 409, "CMO_REVIEW_REQUIRED", CMO_REVIEW_REQUIRED_MESSAGE);
    Errors.internal(res, err);
  }
});

router.post("/decisions-inbox/:id/defer", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const { hours } = req.body;
    await decisionsInboxService.defer(id, hours ?? 24);
    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof CmoReviewRequired) return sendError(res, 409, "CMO_REVIEW_REQUIRED", CMO_REVIEW_REQUIRED_MESSAGE);
    Errors.internal(res, err);
  }
});

router.post("/decisions-inbox/:id/override", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const { customAction, chosenOption } = req.body ?? {};

    // Fetch the decision item before overriding so we can learn from it.
    // (decisionsInboxService has no getById(); read the row directly.)
    const item = (await db.select().from(decisionsInboxItems).where(eq(decisionsInboxItems.id, id)).limit(1))[0];

    // Horizon A3 — letter-reply confirm cards resolve EXCLUSIVELY through
    // confirmLetterReply (witnessed admission). SwipeDecisionCard posts
    // option taps to THIS route, so this is the inbox entry point into the
    // same single implementation the dedicated /letter/reply/:id/confirm
    // endpoint uses. The generic override-learning/precedent path below
    // must never double-handle these cards.
    if (item?.itemType === "letter_reply_confirm") {
      if (chosenOption == null) {
        return Errors.badRequest(res, "Letter-reply cards resolve only via an explicit chosenOption");
      }
      const { confirmLetterReply, LetterReplyError } = await import("./services/solene/letterReply");
      try {
        const result = await confirmLetterReply(id, String(chosenOption));
        return res.json({ success: true, ...result });
      } catch (err: any) {
        if (err instanceof LetterReplyError) return Errors.badRequest(res, err.message);
        throw err;
      }
    }

    // Jarvis 2.3 phone-answerable cards: an option tap arrives as
    // chosenOption and composes the override action; a typed customAction
    // still works exactly as before.
    let chosen: DecisionCardOption | null = null;
    let action: string | undefined =
      typeof customAction === "string" && customAction.trim().length > 0 ? customAction : undefined;
    if (chosenOption != null) {
      chosen = resolveChosenOption(item, chosenOption);
      if (!chosen) return Errors.badRequest(res, "Unknown chosenOption for this decision");
      action = `option:${chosen.key} — ${chosen.label}`;
    }
    if (!action) return Errors.badRequest(res, "customAction required");

    // Horizon A1 — an answered outcome check-in writes the founder's score
    // back to the ORIGINAL decision BEFORE the card resolves (a retap after
    // a partial failure re-applies the same answer; the ledger is
    // first-answer-wins on the original row).
    if (item && chosen && item.itemType === "outcome_check_in") {
      const { applyCheckInAnswer } = await import("./services/outcomeLedger");
      await applyCheckInAnswer({ checkInItem: item, optionKey: chosen.key });
    }

    // Horizon A2 — SwipeDecisionCard posts option taps (grant / hold) to THIS
    // route. The founder's tap is applied to the Trust Ledger BEFORE the card
    // resolves (A1 interception pattern; grant is stale-guarded inside
    // applyPromotionAnswer — Sovereign Principle 10).
    if (item && chosen && item.itemType === "shadow_promotion_request") {
      const { applyPromotionAnswer } = await import("./services/autopilot/promotionRequest");
      await applyPromotionAnswer({ item, optionKey: chosen.key });
    }

    await decisionsInboxService.override(id, action);

    // v4: Learn from the override so agents improve over time. A check-in
    // answer is calibration ground truth, not an override of an agent
    // recommendation — it feeds neither override-learning nor precedents.
    // Same for A2 promotion answers: they rule on the machine's authority,
    // not on an agent recommendation.
    if (item && item.itemType !== "outcome_check_in" && item.itemType !== "shadow_promotion_request") {
      try {
        await learnFromOverride({
          agentCodename: item.ownerAgentCodename || "unknown",
          actionName: item.itemType || "decision",
          originalRecommendation: item.recommendedActionLabel || item.sophieAnalysis || "",
          ceoOverrideAction: action,
          ceoOverrideNotes: action,
          decisionId: id,
        });
      } catch (learnErr: any) {
        logger.error("[decisions-inbox] Override learning failed (non-blocking)", undefined, { metadata: { detail: learnErr.message } });
      }

      // Jarvis 2.3 precedent write-back — a reasoned custom action or an
      // explicit option pick both qualify (the service enforces admission).
      // Fire-and-forget: the service is fail-open.
      recordFounderPrecedent({
        itemId: id,
        itemType: item.itemType,
        question: `${item.sophieAnalysis} — recommended: ${item.recommendedActionLabel}`,
        answer: {
          outcome: "override",
          reason: typeof customAction === "string" ? customAction : undefined,
          chosenOptionLabel: chosen?.label,
        },
        organizationId: item.organizationId,
      }).catch(() => {});
    }

    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof CmoReviewRequired) return sendError(res, 409, "CMO_REVIEW_REQUIRED", CMO_REVIEW_REQUIRED_MESSAGE);
    Errors.internal(res, err);
  }
});

/**
 * Bulk purge for the decisions inbox. Founder-only escape hatch — wipes
 * stale items that built up during dev or before triage was tightened.
 *
 * Body shape (all optional):
 *   olderThanDays: number  // default 7 — only items older than this
 *   statuses: string[]     // default ["pending","deferred"]
 *   itemTypes: string[]    // optional filter
 *   hardDelete: boolean    // default false — by default we mark as
 *                          // 'rejected' with a "purged" reason, preserving
 *                          // history. Pass true to actually DELETE rows.
 *
 * Returns { purged: number }.
 */
router.post("/decisions-inbox/purge", requireFounder, async (req: Request, res: Response) => {
  try {
    const olderThanDays = Number(req.body?.olderThanDays ?? 7);
    const statuses: string[] = Array.isArray(req.body?.statuses)
      ? req.body.statuses
      : ["pending", "deferred"];
    const itemTypes: string[] | null = Array.isArray(req.body?.itemTypes) && req.body.itemTypes.length > 0
      ? req.body.itemTypes
      : null;
    const hardDelete = Boolean(req.body?.hardDelete);
    const cutoff = new Date(clock.nowMs() - olderThanDays * 24 * 60 * 60 * 1000);

    const { inArray, lte, and } = await import("drizzle-orm");
    const whereClauses = [
      inArray(decisionsInboxItems.status, statuses),
      lte(decisionsInboxItems.createdAt, cutoff),
      // Resolving a video card alone cannot cancel its approved render work.
      ne(decisionsInboxItems.itemType, "cmo_ad_review"),
    ];
    if (itemTypes) whereClauses.push(inArray(decisionsInboxItems.itemType, itemTypes));

    if (hardDelete) {
      const deleted = await db
        .delete(decisionsInboxItems)
        .where(and(...whereClauses))
        .returning({ id: decisionsInboxItems.id });
      logger.info(`[decisions-inbox] purged ${deleted.length} rows (hard delete)`, {
        metadata: { olderThanDays, statuses, itemTypes },
      });
      return res.json({ purged: deleted.length, mode: "hard_delete" });
    }

    const updated = await db
      .update(decisionsInboxItems)
      .set({
        status: "rejected",
        resolvedAt: clock.now(),
        resolvedBy: "founder:purge",
        founderModification: `Purged: stale ${statuses.join("/")} item ≥${olderThanDays}d old`,
        updatedAt: clock.now(),
      })
      .where(and(...whereClauses))
      .returning({ id: decisionsInboxItems.id });
    logger.info(`[decisions-inbox] purged ${updated.length} rows (soft, status=rejected)`, {
      metadata: { olderThanDays, statuses, itemTypes },
    });
    res.json({ purged: updated.length, mode: "soft_reject" });
  } catch (err: any) {
    logger.error("[decisions-inbox] purge failed", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DECISION LOG — audit trail of every autonomous-executor decision
//
// /decisions-inbox returns PENDING items only. This endpoint returns
// the full history — approved, rejected, deferred, auto-resolved,
// and pending — so the founder can see *what the system has been
// deciding in their absence*.
//
// Bucketed for human consumption, layperson framing:
//
//   needsYou         — pending + high urgency/risk
//   autoHandled      — resolved by autonomous_executor without asking
//   guardrailStopped — rejected by executor (blocked by hard guardrail)
//   youReviewed      — resolved by a human (override/approve/reject)
//   deferred         — snoozed for later
//
// Every entry includes the AI reasoning, estimated impact, and — if
// available — the outcome score once it's been graded.
// ─────────────────────────────────────────────────────────────────────────────

router.get("/decision-log", requireFounder, async (req: Request, res: Response) => {
  try {
    const days = Math.min(Math.max(parseInt(String(req.query.days ?? "30"), 10) || 30, 1), 90);
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "200"), 10) || 200, 10), 500);
    const since = new Date(clock.nowMs() - days * 24 * 60 * 60 * 1000);
    // "Needs you" is EVERY pending decision, whatever its age (DEFECT-0167).
    // It was the pending rows among the newest `limit` rows of the window,
    // so a decision older than 30 days — or pushed out by 300 resolved ones
    // — left the founder's queue silently while it still waited. The
    // windowed history is read separately, without the pending rows.
    const [{ countPendingDecisions }, pendingRows, rows] = await Promise.all([
      import("./services/autopilot/needsYou"),
      db
        .select()
        .from(decisionsInboxItems)
        .where(eq(decisionsInboxItems.status, "pending"))
        .orderBy(desc(decisionsInboxItems.createdAt))
        .limit(50),
      db
        .select()
        .from(decisionsInboxItems)
        .where(and(sql`${decisionsInboxItems.createdAt} >= ${since}`, ne(decisionsInboxItems.status, "pending")))
        .orderBy(desc(decisionsInboxItems.createdAt))
        .limit(limit),
    ]);
    const pendingTotal = await countPendingDecisions();

    // Bucket + summarize for the founder UI.
    const needsYou: typeof rows = [...pendingRows];
    const autoHandled: typeof rows = [];
    const guardrailStopped: typeof rows = [];
    const youReviewed: typeof rows = [];
    const deferred: typeof rows = [];
    for (const r of rows) {
      // A card the founder's class default applied after N days is machine-
      // resolved too: it belongs in Auto-handled (with its provenance and the
      // reverse control), never in "You reviewed".
      const resolvedByExecutor =
        r.resolvedBy === "autonomous_executor" ||
        r.resolvedBy === "hard_guardrail" ||
        r.resolvedBy === DEFAULT_APPLY_RESOLVER;
      if (r.status === "deferred") {
        deferred.push(r);
      } else if (r.status === "rejected" && r.resolvedBy === "hard_guardrail") {
        guardrailStopped.push(r);
      } else if (r.status === "auto_resolved" || (r.status === "approved" && resolvedByExecutor)) {
        autoHandled.push(r);
      } else if (r.resolvedBy && !resolvedByExecutor) {
        youReviewed.push(r);
      } else {
        // Fall-through bucket: resolved but unclear who did it.
        youReviewed.push(r);
      }
    }

    // Outcome rollup for the "auto-handled" bucket — the honest answer
    // to "have the decisions the system made turned out well?"
    const scored = autoHandled.filter((r) => typeof r.outcomeScore === "number");
    const avgOutcome = scored.length
      ? scored.reduce((s, r) => s + (r.outcomeScore ?? 0), 0) / scored.length
      : null;

    // Spend exposure: total $ impact of auto-handled decisions. The
    // founder should know how much money the system moved in their
    // absence, even if no single decision was dramatic.
    const autoHandledImpactCents = autoHandled.reduce(
      (s, r) => s + Math.abs(r.estimatedImpactCents ?? 0),
      0
    );

    res.json({
      windowDays: days,
      generatedAt: clock.now().toISOString(),
      // The windowed history hit its row limit: bucket counts below are of
      // the newest `limit` rows, not the whole window.
      truncated: rows.length >= limit,
      summary: {
        total: rows.length + pendingTotal,
        needsYou: pendingTotal,
        autoHandled: autoHandled.length,
        guardrailStopped: guardrailStopped.length,
        youReviewed: youReviewed.length,
        deferred: deferred.length,
        autoHandledImpactCents,
        avgOutcomeScore: avgOutcome,
      },
      buckets: {
        needsYou: needsYou.slice(0, 50),
        autoHandled: autoHandled.slice(0, 100),
        guardrailStopped: guardrailStopped.slice(0, 50),
        youReviewed: youReviewed.slice(0, 50),
        deferred: deferred.slice(0, 50),
      },
    });
  } catch (err: any) {
    logger.error("[decision-log] Error fetching log", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Scenario harness — founder-facing trigger for the seeded cohort.
// Calls the same code path as scripts/founder-autonomy/seed-scenario.ts
// so the founder can inject a situation from the browser without
// SSHing into the prod host. Hard-gated: only works when
// SIMULATION_MODE is on, and only for orgs tagged simulationMode=true.
router.post("/scenario/run", requireFounder, async (req: Request, res: Response) => {
  try {
    const { isGlobalSimulationMode } = await import("./utils/simulationMode");
    if (!isGlobalSimulationMode()) {
      return Errors.badRequest(res, "Scenario harness requires SIMULATION_MODE=true. Flip the env flag before firing scenarios.");
    }
    const { scenario, slug, allAtRisk } = req.body as {
      scenario?: string;
      slug?: string;
      allAtRisk?: boolean;
    };
    if (!scenario) return Errors.badRequest(res, "scenario is required");
    // Shell out to the seed-scenario script so the harness logic lives
    // in one place. Safe because SIMULATION_MODE is on and the script
    // refuses any non-sim-* target.
    const { spawn } = await import("node:child_process");
    const args = ["tsx", "scripts/founder-autonomy/seed-scenario.ts", "--scenario", scenario];
    if (slug) args.push("--slug", slug);
    if (allAtRisk) args.push("--all-at-risk");
    const proc = spawn("npx", args, {
      env: { ...process.env, SIMULATION_MODE: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => (stdout += d.toString()));
    proc.stderr.on("data", (d) => (stderr += d.toString()));
    const exitCode: number = await new Promise((resolve) => proc.on("close", resolve));
    res.json({
      scenario,
      slug: slug ?? null,
      allAtRisk: !!allAtRisk,
      exitCode,
      stdout: stdout.slice(-4000),
      stderr: stderr.slice(-4000),
    });
  } catch (err: any) {
    logger.error("[scenario/run] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Per-agent activity drill-down for the founder briefing. Returns
// recent actions, outcome mix (success / failed / escalated), and a
// "did this agent do anything in the window" signal for each of the
// 12 registered company agents. The morning briefing summarizes this
// data; /founder/decisions can expand an agent's row to see it.
router.get("/agent-activity", requireFounder, async (req: Request, res: Response) => {
  try {
    const hours = Math.min(Math.max(parseInt((req.query.hours as string) ?? "24", 10), 1), 24 * 30);
    const since = new Date(clock.nowMs() - hours * 60 * 60 * 1000);

    const agents = await companyAgentService.getAllIncludingPaused();
    const recent = await db
      .select()
      .from(agentActionLog)
      .where(gte(agentActionLog.createdAt, since))
      .orderBy(desc(agentActionLog.createdAt))
      .limit(500);

    const byAgent = new Map<string, typeof recent>();
    for (const r of recent) {
      const bucket = byAgent.get(r.agentCodename) ?? [];
      bucket.push(r);
      byAgent.set(r.agentCodename, bucket);
    }

    const perAgent = agents.map((agent) => {
      const actions = byAgent.get(agent.codename) ?? [];
      const successCount = actions.filter((a) => a.outcome === "success").length;
      const failedCount = actions.filter((a) => a.outcome === "failure").length;
      const escalatedCount = actions.filter((a) => a.outcome === "escalated").length;
      const pendingCount = actions.filter((a) => a.outcome === "pending").length;
      return {
        codename: agent.codename,
        title: agent.title,
        wing: (agent as any).wing ?? null,
        trustScore: agent.trustScore,
        status: agent.status,
        totalActions: actions.length,
        successCount,
        failedCount,
        escalatedCount,
        pendingCount,
        hasActivity: actions.length > 0,
        recentActions: actions.slice(0, 5).map((a) => ({
          id: a.id,
          actionType: a.actionType,
          actionName: a.actionName,
          outcome: a.outcome,
          reasoning: a.reasoning?.slice(0, 300) ?? null,
          confidence: a.confidence,
          costCents: a.costCents,
          createdAt: a.createdAt,
        })),
      };
    });

    res.json({
      windowHours: hours,
      generatedAt: clock.now().toISOString(),
      totalAgents: perAgent.length,
      agentsWithActivity: perAgent.filter((a) => a.hasActivity).length,
      silentAgents: perAgent.filter((a) => !a.hasActivity).map((a) => a.codename),
      perAgent,
    });
  } catch (err: any) {
    logger.error("[agent-activity] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Founder-facing financial-authority roll-up: per-agent budget
// utilization, pending anomalies, current hard-cap value, and how
// many pending approvals are about to TTL out. Sweeps stale
// approvals on the way in so the response reflects a clean queue.
router.get("/budget-summary", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { financialAuthorityGate } = await import("./services/financialAuthorityGate");
    const swept = await financialAuthorityGate.sweepStaleApprovals();
    const summary = await financialAuthorityGate.getBudgetSummary();
    res.json({ ...summary, swept: swept.expired });
  } catch (err: any) {
    logger.error("[budget-summary] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// The "1 hour per month" signal — a single green/yellow/red light
// rolled up from 5 dimensions (queue depth, intervention rate, avg
// outcome score, agent health, safety-rail trip rate). The founder
// should glance at this and know if they need to touch the system.
router.get("/autonomy-health", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { getAutonomyHealth } = await import("./services/autonomyHealth");
    const report = await getAutonomyHealth();
    res.json(report);
  } catch (err: any) {
    logger.error("[autonomy-health] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Manual trigger for the outcome grader — useful for first-run bootstrap
// and for re-grading after a schema change. The daily cron calls the
// same function.
router.post("/autonomy-health/grade-outcomes", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { gradeRecentDecisions } = await import("./services/autonomyHealth");
    const result = await gradeRecentDecisions();
    res.json(result);
  } catch (err: any) {
    logger.error("[grade-outcomes] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ── Prompt evolution — the monthly learning loop ────────────────────

router.get("/prompt-evolutions", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listProposedPromptChanges } = await import("./services/promptEvolutionMetaAgent");
    const rows = await listProposedPromptChanges();
    res.json({ proposals: rows });
  } catch (err: any) {
    logger.error("[prompt-evolutions] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Prompt history — all versions for a given agent, newest first.
// Powers the per-agent prompt timeline + version-to-version diff viewer.
router.get("/prompt-history", requireFounder, async (req: Request, res: Response) => {
  try {
    const agentCodename = (req.query.agent as string | undefined)?.trim();
    if (!agentCodename) return Errors.badRequest(res, "agent query param required");
    const { db } = await import("./db");
    const { agentVersions } = await import("@shared/schema");
    const { eq, desc } = await import("drizzle-orm");
    const rows = await db
      .select({
        id: agentVersions.id,
        versionNumber: agentVersions.versionNumber,
        personalityPrompt: agentVersions.personalityPrompt,
        changeDescription: agentVersions.changeDescription,
        isActive: agentVersions.isActive,
        canaryWeight: agentVersions.canaryWeight,
        deployedAt: agentVersions.deployedAt,
        rolledBackAt: agentVersions.rolledBackAt,
        createdBy: agentVersions.createdBy,
        createdAt: agentVersions.createdAt,
      })
      .from(agentVersions)
      .where(eq(agentVersions.agentCodename, agentCodename))
      .orderBy(desc(agentVersions.versionNumber))
      .limit(50);
    res.json({ agentCodename, versions: rows });
  } catch (err: any) {
    logger.error("[prompt-history] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// List of agents that have at least one version on file — powers the
// agent selector on the prompt-history page.
router.get("/prompt-history/agents", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { db } = await import("./db");
    const { agentVersions } = await import("@shared/schema");
    const { sql } = await import("drizzle-orm");
    const rows = await db.execute(sql`
      SELECT agent_codename AS "agentCodename",
             COUNT(*)::int AS "versionCount",
             MAX(version_number)::int AS "latestVersion"
      FROM ${agentVersions}
      GROUP BY agent_codename
      ORDER BY agent_codename ASC
    `);
    res.json({ agents: rows.rows ?? [] });
  } catch (err: any) {
    logger.error("[prompt-history agents] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

router.get("/prompt-evolutions/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { getPromptChange } = await import("./services/promptEvolutionMetaAgent");
    const row = await getPromptChange(id);
    if (!row) return Errors.notFound(res, "Proposal");
    // Attach the currently-active prompt so the client can render a diff.
    let currentPrompt: string | null = null;
    try {
      const { agentVersionControlService } = await import("./services/agentVersionControlV12");
      const active = await agentVersionControlService.getActiveVersion(row.agentCodename);
      currentPrompt = active?.personalityPrompt ?? null;
    } catch (_e) {
      currentPrompt = null;
    }
    res.json({ proposal: row, currentPrompt });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/prompt-evolutions/:id/approve", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { agentEvolutionEngine } = await import("./services/agentEvolutionEngine");
    const result = await agentEvolutionEngine.applyPromptChange(id);
    if (!result.success) return Errors.badRequest(res, result.message);
    res.json(result);
  } catch (err: any) {
    logger.error("[prompt-evolutions approve] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

router.post("/prompt-evolutions/:id/reject", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { rejectPromptChange } = await import("./services/promptEvolutionMetaAgent");
    await rejectPromptChange(id);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Manual trigger for the monthly meta-agent — useful for first-run
// and after a series of known-bad decisions the founder wants to
// learn from immediately.
router.post("/prompt-evolutions/run-now", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { runMonthlyPromptEvolution } = await import("./services/promptEvolutionMetaAgent");
    const result = await runMonthlyPromptEvolution();
    res.json(result);
  } catch (err: any) {
    logger.error("[prompt-evolutions run] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ── Monthly Founder Letter — narrative interface ────────────────────

router.get("/letter/current", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { getCurrentLetter } = await import("./services/founderNarrative");
    const letter = await getCurrentLetter();
    res.json({ letter });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/letter/archive", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listLetterArchive } = await import("./services/founderNarrative");
    const letters = await listLetterArchive();
    res.json({ letters });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/letter/:monthKey", requireFounder, async (req: Request, res: Response) => {
  try {
    const { getLetterByMonth } = await import("./services/founderNarrative");
    const letter = await getLetterByMonth(routeParam(req.params.monthKey));
    if (!letter) return Errors.notFound(res, "Letter not found for that month");
    res.json({ letter });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/letter/generate", requireFounder, async (req: Request, res: Response) => {
  try {
    const { generateMonthlyLetter } = await import("./services/founderNarrative");
    const result = await generateMonthlyLetter(req.body?.monthKey);
    res.json(result);
  } catch (err: any) {
    logger.error("[letter generate] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

router.post("/letter/:monthKey/mark-delivered", requireFounder, async (req: Request, res: Response) => {
  try {
    const { markLetterDelivered } = await import("./services/founderNarrative");
    await markLetterDelivered(routeParam(req.params.monthKey));
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Horizon A3 — letter replies as directives ────────────────────────
//
// The founder replies to The Letter in plain language; the parse is SHOWN
// BACK as a pending inbox card and nothing durable happens until the
// founder confirms (witnessed admission — see services/solene/letterReply).

router.post("/letter/:monthKey/reply", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const replyText = typeof req.body?.replyText === "string" ? req.body.replyText.trim() : "";
    if (replyText.length < 3 || replyText.length > 2000) {
      return Errors.badRequest(res, "replyText must be between 3 and 2000 characters");
    }
    const { getLetterByMonth } = await import("./services/founderNarrative");
    const letter = await getLetterByMonth(routeParam(req.params.monthKey));
    if (!letter) return Errors.notFound(res, "Letter");

    const { handleLetterReply } = await import("./services/solene/letterReply");
    const result = await handleLetterReply({
      replyText,
      monthKey: routeParam(req.params.monthKey),
      pendingDecisionText: letter.pendingFounderDecision,
    });
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/letter/reply/:itemId/confirm", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const itemId = parseInt(routeParam(req.params.itemId));
    if (!Number.isInteger(itemId) || itemId <= 0) {
      return Errors.badRequest(res, "Invalid itemId");
    }
    const chosenOption = req.body?.chosenOption;
    if (typeof chosenOption !== "string" || chosenOption.length === 0) {
      return Errors.badRequest(res, "chosenOption required");
    }
    const { confirmLetterReply, LetterReplyError } = await import("./services/solene/letterReply");
    try {
      const result = await confirmLetterReply(itemId, chosenOption);
      res.json({ success: true, ...result });
    } catch (err: any) {
      if (err instanceof LetterReplyError) {
        if (err.code === "not_found") return Errors.notFound(res, "Letter reply");
        // unknown_option / not_a_letter_reply / malformed_card all fail
        // closed as bad requests — nothing was stored.
        return Errors.badRequest(res, err.message);
      }
      throw err;
    }
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Strategic proposals (proactive layer) ───────────────────────────

router.get("/strategic-proposals", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listPendingProposals } = await import("./services/strategicProposals");
    const proposals = await listPendingProposals();
    res.json({ proposals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/strategic-proposals/month/:monthKey", requireFounder, async (req: Request, res: Response) => {
  try {
    const { listSynthesizedForMonth } = await import("./services/strategicProposals");
    const proposals = await listSynthesizedForMonth(routeParam(req.params.monthKey));
    res.json({ proposals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

async function handleStrategicProposalAction(
  req: any,
  res: Response,
  action: "approved" | "rejected",
) {
  const id = parseInt(routeParam(req.params.id), 10);
  if (!Number.isFinite(id)) {
    return Errors.badRequest(res, "Invalid id");
  }
  try {
    const { resolveProposal } = await import("./services/strategicProposals");
    const { db } = await import("./db");
    const { strategicProposals } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");

    // Pre-flight: confirm the proposal exists so we return 404 instead of
    // an opaque 500 when the founder clicks an approve button after the
    // row was archived in a prior run.
    const [existing] = await db
      .select({ id: strategicProposals.id, status: strategicProposals.status })
      .from(strategicProposals)
      .where(eq(strategicProposals.id, id))
      .limit(1);
    if (!existing) {
      return Errors.notFound(res, `Strategic proposal #${id}`);
    }

    const feedback = (typeof req.body?.feedback === "string" ? req.body.feedback : "") || undefined;
    const userId = req.permissionContext?.userId ?? req.user?.email ?? "founder";
    await resolveProposal(id, action, feedback, userId);
    res.json({ ok: true, id, previousStatus: existing.status, newStatus: action });
  } catch (err: any) {
    logger.error("[strategic-proposals] action failed", err, {
      metadata: { action, id, userId: req.user?.email ?? null, msg: err?.message ?? String(err) },
    });
    Errors.internal(res, err);
  }
}

router.post("/strategic-proposals/:id/approve", requireFounder, async (req: any, res: Response) => {
  await handleStrategicProposalAction(req, res, "approved");
});

router.post("/strategic-proposals/:id/reject", requireFounder, async (req: any, res: Response) => {
  await handleStrategicProposalAction(req, res, "rejected");
});

router.post("/strategic-proposals/run-weekly", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { runWeeklyProposals } = await import("./services/strategicProposals");
    const result = await runWeeklyProposals();
    res.json(result);
  } catch (err: any) {
    logger.error("[strategic-proposals weekly] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

router.post("/strategic-proposals/run-synthesis", requireFounder, async (req: Request, res: Response) => {
  try {
    const { runMonthlySynthesis } = await import("./services/strategicProposals");
    const result = await runMonthlySynthesis(req.body?.monthKey);
    res.json(result);
  } catch (err: any) {
    logger.error("[strategic-proposals synth] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ── Calibration (self-awareness) ────────────────────────────────────

router.get("/calibration", requireFounder, async (req: Request, res: Response) => {
  try {
    const { computeCalibration } = await import("./services/calibration");
    const windowDays = parseInt((req.query.windowDays as string) ?? "60", 10);
    const report = await computeCalibration("all", Number.isFinite(windowDays) ? windowDays : 60);
    res.json(report);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/calibration/:agentCodename", requireFounder, async (req: Request, res: Response) => {
  try {
    const { computeCalibration } = await import("./services/calibration");
    const windowDays = parseInt((req.query.windowDays as string) ?? "60", 10);
    const report = await computeCalibration(
      routeParam(req.params.agentCodename),
      Number.isFinite(windowDays) ? windowDays : 60,
    );
    res.json(report);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Founder settings (customization center) ─────────────────────────

router.get("/settings", requireFounder, async (_req: Request, res: Response) => {
  try {
    // P12-1b: reads resolve through the canonical registry (settings.ts).
    // KNOBS is still the definition catalog for this UI surface (key,
    // valueType, string default, range, units) — founderSettings.ts
    // itself is retired in P12-1d. The response shape is unchanged:
    // { settings: [{ key, value: string, source, definition }] }.
    const { getSetting, getSettingRow } = await import("./services/settings");
    const { KNOBS } = await import("./services/founderSettings");
    const settings = await Promise.all(
      KNOBS.map(async (def) => {
        const typedDefault =
          def.valueType === "number"
            ? Number(def.defaultValue)
            : def.valueType === "boolean"
              ? def.defaultValue === "true"
              : def.defaultValue;
        const row = await getSettingRow(def.key);
        const typed = await getSetting<unknown>(def.key, typedDefault);
        const value =
          typed === null || typed === undefined
            ? def.defaultValue
            : typeof typed === "string"
              ? typed
              : typeof typed === "number" || typeof typed === "boolean"
                ? String(typed)
                : JSON.stringify(typed);
        // Canonical source mapping: a row the founder actually changed
        // (lastChangedBy set) is "founder"; an untouched seed row shadowed
        // by a registered env fallback is "env"; anything else is the
        // seeded "default".
        const source: "founder" | "env" | "default" = row?.lastChangedBy
          ? "founder"
          : def.envFallback && process.env[def.envFallback]
            ? "env"
            : "default";
        return { key: def.key, value, source, definition: def };
      }),
    );
    res.json({ settings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/settings/:key", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    // P12-1b: writes go through canonical settings.setSetting (seeded-key
    // guard + founder_audit row). The KNOBS validation below runs FIRST
    // with the exact checks/messages founderSettings.setSetting used, so
    // the founder-facing contract is unchanged. One named exception:
    // archival.horizon_days — the canonical catalog's validRange is
    // 30–730 vs the KNOBS 7–3650 (contradiction named in P12-1a, left
    // unresolved by ruling), so canonical validation additionally
    // rejects 7–29 / 731–3650 writes the old path accepted.
    const { setSetting, SettingsValidationError } = await import("./services/settings");
    const { KNOBS } = await import("./services/founderSettings");
    const key = routeParam(req.params.key);
    const def = KNOBS.find((k) => k.key === key);
    if (!def) {
      return Errors.notFound(res, "setting", { details: { code: "unknown_setting" } });
    }
    // The refusals below are the route's own words about a catalogued knob
    // (its key, its bounds), answered directly — never a caught error's text.
    const value = String(req.body?.value ?? "");
    let typed: unknown = value;
    if (def.valueType === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) return Errors.badRequest(res, `${def.key} requires a numeric value`, { code: "not_a_number" });
      if (def.min != null && n < def.min) return Errors.badRequest(res, `${def.key} minimum is ${def.min}`, { code: "below_min" });
      if (def.max != null && n > def.max) return Errors.badRequest(res, `${def.key} maximum is ${def.max}`, { code: "above_max" });
      typed = n;
    } else if (def.valueType === "boolean") {
      if (value !== "true" && value !== "false") return Errors.badRequest(res, `${def.key} requires true|false`, { code: "not_a_boolean" });
      typed = value === "true";
    }
    const userId = req.permissionContext?.userId ?? "founder";
    try {
      await setSetting({ key, value: typed, founderId: userId });
    } catch (err) {
      // The canonical catalog's own range (P12-1a) can be stricter than the
      // knob's: a catalog refusal is the founder's input, so a 400 in fixed
      // copy. Anything else — an unseeded key, a database fault — is a 500.
      if (err instanceof SettingsValidationError) {
        return Errors.badRequest(res, SETTING_OUTSIDE_CATALOG_COPY, { code: "outside_catalog_range" });
      }
      throw err;
    }
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Tool proposals (capability growth) ──────────────────────────────

router.get("/tool-proposals", requireFounder, async (req: Request, res: Response) => {
  try {
    const { listToolProposals } = await import("./services/toolProposals");
    const status = req.query.status as any;
    const proposals = await listToolProposals(status);
    res.json({ proposals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/tool-proposals/:id/resolve", requireFounder, async (req: any, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { resolveToolProposal } = await import("./services/toolProposals");
    const status = req.body?.status as "approved" | "rejected" | "building" | "shipped";
    if (!["approved", "rejected", "building", "shipped"].includes(status))
      return Errors.badRequest(res, "Invalid status");
    const userId = req.permissionContext?.userId ?? "founder";
    await resolveToolProposal(id, status, req.body?.notes, userId);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Action previews (supervise-in-real-time) ────────────────────────

router.get("/action-previews", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listPendingPreviews, listRecentPreviews } = await import("./services/actionPreview");
    const [pending, recent] = await Promise.all([listPendingPreviews(), listRecentPreviews()]);
    res.json({ pending, recent });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/action-previews/:id/cancel", requireFounder, async (req: any, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { cancelPreview } = await import("./services/actionPreview");
    const userId = req.permissionContext?.userId ?? "founder";
    // A cancel that changed nothing must not read as a cancel: the action is
    // already executing or finished (DEFECT-0134).
    const cancelled = await cancelPreview(id, userId, req.body?.reason);
    if (!cancelled) {
      return sendError(res, 409, "PREVIEW_NOT_PENDING", "This action is no longer pending — it is already executing or finished, so it was not cancelled.");
    }
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Onboarding autonomy ─────────────────────────────────────────────

router.get("/onboarding/journeys", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listJourneys, getActivationStats } = await import("./services/onboardingAutonomy");
    const [journeys, stats] = await Promise.all([listJourneys(), getActivationStats()]);
    res.json({ journeys, stats });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/onboarding/journeys/:orgId", requireFounder, async (req: Request, res: Response) => {
  try {
    const orgId = parseInt(routeParam(req.params.orgId), 10);
    if (!Number.isFinite(orgId)) return Errors.badRequest(res, "Invalid orgId");
    const { getJourneyDetail } = await import("./services/onboardingAutonomy");
    const detail = await getJourneyDetail(orgId);
    if (!detail) return Errors.notFound(res, "No journey for that org");
    res.json(detail);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/onboarding/sweep-now", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { sweepAndFireDueSteps } = await import("./services/onboardingAutonomy");
    const result = await sweepAndFireDueSteps();
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Expansion radar ─────────────────────────────────────────────────

router.get("/expansion", requireFounder, async (req: Request, res: Response) => {
  try {
    const { listExpansionCandidates } = await import("./services/expansionRadar");
    const status = req.query.status as string | undefined;
    const candidates = await listExpansionCandidates(status);
    res.json({ candidates });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/expansion/run-now", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { runWeeklyExpansionScan } = await import("./services/expansionRadar");
    const result = await runWeeklyExpansionScan();
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/expansion/:id/resolve", requireFounder, async (req: any, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const status = req.body?.status as any;
    if (!["approved", "rejected", "offered", "converted", "declined"].includes(status))
      return Errors.badRequest(res, "Invalid status");
    const { resolveExpansionCandidate } = await import("./services/expansionRadar");
    const userId = req.permissionContext?.userId ?? "founder";
    await resolveExpansionCandidate(id, status, req.body?.notes, userId);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Unified founder todo ────────────────────────────────────────────

router.get("/todo", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { getFounderTodos } = await import("./services/founderTodo");
    // Cascade-aware annotations need an orgId. Founder is org-scoped via
    // their session — use it if present so the feed surfaces autoResolveCandidate
    // hints; falls back gracefully to plain feed if missing.
    const orgId = req.organization?.id ?? req.organizationId;
    const limit = req.query.limit ? Math.min(200, Number(req.query.limit)) : 100;
    const report = await getFounderTodos(orgId, limit);

    // F-D #3 — merge action-queue items into the unified feed with
    // `source: 'action-queue' | 'todo'` provenance tags so the founder
    // sees a single ranked list. The legacy /api/founder/action-queue
    // endpoint stays live for one release while client-side merges
    // settle.
    try {
      const { getActionQueueAsTodos } = await import("./services/founderActionQueue");
      const actionQueueItems = await getActionQueueAsTodos();
      const taggedTodoItems = report.items.map((it) => ({ ...it, source: "todo" as const }));
      const merged = [...taggedTodoItems, ...actionQueueItems].sort((a, b) => b.urgency - a.urgency);
      const limited = merged.slice(0, limit);
      const acByType = actionQueueItems.reduce<Record<string, number>>((acc, it) => {
        acc[it.type] = (acc[it.type] ?? 0) + 1;
        return acc;
      }, {});
      res.json({
        ...report,
        items: limited,
        total: limited.length,
        sources: {
          todo: taggedTodoItems.length,
          actionQueue: actionQueueItems.length,
        },
        byType: { ...report.byType, ...acByType },
      });
      return;
    } catch (err: any) {
      // Don't let action-queue failures block the todo feed.
      logger.warn("[founder-todo] Action-queue merge failed", { metadata: { detail: err.message } });
      res.json(report);
      return;
    }
  } catch (err: any) {
    logger.error("[founder-todo] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ── Agent LLM traces — action-replay ────────────────────────────────

// GET /traces?agent=pax&limit=50 — list recent traces (metadata only)
router.get("/traces", requireFounder, async (req: Request, res: Response) => {
  try {
    const agent = typeof req.query.agent === "string" ? req.query.agent : undefined;
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
    const { listRecentTraces } = await import("./services/agentLlmTraces");
    const rows = await listRecentTraces({
      agentCodename: agent,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    res.json({ traces: rows });
  } catch (err: any) {
    logger.error("[traces list] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// GET /traces/:id — full trace including prompt + response text
router.get("/traces/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { getTraceById } = await import("./services/agentLlmTraces");
    const trace = await getTraceById(id);
    if (!trace) return Errors.notFound(res, "Trace");
    res.json({ trace });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Agent memory consolidation ──────────────────────────────────────

router.get("/agent-memory", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listAllNotes } = await import("./services/agentMemoryConsolidation");
    const notes = await listAllNotes();
    res.json({ notes });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/agent-memory/run-now", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { runWeeklyMemoryConsolidation } = await import("./services/agentMemoryConsolidation");
    const result = await runWeeklyMemoryConsolidation();
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Provider intelligence ───────────────────────────────────────────

router.get("/providers", requireFounder, async (req: Request, res: Response) => {
  try {
    const { getProviderSummary } = await import("./services/providerIntelligence");
    const windowDays = parseInt((req.query.windowDays as string) ?? "30", 10);
    const summary = await getProviderSummary(Number.isFinite(windowDays) ? windowDays : 30);
    res.json(summary);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── Decision experiments ────────────────────────────────────────────

router.get("/experiments", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { listExperiments } = await import("./services/decisionExperiments");
    const experiments = await listExperiments();
    res.json({ experiments });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/experiments/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { analyzeExperiment } = await import("./services/decisionExperiments");
    const analysis = await analyzeExperiment(id);
    if (!analysis) return Errors.notFound(res, "Not found");
    res.json(analysis);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments", requireFounder, async (req: Request, res: Response) => {
  try {
    // The body is parsed before the service sees it: an unparsed body used to
    // reach createExperiment, so a missing `variants` came back as a 400 in
    // the runtime's words ("Cannot read properties of undefined").
    const parsed = experimentInputSchema.safeParse(req.body);
    if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
    const { createExperiment } = await import("./services/decisionExperiments");
    const id = await createExperiment(parsed.data);
    res.json({ id });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments/:id/start", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { startExperiment } = await import("./services/decisionExperiments");
    await startExperiment(id);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments/:id/pause", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    const { pauseExperiment } = await import("./services/decisionExperiments");
    await pauseExperiment(id);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments/:id/complete", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    const { completeExperiment } = await import("./services/decisionExperiments");
    if (!req.body?.winningVariant) return Errors.badRequest(res, "winningVariant required");
    await completeExperiment(id, req.body.winningVariant, req.body.notes);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments/:id/abort", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    const { abortExperiment } = await import("./services/decisionExperiments");
    await abortExperiment(id, req.body?.notes);
    res.json({ ok: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/experiments/sweep-now", requireFounder, async (_req: Request, res: Response) => {
  try {
    const { sweepAndAutoComplete } = await import("./services/decisionExperiments");
    const result = await sweepAndAutoComplete();
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ── System trends (meta-observability) ──────────────────────────────

router.get("/system-trends", requireFounder, async (req: Request, res: Response) => {
  try {
    const { computeSystemTrends } = await import("./services/systemTrends");
    const windowDays = parseInt((req.query.windowDays as string) ?? "90", 10);
    const report = await computeSystemTrends(Number.isFinite(windowDays) ? windowDays : 90);
    res.json(report);
  } catch (err: any) {
    logger.error("[system-trends] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ── Global search (command palette) ─────────────────────────────────
// One endpoint backs the ⌘K palette across every founder-side entity.

router.get("/search", requireFounder, async (req: Request, res: Response) => {
  try {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 1) return res.json({ groups: [] });
    const like = `%${q}%`;

    const [decisions, agents, orgs, letters, proposals] = await Promise.all([
      db
        .select({
          id: decisionsInboxItems.id,
          label: decisionsInboxItems.recommendedActionLabel,
          itemType: decisionsInboxItems.itemType,
          status: decisionsInboxItems.status,
          agent: decisionsInboxItems.ownerAgentCodename,
          organizationId: decisionsInboxItems.organizationId,
          urgencyScore: decisionsInboxItems.urgencyScore,
          createdAt: decisionsInboxItems.createdAt,
        })
        .from(decisionsInboxItems)
        .where(
          sql`${decisionsInboxItems.recommendedActionLabel} ILIKE ${like}
            OR ${decisionsInboxItems.ownerAgentCodename} ILIKE ${like}
            OR ${decisionsInboxItems.itemType} ILIKE ${like}`,
        )
        .orderBy(desc(decisionsInboxItems.createdAt))
        .limit(8),
      db
        .select({
          codename: companyAgents.codename,
          title: companyAgents.title,
          wing: companyAgents.wing,
          trustScore: companyAgents.trustScore,
        })
        .from(companyAgents)
        .where(
          sql`${companyAgents.codename} ILIKE ${like}
            OR ${companyAgents.title} ILIKE ${like}
            OR ${companyAgents.wing} ILIKE ${like}`,
        )
        .limit(6),
      db
        .select({
          id: organizations.id,
          name: organizations.name,
          slug: organizations.slug,
          subscriptionTier: organizations.subscriptionTier,
          subscriptionStatus: organizations.subscriptionStatus,
        })
        .from(organizations)
        .where(
          sql`${organizations.name} ILIKE ${like} OR ${organizations.slug} ILIKE ${like}`,
        )
        .limit(6),
      (async () => {
        const { founderLetters } = await import("@shared/schema");
        return db
          .select({
            monthKey: founderLetters.monthKey,
            status: founderLetters.status,
            generatedAt: founderLetters.generatedAt,
          })
          .from(founderLetters)
          .where(sql`${founderLetters.monthKey} ILIKE ${like} OR ${founderLetters.letterMarkdown} ILIKE ${like}`)
          .orderBy(desc(founderLetters.generatedAt))
          .limit(4);
      })(),
      (async () => {
        const { strategicProposals } = await import("@shared/schema");
        return db
          .select({
            id: strategicProposals.id,
            title: strategicProposals.title,
            category: strategicProposals.category,
            status: strategicProposals.status,
            proposedBy: strategicProposals.proposedBy,
            monthKey: strategicProposals.monthKey,
          })
          .from(strategicProposals)
          .where(
            sql`${strategicProposals.title} ILIKE ${like} OR ${strategicProposals.rationale} ILIKE ${like}`,
          )
          .orderBy(desc(strategicProposals.createdAt))
          .limit(5);
      })(),
    ]);

    res.json({
      groups: [
        { key: "decisions", label: "Decisions", items: decisions },
        { key: "agents", label: "Agents", items: agents },
        { key: "organizations", label: "Organizations", items: orgs },
        { key: "letters", label: "Founder letters", items: letters },
        { key: "proposals", label: "Strategic proposals", items: proposals },
      ].filter((g) => g.items.length > 0),
    });
  } catch (err: any) {
    logger.error("[search] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Single-decision detail fetch with full contextBundle, for the
// "expand row" interaction on the founder decisions page.
router.get("/decision-log/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const [row] = await db
      .select()
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.id, id))
      .limit(1);
    if (!row) return Errors.notFound(res, "Decision");
    res.json({ decision: row });
  } catch (err: any) {
    logger.error("[decision-log detail] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// Reverse an auto-handled decision — flips its status to rejected
// and records a founder_override_action so the learning loop can
// pick it up. The underlying action may not be reversible (a Stripe
// charge is a Stripe charge) — that's why the endpoint is named
// "reverse": it records your objection, so the executor stops doing
// the same thing, not that it rolls back the side effect.
router.post("/decision-log/:id/reverse", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid id");
    const { reason } = req.body as { reason?: string };
    const [row] = await db
      .select()
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.id, id))
      .limit(1);
    if (!row) return Errors.notFound(res, "Decision");
    if (row.itemType === "cmo_ad_review") return sendError(res, 409, "CMO_REVIEW_REQUIRED", "Use /founder/cmo video review and publishing controls to pause queued work");
    await db
      .update(decisionsInboxItems)
      .set({
        status: "rejected",
        founderOverrideAction: "reverse",
        founderModification: reason?.slice(0, 1000) || "founder reversed an auto-handled decision",
        resolvedAt: clock.now(),
        resolvedBy: "founder",
        updatedAt: clock.now(),
      })
      .where(eq(decisionsInboxItems.id, id));
    // Feed the reversal back into the learning loop.
    try {
      await learnFromOverride({
        agentCodename: row.ownerAgentCodename || "autonomous_executor",
        actionName: row.itemType || "decision",
        originalRecommendation: row.recommendedActionLabel || row.sophieAnalysis || "",
        ceoOverrideAction: "reverse",
        ceoOverrideNotes: reason || "",
        decisionId: id,
      });
    } catch {
      /* non-fatal */
    }
    res.json({ success: true });
  } catch (err: any) {
    logger.error("[decision-log reverse] Error", undefined, { metadata: { detail: err.message } });
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DECISIONS WITH DEFAULTS + SAFE WHEN AWAY (self-operation, 2026-12-18)
//
// Per decision class: "apply the recommendation automatically after N days if
// I haven't acted" — default OFF, eligible classes only (the server refuses to
// switch on a hard-stop or founder-tap-only class, and the job re-derives
// eligibility every pass regardless of what the stored policy says). Plus the founder's
// away posture and the queue held for the founder while away.
// ─────────────────────────────────────────────────────────────────────────────

router.get("/decision-defaults", requireFounder, async (_req: Request, res: Response) => {
  try {
    const [classes, away] = await Promise.all([listDecisionDefaults(), awayStatus()]);
    const held = await heldForFounder(away.away ? away.lastActivityAt : null);
    res.json({ classes, away, held });
  } catch (err) {
    Errors.internal(res, err);
  }
});

const decisionDefaultPatchSchema = z.object({
  enabled: z.boolean().optional(),
  afterDays: z.number().int().min(DEFAULT_APPLY_MIN_DAYS).max(DEFAULT_APPLY_MAX_DAYS).optional(),
  okWhileAway: z.boolean().optional(),
}).strict();

router.put("/decision-defaults/:itemType", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const itemType = routeParam(req.params.itemType);
    if (!/^[a-z0-9_]{1,80}$/.test(itemType)) return Errors.badRequest(res, "Invalid decision class");
    const parsed = decisionDefaultPatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
    try {
      const policy = await setDecisionDefault(itemType, parsed.data, getUserId(req));
      res.json({ itemType, policy });
    } catch (err) {
      // Fixed copy: the per-class reason is already on the eligibility view
      // (GET /decision-defaults), so the refusal never echoes caught text.
      if (err instanceof DefaultApplyIneligibleError) {
        return Errors.forbidden(res, "This decision class can't be applied by default. Its reason is shown on the decision-defaults list.");
      }
      throw err;
    }
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/decision-defaults/enable-all-eligible", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const parsed = z.object({ afterDays: z.number().int().min(DEFAULT_APPLY_MIN_DAYS).max(DEFAULT_APPLY_MAX_DAYS).optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
    const enabled = await enableAllEligibleDefaults(getUserId(req), parsed.data.afterDays);
    res.json({ enabled });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.put("/away-posture", requireFounder, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const parsed = z.object({ awayAfterDays: z.number().int().min(FOUNDER_AWAY_AFTER_DAYS_MIN).max(FOUNDER_AWAY_AFTER_DAYS_MAX) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
    const awayAfterDays = await setAwayAfterDays(parsed.data.awayAfterDays, getUserId(req));
    res.json({ awayAfterDays });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// SOPHIE ACTIVITY LOG
// ─────────────────────────────────────────────────────────────────────────────

router.get("/sophie-activity", requireFounder, async (req: Request, res: Response) => {
  try {
    const hours = parseInt((req.query.hours as string) ?? "24");
    const since = new Date(clock.nowMs() - hours * 60 * 60 * 1000);

    const autoResolved = await db.query.supportTickets.findMany({
      where: and(
        sql`${supportTickets.resolvedAt} IS NOT NULL`,
        gte(supportTickets.resolvedAt, since),
        eq(supportTickets.assignedAgent, "sophie"),
      ),
      orderBy: desc(supportTickets.resolvedAt),
      limit: 50,
    });

    res.json({
      autoResolutions: autoResolved,
      count: autoResolved.length,
      windowHours: hours,
    });
  } catch (err: any) {
    logger.error("[sophie-activity] Error", undefined, { metadata: { detail: err.message } });
    res.json({ autoResolutions: [], count: 0, windowHours: 24 });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// JOB QUEUE HEALTH
// ─────────────────────────────────────────────────────────────────────────────

const KNOWN_JOBS = [
  { name: "lead_nurturing", displayName: "Lead Nurturing", expectedIntervalMs: 5 * 60 * 1000 },
  { name: "campaign_optimizer", displayName: "Campaign Optimizer", expectedIntervalMs: 5 * 60 * 1000 },
  { name: "finance_agent", displayName: "Finance Agent", expectedIntervalMs: 5 * 60 * 1000 },
  { name: "api_queue", displayName: "API Queue", expectedIntervalMs: 10 * 1000 },
  { name: "alerting", displayName: "Alerting", expectedIntervalMs: 60 * 1000 },
  { name: "digest", displayName: "Customer Digest", expectedIntervalMs: 60 * 60 * 1000 },
  { name: "sequences", displayName: "Sequences", expectedIntervalMs: 5 * 60 * 1000 },
  { name: "scheduled_tasks", displayName: "Scheduled Tasks", expectedIntervalMs: 60 * 1000 },
  { name: "job_queue_worker", displayName: "Job Queue Worker", expectedIntervalMs: 60 * 1000 },
  { name: "deal_hunter_scraping", displayName: "Deal Hunter Scraping", expectedIntervalMs: 60 * 60 * 1000 },
  { name: "distress_recalculation", displayName: "Distress Recalculation", expectedIntervalMs: 60 * 60 * 1000 },
  { name: "voice_learning_refresh", displayName: "Voice Learning Refresh", expectedIntervalMs: 12 * 60 * 60 * 1000 },
  { name: "realtime_alert_sync", displayName: "Realtime Alert Sync", expectedIntervalMs: 5 * 60 * 1000 },
  { name: "county_assessor_ingest", displayName: "County Market Intelligence", expectedIntervalMs: 24 * 60 * 60 * 1000 },
  { name: "autonomous_deal_machine", displayName: "Autonomous Deal Machine", expectedIntervalMs: 60 * 60 * 1000 },
  { name: "revenue_protection", displayName: "Revenue Protection", expectedIntervalMs: 6 * 60 * 60 * 1000 },
];

router.get("/job-health", requireFounder, async (req: Request, res: Response) => {
  try {
    const now = clock.nowMs();

    const jobs = await Promise.all(KNOWN_JOBS.map(async (job) => {
      const lastSuccess = await db.query.jobHealthLogs.findFirst({
        where: and(eq(jobHealthLogs.jobName, job.name), eq(jobHealthLogs.status, "success")),
        orderBy: desc(jobHealthLogs.runStartedAt),
      });
      const lastFailure = await db.query.jobHealthLogs.findFirst({
        where: and(eq(jobHealthLogs.jobName, job.name), eq(jobHealthLogs.status, "failed")),
        orderBy: desc(jobHealthLogs.runStartedAt),
      });
      const consecutiveFailures = await db.select({ c: count() })
        .from(jobHealthLogs)
        .where(and(
          eq(jobHealthLogs.jobName, job.name),
          eq(jobHealthLogs.status, "failed"),
          lastSuccess ? gte(jobHealthLogs.runStartedAt, lastSuccess.runStartedAt) : sql`1=1`,
        ));

      const failCount = Number(consecutiveFailures[0]?.c ?? 0);
      const lastSuccessMs = lastSuccess?.runStartedAt ? new Date(lastSuccess.runStartedAt).getTime() : null;
      const overdue = lastSuccessMs ? (now - lastSuccessMs) > 2 * job.expectedIntervalMs : true;
      const minutesSinceLastRun = lastSuccessMs ? Math.floor((now - lastSuccessMs) / 60000) : null;

      let status: "healthy" | "warning" | "failing" | "overdue" | "unknown" = "unknown";
      if (failCount >= 3) status = "failing";
      else if (failCount >= 1) status = "warning";
      else if (overdue && lastSuccessMs !== null) status = "overdue";
      else if (!overdue && failCount === 0) status = "healthy";

      return {
        jobName: job.name,
        displayName: job.displayName,
        status,
        lastSuccessAt: lastSuccess?.runStartedAt ?? null,
        lastFailureAt: lastFailure?.runStartedAt ?? null,
        minutesSinceLastRun,
        consecutiveFailures: failCount,
        lastErrorMessage: lastFailure?.errorMessage ?? null,
        expectedIntervalMs: job.expectedIntervalMs,
        overdue,
      };
    }));

    const unhealthyCount = jobs.filter(j => j.status !== "healthy" && j.status !== "unknown").length;
    const overallStatus = unhealthyCount === 0 ? "healthy" : unhealthyCount <= 2 ? "degraded" : "critical";

    res.json({ jobs, overallStatus, unhealthyCount, totalJobs: jobs.length });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/job-health/:jobName/restart", requireFounder, async (req: Request, res: Response) => {
  // Async stub — actual restart logic would depend on job infrastructure
  const jobName = routeParam(req.params.jobName);
  res.status(202).json({ accepted: true, jobName, message: "Restart signal queued (manual restart via PM2 or Fly.io restart command required)" });
});

// ─────────────────────────────────────────────────────────────────────────────
// REVENUE PROTECTION
// ─────────────────────────────────────────────────────────────────────────────

router.get("/revenue-protection", requireFounder, async (req: Request, res: Response) => {
  try {
    // Pillar 8.6 — revenue protection roll-up is pure-read, route to replica.
    const reader = await dbForReads("founder.intelligence.revenue-protection");

    const riskDistribution = await reader.select({
      band: churnRiskScores.riskBand,
      count: count(),
    })
      .from(churnRiskScores)
      .groupBy(churnRiskScores.riskBand);

    const recentInterventions = await db.query.revenueProtectionInterventions.findMany({
      orderBy: desc(revenueProtectionInterventions.createdAt),
      limit: 20,
    });

    // MRR at risk = the canonical per-org list-price MRR (liveMrrDetail's
    // perOrgCents — the same price table, not a second one) summed over the
    // orgs in the red/critical bands. An at-risk org that is not active has a
    // genuine list-price MRR of 0. If the MRR cannot be read the figure is
    // null ("not measured"); it used to be a hard-coded 0 presented as a
    // measurement, which read as "nothing at risk".
    const atRiskOrgIds = await reader.select({ orgId: churnRiskScores.organizationId })
      .from(churnRiskScores)
      .where(sql`${churnRiskScores.riskBand} IN ('red', 'critical')`);
    let mrrAtRiskCents: number | null = null;
    try {
      const { perOrgCents } = await liveMrrDetail();
      // An at-risk org missing from perOrgCents is not active: its list-price MRR is a real 0.
      mrrAtRiskCents = [...new Set(atRiskOrgIds.map((r) => r.orgId))]
        .reduce((sum, id) => sum + (perOrgCents.get(id) ?? 0), 0);
    } catch (mrrErr) {
      logger.warn("[revenue-protection] list-price MRR unreadable; MRR at risk not measured", {
        metadata: { error: mrrErr instanceof Error ? mrrErr.message : String(mrrErr) },
      });
    }

    res.json({
      riskDistribution,
      recentInterventions,
      mrrAtRiskCents,
      mrrAtRiskOrgs: new Set(atRiskOrgIds.map((r) => r.orgId)).size,
      mrrBasis: LIST_PRICE_MRR_BASIS,
      mrrLabel: LIST_PRICE_MRR_LABEL,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// FOUNDER DIGEST
// ─────────────────────────────────────────────────────────────────────────────

router.post("/digest/generate", requireFounder, async (req: Request, res: Response) => {
  try {
    const result = await founderDigestService.generate();
    res.json(result);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/digest/history", requireFounder, async (req: Request, res: Response) => {
  try {
    const history = await founderDigestService.getRecentHistory(30);
    res.json(history);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// BUSINESS INTELLIGENCE
// ─────────────────────────────────────────────────────────────────────────────

router.get("/business-intelligence", requireFounder, async (req: Request, res: Response) => {
  try {
    const now = clock.now();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

    // Pillar 8.6 — BI roll-up is pure analytics, route to replica.
    const reader = await dbForReads("founder.intelligence.business");

    // MRR is liveMrrDetail(): list price over active orgs, billed not
    // collected, rendered with its label. This used to SUM a column
    // organizations does not have, so the whole handler threw on every call.
    // Unreadable is null (not measured), never $0.
    let mrrCents: number | null = null;
    try {
      mrrCents = (await liveMrrDetail()).cents;
    } catch (mrrErr) {
      logger.warn("[business-intelligence] list-price MRR unreadable; not measured", {
        metadata: { error: mrrErr instanceof Error ? mrrErr.message : String(mrrErr) },
      });
    }
    const arrCents = mrrCents == null ? null : mrrCents * 12;

    // Churn rate: cancellations last 30d / active orgs
    const activeLast30 = await reader.select({ c: count() })
      .from(organizations)
      .where(sql`${organizations.subscriptionStatus} IN ('active', 'trialing')`);
    const cancellationsLast30 = await reader.select({ c: count() })
      .from(subscriptionEvents)
      .where(and(
        eq(subscriptionEvents.eventType, SUBSCRIPTION_EVENT.cancel),
        gte(subscriptionEvents.createdAt, thirtyDaysAgo),
      ));
    const activeCount = Number(activeLast30[0]?.c ?? 1);
    const cancelCount = Number(cancellationsLast30[0]?.c ?? 0);
    const churnRate = activeCount > 0 ? (cancelCount / activeCount) * 100 : 0;

    // NRR is NOT MEASURED. It needs the revenue moved by upgrades, downgrades
    // and cancellations over the period, and subscription_events records
    // tiers, not amounts. The old figure hard-coded upgrades and downgrades to
    // 0, priced each cancellation at today's average MRR, and returned 100%
    // when MRR was 0 — a number with no measurement behind it.
    const nrr: number | null = null;

    // Customer health distribution from churnRiskScores
    const healthDist = await reader.select({ band: churnRiskScores.riskBand, count: count() })
      .from(churnRiskScores)
      .groupBy(churnRiskScores.riskBand);

    res.set("Cache-Control", "max-age=3600");
    res.json({
      arrCents,
      mrrCents,
      mrrBasis: LIST_PRICE_MRR_BASIS,
      mrrLabel: LIST_PRICE_MRR_LABEL,
      churnRate: Math.round(churnRate * 100) / 100,
      nrr,
      nrrNote: "Not measured: subscription events record tier changes, not the revenue they moved.",
      customerHealthDistribution: healthDist,
      // LTV:CAC requires founder-entered CAC — return placeholder
      ltvCac: { ltv: null, cac: null, ratio: null, note: "Enter CAC in org settings to enable LTV:CAC" },
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/company-briefing
// The Sovereign Company Protocol — CEO Briefing
// Aggregates all agent reports into a single synthesized company status
// ─────────────────────────────────────────────────────────────────────────────

router.post("/company-briefing", requireFounder, async (req: Request, res: Response) => {
  try {
    // Check for cached briefing (generated within last 2 hours)
    const twoHoursAgo = new Date(clock.nowMs() - 2 * 60 * 60 * 1000);
    const cached = await db.select()
      .from(companyBriefingCache)
      .where(gte(companyBriefingCache.generatedAt, twoHoursAgo))
      .orderBy(desc(companyBriefingCache.generatedAt))
      .limit(1);

    if (cached.length > 0 && !req.body?.forceRefresh) {
      return res.json(cached[0].briefingData);
    }

    const now = clock.now();
    const yesterday = new Date(now.getTime() - 86400000);

    // 1. Fetch all agents
    const agents = await companyAgentService.getAllIncludingPaused();

    // 2. Gather platform-wide context data in parallel
    const [
      orgStats,
      openTickets,
      criticalAlerts,
      pendingDecisions,
      recentJobHealth,
      recentMessages,
    ] = await Promise.allSettled([
      db.select({
        total: count(),
        active: sql<number>`count(*) filter (where subscription_status = 'active')`,
        paying: sql<number>`count(*) filter (where subscription_tier not in ('free') and subscription_status = 'active')`,
      }).from(organizations),

      db.select({ count: count() })
        .from(supportTickets)
        .where(eq(supportTickets.status, "open")),

      db.select({ count: count() })
        .from(systemAlerts)
        .where(and(
          eq(systemAlerts.severity, "critical"),
          gte(systemAlerts.createdAt, yesterday),
        )),

      db.select()
        .from(decisionsInboxItems)
        .where(eq(decisionsInboxItems.status, "pending"))
        .orderBy(desc(decisionsInboxItems.urgencyScore))
        .limit(10),

      db.select()
        .from(jobHealthLogs)
        .where(gte(jobHealthLogs.runStartedAt, yesterday))
        .orderBy(desc(jobHealthLogs.runStartedAt))
        .limit(50),

      agentCommsService.getRecentMessages(yesterday, 50),
    ]);

    const orgData = orgStats.status === "fulfilled" ? orgStats.value[0] : { total: 0, active: 0, paying: 0 };
    const ticketCount = openTickets.status === "fulfilled" ? openTickets.value[0]?.count || 0 : 0;
    const alertCount = criticalAlerts.status === "fulfilled" ? criticalAlerts.value[0]?.count || 0 : 0;
    const decisions = pendingDecisions.status === "fulfilled" ? pendingDecisions.value : [];
    const jobLogs = recentJobHealth.status === "fulfilled" ? recentJobHealth.value : [];
    const commsMessages = recentMessages.status === "fulfilled" ? recentMessages.value : [];

    // Count job health
    const jobsHealthy = jobLogs.filter((j: any) => j.status === "success").length;
    const jobsFailed = jobLogs.filter((j: any) => j.status === "failed").length;

    // 3. Generate reports for each agent with relevant context
    const contextByAgent: Record<string, Record<string, any>> = {
      atlas_cto: { jobsHealthy, jobsFailed, totalJobs: jobLogs.length },
      sophie_csm: { openTickets: ticketCount, totalOrgs: orgData.total },
      forge_revenue: { payingOrgs: orgData.paying, activeOrgs: orgData.active, totalOrgs: orgData.total },
      beacon_marketing: { totalOrgs: orgData.total, activeOrgs: orgData.active },
      sentinel_devops: { jobsHealthy, jobsFailed, criticalAlerts: alertCount },
      ledger_finance: { payingOrgs: orgData.paying },
      shield_legal: {},
      oracle_analytics: { totalOrgs: orgData.total, payingOrgs: orgData.paying, activeOrgs: orgData.active },
      compass_pm: {},
      crucible_qa: { jobsHealthy, jobsFailed },
    };

    const agentReports = await Promise.allSettled(
      agents
        .filter(a => a.status === "active")
        .map(agent =>
          companyAgentService.generateReport(
            agent.codename,
            contextByAgent[agent.codename] || {}
          )
        )
    );

    const reports = agentReports
      .filter((r): r is PromiseFulfilledResult<any> => r.status === "fulfilled")
      .map(r => r.value);

    // 4. Build overnight activity from agent messages
    const overnightActivity = agents
      .filter(a => a.status === "active")
      .map(agent => ({
        agent: agent.title,
        codename: agent.codename,
        actions: commsMessages
          .filter((m: any) => m.fromAgent === agent.codename)
          .map((m: any) => ({
            description: m.subject,
            autonomous: true,
            timestamp: m.createdAt?.toISOString() || clock.now().toISOString(),
          })),
      }))
      .filter(a => a.actions.length > 0);

    // 5. Format pending decisions with agent attribution
    const decisionsNeeded = decisions.map((d: any) => ({
      id: d.id,
      fromAgent: d.ownerAgentCodename || companyAgentService.getOwnerForDecisionType(d.itemType) || "unknown",
      title: d.recommendedActionLabel,
      context: d.sophieAnalysis,
      recommendation: d.recommendedAction,
      options: [
        { label: "Approve", action: "approve", tradeoff: "Execute recommended action" },
        { label: "Reject", action: "reject", tradeoff: "Dismiss this recommendation" },
        { label: "Discuss", action: "defer", tradeoff: "Defer for further analysis" },
      ],
      urgency: d.riskLevel === "critical" ? "critical" : d.riskLevel === "high" ? "high" : d.urgencyScore > 70 ? "medium" : "low",
      deadline: d.deferredUntil?.toISOString(),
    }));

    // 6. Compute composite health score
    const agentHealthScores = reports.map(r => r.healthScore);
    const healthScore = agentHealthScores.length > 0
      ? Math.round(agentHealthScores.reduce((a: number, b: number) => a + b, 0) / agentHealthScores.length)
      : 80;

    const mood = healthScore >= 80 ? "green" : healthScore >= 60 ? "yellow" : "red";

    // 7. Extract wins and upcoming items
    const wins = reports
      .flatMap(r => (r.alerts || []).filter((a: any) => a.level === "info"))
      .map((a: any) => a.message)
      .slice(0, 5);

    // 8. Build the full briefing
    const briefing = {
      generatedAt: now.toISOString(),
      healthScore,
      mood,
      overnightActivity,
      agentReports: reports,
      decisionsNeeded,
      wins,
      upcoming: [],
      agentTeam: agents.map(a => ({
        codename: a.codename,
        title: a.title,
        wing: a.wing,
        trustScore: a.trustScore,
        status: a.status,
        lastActivityAt: a.lastActivityAt?.toISOString(),
        metrics: a.metrics,
      })),
    };

    // 9. Cache the briefing
    await db.insert(companyBriefingCache).values({
      briefingData: briefing,
      healthScore,
      mood,
    });

    res.json(briefing);
  } catch (err: any) {
    logger.error("[company-briefing] Error", undefined, { metadata: { detail: err.message } });
    // This one was NEARLY honest, and that is why it is worth naming. The copy
    // told the truth — "Briefing temporarily unavailable", "Unable to generate…"
    // — while `healthScore: 0` and `mood: "yellow"` were INVENTED NUMBERS beside
    // it: a health score of zero minted from a failure to compute one, and a
    // mood the system does not know. Honest prose does not launder a fabricated
    // metric sitting next to it, and a founder reads the number.
    //
    // 503 because that is what the copy already claimed: temporarily
    // unavailable. The client's QueryErrorState draws it with a retry.
    Errors.serviceUnavailable(
      res,
      "The company briefing could not be generated. This is not a health score of zero — nothing is known right now.",
    );
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/company-agents
// List all company agents with their current state
// ─────────────────────────────────────────────────────────────────────────────

router.get("/company-agents", requireFounder, async (req: Request, res: Response) => {
  try {
    const agents = await companyAgentService.getAllIncludingPaused();
    res.json(agents);
  } catch (err) {
    // Was `res.json([])`: a failed read rendered as "you have no company agents".
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/founder/intelligence/company-agents/:codename/status
// Pause/resume an agent — CEO override
// ─────────────────────────────────────────────────────────────────────────────

router.patch("/company-agents/:codename/status", requireFounder, async (req: Request, res: Response) => {
  try {
    const codename = routeParam(req.params.codename);
    const { status } = req.body;

    if (!["active", "paused", "disabled"].includes(status)) {
      return Errors.badRequest(res, "Status must be active, paused, or disabled");
    }

    await companyAgentService.setStatus(codename, status);

    // Broadcast the status change
    await agentCommsService.broadcast({
      from: "ceo",
      channel: "incidents",
      priority: "high",
      subject: `Agent ${codename} ${status === "paused" ? "paused" : status === "active" ? "resumed" : "disabled"} by CEO`,
      body: `The CEO has set ${codename} to ${status}.`,
    });

    res.json({ success: true, codename, status });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/agent-chat
// Talk to your company — direct agent chat
// ─────────────────────────────────────────────────────────────────────────────

router.post("/agent-chat", requireFounder, async (req: Request, res: Response) => {
  try {
    const { message, targetAgent, conversationId: clientConvId } = req.body;

    if (!message) {
      return Errors.badRequest(res, "Message is required");
    }

    // v6: Route CEO commands through the command bridge FIRST
    // Commands like "pause marketing", "show forecast", "how is Acme" get executed immediately
    // Only falls through to agent chat if it's not a recognized command
    try {
      const { processCEOCommand } = await import("./services/ceoCommandBridge");
      const commandResult = await processCEOCommand(message);

      if (commandResult.understood) {
        // Save command + result to conversation history
        const conversationId = clientConvId || `cmd_${clock.nowMs()}`;
        try {
          await db.insert(agentConversations).values([
            { conversationId, agentCodename: "system", role: "user", content: message },
            { conversationId, agentCodename: "system", role: "assistant", content: commandResult.result },
          ] as any);
        } catch {}

        return res.json({
          response: commandResult.result,
          agent: "system",
          agentTitle: "Command",
          conversationId,
          isCommand: true,
          commandAction: commandResult.action,
          commandData: commandResult.data,
        });
      }
    } catch (cmdErr) {
      // Command bridge failed — fall through to normal agent chat
      logger.warn("[agent-chat] Command bridge error, falling through", { metadata: { detail: (cmdErr as any).message } });
    }

    // Agent lookup table
    const AGENT_NAMES: Record<string, string> = {
      atlas: "atlas_cto", sophie: "sophie_csm", forge: "forge_revenue",
      beacon: "beacon_marketing", sentinel: "sentinel_devops", ledger: "ledger_finance",
      shield: "shield_legal", oracle: "oracle_analytics", compass: "compass_pm", crucible: "crucible_qa",
    };

    let agentCodename = targetAgent;
    if (!agentCodename) {
      // v4: AI-based agent routing — classify intent with DeepSeek instead of regex matching
      try {
        const classificationResult = await routeAITask({
          taskType: "agent_routing",
          complexity: TaskComplexity.SIMPLE,
          taskTier: "background", // internal classification (router picks the cheap model)
          messages: [
            {
              role: "system" as const,
              content: `You are a message router for an AI executive team. Given a CEO's message, determine which agent should handle it based on the message's INTENT, not just keywords.

Available agents and their domains:
- atlas_cto: Engineering, architecture, technical decisions, code, deployments, infrastructure strategy
- sophie_csm: Customer support, tickets, user issues, onboarding, customer satisfaction
- forge_revenue: Revenue, sales, deals, pricing, MRR, pipeline, conversion
- beacon_marketing: Marketing, campaigns, email, SMS, brand, content, growth marketing
- sentinel_devops: DevOps, monitoring, uptime, jobs, alerts, server health, CI/CD
- ledger_finance: Finance, costs, billing, AI spend, budgets, accounting, invoices
- shield_legal: Legal, compliance, terms of service, privacy, contracts
- oracle_analytics: Analytics, metrics, reports, data trends, dashboards, KPIs
- compass_pm: Product management, roadmap, features, prioritization, user stories
- crucible_qa: Quality assurance, testing, bugs, regression, test coverage

Respond with ONLY the agent codename (e.g. "forge_revenue") or "team" if the message is general and doesn't map to a specific agent. Nothing else.`,
            },
            { role: "user" as const, content: message },
          ],
        });

        const routedAgent = classificationResult.content?.trim().toLowerCase();
        if (routedAgent && routedAgent !== "team" && Object.values(AGENT_NAMES).includes(routedAgent)) {
          agentCodename = routedAgent;
        }
      } catch (routingErr: any) {
        // Fallback to simple name-prefix matching if AI routing fails
        logger.error("[agent-chat] AI routing failed, falling back to prefix match", undefined, { metadata: { detail: routingErr.message } });
        const lowerMsg = message.toLowerCase();
        for (const [name, code] of Object.entries(AGENT_NAMES)) {
          if (lowerMsg.startsWith(name + ",") || lowerMsg.startsWith(name + " ")) {
            agentCodename = code;
            break;
          }
        }
      }
    }

    // CEO override commands
    const lowerMsg = message.toLowerCase().trim();
    for (const cmd of ["pause", "resume"] as const) {
      if (lowerMsg.startsWith(cmd + " ")) {
        const name = lowerMsg.replace(cmd + " ", "").trim();
        const code = AGENT_NAMES[name];
        if (code) {
          await companyAgentService.setStatus(code, cmd === "pause" ? "paused" : "active");
          return res.json({
            response: `${name.charAt(0).toUpperCase() + name.slice(1)} has been ${cmd === "pause" ? "paused" : "resumed"}.`,
            agent: code, action: cmd === "pause" ? "paused" : "resumed",
          });
        }
      }
    }

    // v2: Resolve LIVE data for grounded conversations
    let liveDataStr = "";
    let systemPrompt = "You are a member of the Eighty Chains AI executive team. Answer the CEO's question helpfully and in character.";
    let agentTitle = "AI Team";

    if (agentCodename) {
      const agent = await companyAgentService.getByCodename(agentCodename);
      if (agent) {
        systemPrompt = agent.personalityPrompt || systemPrompt;
        agentTitle = agent.title;
        await companyAgentService.recordActivity(agentCodename);

        // Resolve live data from agent's owned services
        try {
          const { resolveAgentData } = await import("./services/agentDataResolvers");
          const liveData = await resolveAgentData(agentCodename);
          liveDataStr = Object.entries(liveData)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\n");
        } catch {}
      }
    }

    // v2: Load conversation history for persistence
    const conversationId = clientConvId || `chat_${clock.nowMs()}`;
    let historyMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
    if (clientConvId) {
      try {
        const history = await db.select()
          .from(agentConversations)
          .where(eq(agentConversations.conversationId, clientConvId))
          .orderBy(agentConversations.createdAt)
          .limit(20);
        historyMessages = history.map((h: any) => ({
          role: h.role === "assistant" || h.role === "system" ? h.role : "user",
          content: h.content,
        }));
      } catch {}
    }

    // Build the full prompt with live data context
    const dataSection = liveDataStr ? `\n\nYOUR LIVE METRICS (real-time from your services):\n${liveDataStr}\n` : "";

    const messages = [
      { role: "system" as const, content: systemPrompt + dataSection },
      ...historyMessages,
      {
        role: "user" as const,
        content: `The CEO is asking you directly. Respond in character as ${agentTitle}. Use your live metrics to answer with real numbers. Be concise but thorough.\n\nCEO: ${message}`,
      },
    ];

    const aiResponse = await routeAITask({
      taskType: "agent_chat",
      complexity: TaskComplexity.MODERATE,
      taskTier: "standard", // founder-internal agent chat
      messages,
    });

    // v2: Save conversation for persistence
    try {
      await db.insert(agentConversations).values([
        { conversationId, agentCodename, role: "user", content: message },
        { conversationId, agentCodename, role: "assistant", content: aiResponse.content },
      ] as any);
    } catch {}

    res.json({
      response: aiResponse.content,
      agent: agentCodename || "team",
      agentTitle,
      conversationId,
      dataUsed: !!liveDataStr,
    });
  } catch (err) {
    logger.error("[agent-chat] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/agent-messages
// View inter-agent communication feed
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// AGENT GOALS — CEO task delegation
// ─────────────────────────────────────────────────────────────────────────────

router.post("/agent-goals", requireFounder, async (req: Request, res: Response) => {
  try {
    const { assignedAgent, goal, successCriteria, priority, deadline } = req.body;
    if (!assignedAgent || !goal) return Errors.badRequest(res, "assignedAgent and goal required");

    const { createGoal } = await import("./services/agentGoalManager");
    const goalId = await createGoal({
      assignedAgent,
      assignedBy: "ceo",
      goal,
      successCriteria,
      priority,
      deadline: deadline ? new Date(deadline) : undefined,
    });
    res.json({ success: true, goalId });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/agent-goals", requireFounder, async (req: Request, res: Response) => {
  try {
    const { agent, status } = req.query;
    const { getGoals } = await import("./services/agentGoalManager");
    const goals = await getGoals({
      agentCodename: agent as string,
      status: status as string,
    });
    res.json(goals);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.patch("/agent-goals/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    const { action, priority, reason } = req.body;

    if (action === "cancel") {
      const { cancelGoal } = await import("./services/agentGoalManager");
      await cancelGoal(id, reason);
    } else if (action === "reprioritize" && priority) {
      const { reprioritizeGoal } = await import("./services/agentGoalManager");
      await reprioritizeGoal(id, priority);
    } else {
      return Errors.badRequest(res, "Valid action required: cancel or reprioritize");
    }
    res.json({ success: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AGENT ACTION LOG — audit trail
// ─────────────────────────────────────────────────────────────────────────────

router.get("/agent-actions/:codename", requireFounder, async (req: Request, res: Response) => {
  try {
    const codename = routeParam(req.params.codename);
    const limit = parseInt(req.query.limit as string) || 50;
    const actions = await db.select()
      .from(agentActionLog)
      .where(eq(agentActionLog.agentCodename, codename))
      .orderBy(desc(agentActionLog.createdAt))
      .limit(limit);
    res.json(actions);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AGENT TRUST HISTORY — for charts
// ─────────────────────────────────────────────────────────────────────────────

router.get("/agent-trust-history/:codename", requireFounder, async (req: Request, res: Response) => {
  try {
    const codename = routeParam(req.params.codename);
    const history = await db.select()
      .from(trustEvolutionLog)
      .where(eq(trustEvolutionLog.agentCodename, codename))
      .orderBy(desc(trustEvolutionLog.createdAt))
      .limit(52); // 1 year of weekly data
    res.json(history);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// AGENT DETAIL — full agent profile data
// ─────────────────────────────────────────────────────────────────────────────

router.get("/company-agents/:codename/detail", requireFounder, async (req: Request, res: Response) => {
  try {
    const codename = routeParam(req.params.codename);
    const agent = await companyAgentService.getByCodename(codename);
    if (!agent) return Errors.notFound(res, "Agent");

    // Resolve live data
    const { resolveAgentData } = await import("./services/agentDataResolvers");
    const liveData = await resolveAgentData(codename);

    // Get recent actions
    const recentActions = await db.select()
      .from(agentActionLog)
      .where(eq(agentActionLog.agentCodename, codename))
      .orderBy(desc(agentActionLog.createdAt))
      .limit(20);

    // Get active goals
    const { getGoals } = await import("./services/agentGoalManager");
    const goals = await getGoals({ agentCodename: codename, limit: 10 });

    // Get trust history
    const trustHistory = await db.select()
      .from(trustEvolutionLog)
      .where(eq(trustEvolutionLog.agentCodename, codename))
      .orderBy(desc(trustEvolutionLog.createdAt))
      .limit(20);

    // Get attributed decisions
    const decisions = await db.select()
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.ownerAgentCodename, codename))
      .orderBy(desc(decisionsInboxItems.createdAt))
      .limit(20);

    res.json({
      agent,
      liveData,
      recentActions,
      goals,
      trustHistory,
      decisions,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/agent-messages
// View inter-agent communication feed
// ─────────────────────────────────────────────────────────────────────────────

router.get("/agent-messages", requireFounder, async (req: Request, res: Response) => {
  try {
    const hoursBack = parseInt(req.query.hours as string) || 24;
    const channel = req.query.channel as string;

    const since = new Date(clock.nowMs() - hoursBack * 60 * 60 * 1000);

    let messages;
    if (channel) {
      messages = await agentCommsService.getMessages(channel as any, since);
    } else {
      messages = await agentCommsService.getRecentMessages(since);
    }

    const channelActivity = await agentCommsService.getChannelActivity(hoursBack);

    res.json({ messages, channelActivity });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// v4 API ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/activity-timeline
// Full activity timeline across all agents with undo availability
// ─────────────────────────────────────────────────────────────────────────────

router.get("/activity-timeline", requireFounder, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const agentFilter = req.query.agent as string;
    const cursor = req.query.cursor ? parseInt(req.query.cursor as string) : null;

    // Build query conditions
    const conditions = [];
    if (agentFilter) {
      conditions.push(eq(agentActionLog.agentCodename, agentFilter));
    }
    if (cursor) {
      conditions.push(lt(agentActionLog.id, cursor));
    }

    // Query agent actions with left join to undo log.
    // The select previously referenced agentActionLog.description and
    // agentActionLog.metadata — neither exists on the schema (real
    // columns are reasoning, input, output, confidence, …). Drizzle's
    // prepare phase ran Object.entries() over the projection object and
    // hit the undefined column references, throwing "Cannot convert
    // undefined or null to object" on every call. Mapped to the actual
    // columns; the response below derives description and metadata from
    // reasoning + output so the API contract stays the same.
    const baseSelect = db
      .select({
        id: agentActionLog.id,
        agentCodename: agentActionLog.agentCodename,
        actionName: agentActionLog.actionName,
        actionType: agentActionLog.actionType,
        reasoning: agentActionLog.reasoning,
        output: agentActionLog.output,
        outcome: agentActionLog.outcome,
        createdAt: agentActionLog.createdAt,
        undoAvailable: agentActionUndoLog.undoAvailable,
        undoExpiry: agentActionUndoLog.undoExpiry,
        undoExecutedAt: agentActionUndoLog.undoExecutedAt,
      })
      .from(agentActionLog)
      .leftJoin(agentActionUndoLog, eq(agentActionUndoLog.actionLogId, agentActionLog.id));

    const entries = conditions.length > 0
      ? await baseSelect
          .where(and(...conditions))
          .orderBy(desc(agentActionLog.createdAt))
          .limit(limit + 1)
      : await baseSelect
          .orderBy(desc(agentActionLog.createdAt))
          .limit(limit + 1);

    const hasMore = entries.length > limit;
    const results = entries.slice(0, limit);

    // Get agent display names
    const agents = await companyAgentService.getAllIncludingPaused();
    const agentNames = Object.fromEntries(agents.map(a => [a.codename, a.title]));

    // Group entries by time blocks (today, yesterday, this week, older)
    const now = clock.now();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterdayStart = new Date(todayStart.getTime() - 86400000);
    const weekStart = new Date(todayStart.getTime() - 7 * 86400000);

    const grouped: Record<string, any[]> = { today: [], yesterday: [], thisWeek: [], older: [] };

    for (const entry of results) {
      const entryDate = new Date(entry.createdAt ?? clock.nowMs());
      const canUndo = entry.undoAvailable && !entry.undoExecutedAt &&
        (!entry.undoExpiry || new Date(entry.undoExpiry) > now);

      const formatted = {
        id: entry.id,
        agentCodename: entry.agentCodename,
        agentName: agentNames[entry.agentCodename] || entry.agentCodename,
        actionName: entry.actionName,
        actionType: entry.actionType,
        // description was a missing column on the schema; derive from
        // reasoning so the client contract stays the same.
        description: entry.reasoning,
        outcome: entry.outcome,
        // metadata was a missing column too; surface the action's output
        // jsonb, which carries the per-action details.
        metadata: entry.output,
        createdAt: entry.createdAt,
        canUndo,
        undoExpiry: entry.undoExpiry,
      };

      if (entryDate >= todayStart) grouped.today.push(formatted);
      else if (entryDate >= yesterdayStart) grouped.yesterday.push(formatted);
      else if (entryDate >= weekStart) grouped.thisWeek.push(formatted);
      else grouped.older.push(formatted);
    }

    const nextCursor = hasMore ? results[results.length - 1]?.id : null;

    res.json({
      entries: results.map(entry => {
        const entryDate = new Date(entry.createdAt ?? clock.nowMs());
        const canUndo = entry.undoAvailable && !entry.undoExecutedAt &&
          (!entry.undoExpiry || new Date(entry.undoExpiry) > now);
        return {
          id: entry.id,
          agentCodename: entry.agentCodename,
          agentName: agentNames[entry.agentCodename] || entry.agentCodename,
          actionName: entry.actionName,
          actionType: entry.actionType,
          description: entry.reasoning,
          outcome: entry.outcome,
          metadata: entry.output,
          createdAt: entry.createdAt,
          canUndo,
          undoExpiry: entry.undoExpiry,
        };
      }),
      grouped,
      nextCursor,
      hasMore,
    });
  } catch (err) {
    logger.error("[activity-timeline] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/undo/:actionLogId
// Undo a specific agent action
// ─────────────────────────────────────────────────────────────────────────────

router.post("/undo/:actionLogId", requireFounder, async (req: Request, res: Response) => {
  try {
    const actionLogId = parseInt(routeParam(req.params.actionLogId));
    if (isNaN(actionLogId)) {
      return Errors.badRequest(res, "Invalid actionLogId");
    }
    const result = await executeUndo(actionLogId);
    res.json(result);
  } catch (err) {
    logger.error("[undo] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/trends
// Weekly or monthly trend analysis
// ─────────────────────────────────────────────────────────────────────────────

router.get("/trends", requireFounder, async (req: Request, res: Response) => {
  try {
    const period = (req.query.period as string) || "week";
    const trends = period === "month"
      ? await getMonthlyTrends()
      : await getWeeklyTrends();
    res.json({ period, trends });
  } catch (err) {
    logger.error("[trends] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// STRATEGIC PRIORITIES — CRUD
// ─────────────────────────────────────────────────────────────────────────────

router.get("/priorities", requireFounder, async (req: Request, res: Response) => {
  try {
    const priorities = await getActivePriorities();
    res.json(priorities);
  } catch (err) {
    logger.error("[priorities] Error", err);
    Errors.internal(res, err);
  }
});

router.post("/priorities", requireFounder, async (req: Request, res: Response) => {
  try {
    const { priority, description, weight } = req.body;
    if (!priority) {
      return Errors.badRequest(res, "priority is required");
    }
    const result = await createPriority({ priority, description, weight });
    res.json({ success: true, id: result });
  } catch (err) {
    logger.error("[priorities] Error", err);
    Errors.internal(res, err);
  }
});

router.delete("/priorities/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) {
      return Errors.badRequest(res, "Invalid priority id");
    }
    await deactivatePriority(id);
    res.json({ success: true });
  } catch (err) {
    logger.error("[priorities] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// QUIET HOURS — configuration
// ─────────────────────────────────────────────────────────────────────────────

router.get("/quiet-hours", requireFounder, async (req: Request, res: Response) => {
  try {
    const config = await getQuietHoursConfig();
    res.json(config);
  } catch (err) {
    logger.error("[quiet-hours] Error", err);
    Errors.internal(res, err);
  }
});

router.put("/quiet-hours", requireFounder, async (req: Request, res: Response) => {
  try {
    const { startHour, endHour, timezone, isActive } = req.body;
    if (startHour === undefined || endHour === undefined) {
      return Errors.badRequest(res, "startHour and endHour are required");
    }
    await setQuietHours({ startHour, endHour, timezone, isActive });
    res.json({ success: true });
  } catch (err) {
    logger.error("[quiet-hours] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/chat-history
// Retrieve agent conversation history
// ─────────────────────────────────────────────────────────────────────────────

router.get("/chat-history", requireFounder, async (req: Request, res: Response) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const conversationId = req.query.conversationId as string;

    // Get agent display names for metadata
    const agents = await companyAgentService.getAllIncludingPaused();
    const agentNames = Object.fromEntries(agents.map(a => [a.codename, { title: a.title, wing: a.wing }]));

    if (conversationId) {
      // Return messages for a specific conversation
      const messages = await db.select()
        .from(agentConversations)
        .where(eq(agentConversations.conversationId, conversationId))
        .orderBy(agentConversations.createdAt)
        .limit(limit);

      res.json({
        conversationId,
        messages: messages.map((m: any) => ({
          ...m,
          agentMeta: m.agentCodename ? agentNames[m.agentCodename] || null : null,
        })),
      });
    } else {
      // Return recent conversations grouped by conversationId
      const recentMessages = await db.select()
        .from(agentConversations)
        .orderBy(desc(agentConversations.createdAt))
        .limit(limit);

      // Group by conversationId and pick latest message per conversation
      const conversationMap = new Map<string, any>();
      for (const msg of recentMessages) {
        const convId = (msg as any).conversationId;
        if (!conversationMap.has(convId)) {
          conversationMap.set(convId, {
            conversationId: convId,
            agentCodename: (msg as any).agentCodename,
            agentMeta: (msg as any).agentCodename ? agentNames[(msg as any).agentCodename] || null : null,
            lastMessage: msg,
            createdAt: (msg as any).createdAt,
          });
        }
      }

      res.json({
        conversations: Array.from(conversationMap.values()),
        total: conversationMap.size,
      });
    }
  } catch (err) {
    logger.error("[chat-history] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/command — v5 CEO Natural Language Commands
// CEO says "pause all marketing" and it actually happens.
// ─────────────────────────────────────────────────────────────────────────────

router.post("/command", requireFounder, async (req: Request, res: Response) => {
  try {
    const { input } = req.body;
    if (!input || typeof input !== "string") {
      return Errors.badRequest(res, "Missing 'input' string in request body");
    }

    const { processCEOCommand } = await import("./services/ceoCommandBridge");
    const result = await processCEOCommand(input);

    res.json(result);
  } catch (err) {
    logger.error("[command] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/forecast — v5 MRR Projections & Runway
// ─────────────────────────────────────────────────────────────────────────────

router.get("/forecast", requireFounder, async (req: Request, res: Response) => {
  try {
    const { projectMRR, calculateRunway, calculateUnitEconomics } = await import("./services/financialForecaster");

    const [mrrProjection, runway, unitEconomics] = await Promise.all([
      projectMRR(),
      calculateRunway(),
      calculateUnitEconomics(),
    ]);

    res.json({
      mrr: mrrProjection,
      runway,
      unitEconomics,
    });
  } catch (err) {
    logger.error("[forecast] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/customer-health — v5 Customer Health Scores
// ─────────────────────────────────────────────────────────────────────────────

router.get("/customer-health", requireFounder, async (req: Request, res: Response) => {
  try {
    const { getAllCustomerHealth, getHealthSummary } = await import("./services/customerHealthScoring");
    const limit = parseInt(req.query.limit as string) || 20;

    const [customers, summary] = await Promise.all([
      getAllCustomerHealth(limit),
      getHealthSummary(),
    ]);

    res.json({ customers, summary });
  } catch (err) {
    logger.error("[customer-health] Error", err);
    Errors.internal(res, err);
  }
});

// GET /api/founder/intelligence/customer-health/:orgId — Single customer health
router.get("/customer-health/:orgId", requireFounder, async (req: Request, res: Response) => {
  try {
    const orgId = parseInt(routeParam(req.params.orgId));
    if (isNaN(orgId)) return Errors.badRequest(res, "Invalid org ID");

    const { getCustomerHealth } = await import("./services/customerHealthScoring");
    const health = await getCustomerHealth(orgId);

    if (!health) return Errors.notFound(res, "Customer");
    res.json(health);
  } catch (err) {
    logger.error("[customer-health] Error", err);
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/delegations — v5 Active Delegations
// POST /api/founder/intelligence/delegations — Grant temporary authority
// DELETE /api/founder/intelligence/delegations/:id — Revoke delegation
// ─────────────────────────────────────────────────────────────────────────────

router.get("/delegations", requireFounder, async (req: Request, res: Response) => {
  try {
    const { getActiveDelegations } = await import("./services/temporaryDelegation");
    res.json({ delegations: await getActiveDelegations() });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/delegations", requireFounder, async (req: Request, res: Response) => {
  try {
    const { agentCodename, actions, toLevel, durationHours, reason } = req.body;
    if (!agentCodename || !durationHours) {
      return Errors.badRequest(res, "agentCodename and durationHours required");
    }

    const { grantTemporaryAuthority } = await import("./services/temporaryDelegation");
    const delegation = await grantTemporaryAuthority({
      agentCodename,
      actions,
      toLevel,
      durationHours,
      reason: reason || "CEO delegation",
    });

    res.json({ delegation });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.delete("/delegations/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const { revokeDelegation } = await import("./services/temporaryDelegation");
    const delegationId = Number.parseInt(routeParam(req.params.id), 10);
    if (!Number.isFinite(delegationId)) {
      return Errors.badRequest(res, "delegation id must be numeric");
    }
    const success = await revokeDelegation(delegationId);
    res.json({ success, message: success ? "Delegation revoked" : "Delegation not found" });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// v6: CEO Reminders
router.get("/reminders", requireFounder, async (req: Request, res: Response) => {
  try {
    const { getPendingReminders, getDueReminders } = await import("./services/ceoReminders");
    const [pending, due] = await Promise.all([getPendingReminders(), getDueReminders()]);
    res.json({ pending, due });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.delete("/reminders/:id", requireFounder, async (req: Request, res: Response) => {
  try {
    const { dismissReminder } = await import("./services/ceoReminders");
    const success = await dismissReminder(routeParam(req.params.id));
    res.json({ success });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─── Lens 46 — Decision Explanation ──────────────────────────────────────────
// GET /api/founder/intelligence/audit-log/explain/:id
//
// Returns a single derived record joining agent_action_log → agent_llm_traces
// → decisions_inbox_items → pax_observations so Tom can answer "why did the
// agent do this?" without three SQL queries. The shape is stable: callers
// can render the response directly. Missing joins return null fields rather
// than throwing — degraded legibility beats a 500.
router.get(
  "/audit-log/explain/:id",
  requireFounder,
  async (req: Request, res: Response) => {
    try {
      const id = Number(routeParam(req.params.id));
      if (!Number.isFinite(id) || id <= 0) {
        return Errors.badRequest(res, "Invalid action log id");
      }
      const { explainAction } = await import("./services/decisionExplanation");
      const explanation = await explainAction(id);
      if (!explanation) {
        return Errors.notFound(res, "Action log entry");
      }
      res.json(explanation);
    } catch (err) {
      Errors.internal(res, err);
    }
  },
);

// GET /api/founder/intelligence/audit-log/explain-by-decision/:decisionId
//
// Convenience: Tom is reading the decisions inbox card, not the action_log
// id. Resolve via decisions_inbox_items.resolvedByActionLogId so the
// front-end doesn't have to round-trip an id lookup.
router.get(
  "/audit-log/explain-by-decision/:decisionId",
  requireFounder,
  async (req: Request, res: Response) => {
    try {
      const decisionId = Number(routeParam(req.params.decisionId));
      if (!Number.isFinite(decisionId) || decisionId <= 0) {
        return Errors.badRequest(res, "Invalid decision id");
      }
      const [row] = await db
        .select({
          resolvedByActionLogId: decisionsInboxItems.resolvedByActionLogId,
        })
        .from(decisionsInboxItems)
        .where(eq(decisionsInboxItems.id, decisionId))
        .limit(1);
      if (!row?.resolvedByActionLogId) {
        return res.json({
          explanation: null,
          message: "No agent action has resolved this decision yet.",
        });
      }
      const { explainAction } = await import("./services/decisionExplanation");
      const explanation = await explainAction(row.resolvedByActionLogId);
      res.json({ explanation });
    } catch (err) {
      Errors.internal(res, err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/autopilot/worst-day
//
// Founder-trust audit (2026-07) gap #1: the ONE number a non-technical
// founder can hold — "if everything went maximally wrong autonomously in one
// day, the most it could cost is $X" — composed from the REAL enforced caps
// (platform AI daily ceiling + current-month remaining agent budget
// envelopes, bounded by the absolute financial hard cap). Honest by
// construction: unreadable components come back null with a caveat, never a
// fabricated zero. See server/services/autopilot/worstDay.ts.
// ─────────────────────────────────────────────────────────────────────────────

router.get(
  "/autopilot/worst-day",
  requireFounder,
  async (_req: Request, res: Response) => {
    try {
      const { loadWorstDayInputs, composeWorstDayBound } = await import(
        "./services/autopilot/worstDay"
      );
      const bound = composeWorstDayBound(await loadWorstDayInputs());
      res.json(bound);
    } catch (err) {
      Errors.internal(res, err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/autopilot/test-page
//
// Founder-trust audit (2026-07) gap #3: the pager path was never
// synthetically verified — the founder could only learn whether pages reach
// their phone during a REAL incident. This sends a clearly-labeled drill
// through the exact production send path (solene pagerService, normal
// priority) and reports the honest outcome: sent:false with the real reason
// when the topic is unconfigured or both channels fail — never a pretend
// success.
// ─────────────────────────────────────────────────────────────────────────────

router.post(
  "/autopilot/test-page",
  requireFounder,
  async (_req: Request, res: Response) => {
    try {
      const { sendSolenePage } = await import("./services/solene/pagerService");
      // interruptClass "A" — this is a founder-INITIATED synchronous drill:
      // the founder is holding their phone waiting for the buzz. Letting the
      // interrupt arbiter defer it to the next pulse would break the drill
      // and falsely report the pager path as unreachable.
      const result = await sendSolenePage({
        severity: "urgent",
        subject: "Test page (you asked for this drill)",
        body: "Test page — tap nothing, this is only a drill.",
        interruptClass: "A",
      });
      const sent = result.deliveryStatus === "delivered";
      const channel = sent
        ? result.deliveryDetail?.includes("email fallback delivered")
          ? "email"
          : "push"
        : null;
      res.json({
        sent,
        channel,
        reason: sent ? null : result.deliveryDetail ?? "page was not delivered (no further detail recorded)",
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/intelligence/data-plane
//
// Ruling #9 wave 4: ONE honest pane for the free-data machine — the founder
// sees whether it is healthy without reading logs. Six sections, each read
// BEST-EFFORT: a failed sub-read answers { available: false, reason } so the
// pane renders "couldn't check" — a section is never omitted silently and no
// number is ever invented (refuse-not-fabricate, same doctrine as the
// break-glass route below).
//
// Sections:
//  - probeHealth    — latest provider_health row per golden probe (the canary
//                     dataSourceProbe writes every ~30m)
//  - circuits       — persisted circuit_breaker_state rows (open = skipped)
//  - recentChanges  — open_data_change_events roll-up via listRecentChangeEvents
//  - corpora        — getCorporaStatus() (never overstates, ruling #10)
//  - discoveryQueue — discovered_endpoints rows still status='pending'
//  - licenses       — DATA_LICENSE_REGISTER entries by redistribution posture
// ─────────────────────────────────────────────────────────────────────────────

type DataPlaneSection<T extends object> =
  | ({ available: true } & T)
  | { available: false; reason: string };

/** Wrap one section read; a failure becomes an explicit unavailable state. */
async function readDataPlaneSection<T extends object>(
  read: () => Promise<T>,
): Promise<DataPlaneSection<T>> {
  try {
    return { available: true, ...(await read()) };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

router.get("/data-plane", requireFounder, async (_req: Request, res: Response) => {
  try {
    const [probeHealthSection, circuits, recentChanges, corpora, discoveryQueue, licenses] =
      await Promise.all([
        // 1) Canary — latest provider_health row per probe over the last 48h.
        //    An empty instruments list is an honest state ("the canary hasn't
        //    reported"), not an error — the client says so out loud.
        readDataPlaneSection(async () => {
          const reader = await dbForReads("founder.intelligence.dataPlane");
          const windowHours = 48;
          const cutoff = new Date(clock.nowMs() - windowHours * 3600 * 1000);
          const rows = await reader
            .select()
            .from(providerHealth)
            .where(gte(providerHealth.checkedAt, cutoff))
            .orderBy(desc(providerHealth.checkedAt))
            .limit(2000);
          const latestByProbe = new Map<string, (typeof rows)[number]>();
          for (const r of rows) {
            if (!latestByProbe.has(r.probe)) latestByProbe.set(r.probe, r);
          }
          const instruments = [...latestByProbe.values()]
            .map((r) => ({
              probe: r.probe,
              source: r.source,
              category: r.category,
              healthy: r.healthy,
              latencyMs: r.latencyMs,
              detail: r.detail,
              lastCheckedAt: r.checkedAt,
            }))
            .sort((a, b) => a.probe.localeCompare(b.probe));
          return {
            windowHours,
            instruments,
            healthyCount: instruments.filter((i) => i.healthy).length,
            darkCount: instruments.filter((i) => !i.healthy).length,
          };
        }),

        // 2) Circuit breakers — persisted trip state. state !== 'closed' means
        //    the registry is currently skipping that provider.
        readDataPlaneSection(async () => {
          const reader = await dbForReads("founder.intelligence.dataPlane");
          const rows = await reader
            .select()
            .from(circuitBreakerState)
            .orderBy(desc(circuitBreakerState.updatedAt))
            .limit(200);
          return {
            circuits: rows.map((r) => ({
              source: r.providerName,
              state: r.state,
              failures: r.failures,
              updatedAt: r.updatedAt,
            })),
            openCount: rows.filter((r) => r.state !== "closed").length,
          };
        }),

        // 3) Temporal spine — material open-data changes (READ-ONLY import of
        //    the wave-3 read API; narratives are built only from real values).
        readDataPlaneSection(async () => {
          const { listRecentChangeEvents } = await import("./services/openData/changeDetection");
          const windowDays = 90;
          const events = await listRecentChangeEvents({ sinceDays: windowDays, limit: 500 });
          return {
            windowDays,
            count: events.length,
            // listRecentChangeEvents caps at 500 rows — when the cap is hit,
            // `count` is a floor, not the total. Never presented as exact.
            countIsLowerBound: events.length === 500,
            latest: events.slice(0, 5).map((e) => ({
              category: e.category,
              severity: e.severity,
              source: e.source,
              narrative: e.narrative,
              detectedAt: e.detectedAt,
            })),
          };
        }),

        // 4) Tier-2 corpora — the never-overstates status report (ruling #10).
        //    Reasons pass through VERBATIM to the client.
        readDataPlaneSection(async () => {
          const { getCorporaStatus } = await import("./services/openData/corporaStatus");
          const { loadIngestReceipts } = await import("./services/landData/openDataBucket");
          return { corpora: getCorporaStatus(process.env, await loadIngestReceipts()) };
        }),

        // 5) GIS discovery queue — endpoints found but not yet reviewed.
        readDataPlaneSection(async () => {
          const reader = await dbForReads("founder.intelligence.dataPlane");
          const [row] = await reader
            .select({ c: count() })
            .from(discoveredEndpoints)
            .where(eq(discoveredEndpoints.status, "pending"));
          return { pendingReviewCount: Number(row?.c ?? 0) };
        }),

        // 6) License register — build-time constant, grouped by posture.
        readDataPlaneSection(async () => {
          const { DATA_LICENSE_REGISTER } = await import("./services/providers/data-licenses");
          const entries = Object.values(DATA_LICENSE_REGISTER);
          const byClassification: Record<string, number> = {};
          for (const entry of entries) {
            byClassification[entry.redistributable] =
              (byClassification[entry.redistributable] ?? 0) + 1;
          }
          return { totalSources: entries.length, byClassification };
        }),
      ]);

    res.json({
      generatedAt: clock.now().toISOString(),
      probeHealth: probeHealthSection,
      circuits,
      recentChanges,
      corpora,
      discoveryQueue,
      licenses,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/intelligence/break-glass/email
//
// Founder decision 2026-07-28 #8: the break-glass card ("if Eighty Chains is dark")
// is useless if it only lives inside the app that just went dark — this
// emails the card's markdown to the founder so a copy exists outside Eighty Chains
// (inbox, print). SYSTEM mail lane only (purpose: "system") — this is Eighty Chains
// talking to its own founder, exactly what the platform sender is for
// (BYO-rails decision, 2026-07-17). Honest by construction: every failure
// path returns { sent: false, reason } with the real reason — a missing card
// file, no founder email configured, or the send itself failing.
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal markdown → email HTML. Deliberately simple: headings, code fences,
 *  lists, tables and blockquotes render legibly; everything is HTML-escaped
 *  first. The raw markdown rides along as the text/plain part. */
function renderBreakGlassHtml(markdown: string): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inCode = false;
  let inList = false;
  const closeList = () => { if (inList) { out.push("</ul>"); inList = false; } };
  for (const line of lines) {
    if (line.startsWith("```")) {
      closeList();
      out.push(inCode ? "</pre>" : '<pre style="background:#f4f4f4;padding:8px;border-radius:4px;overflow-x:auto">');
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(esc(line)); continue; }
    if (/^#{1,3} /.test(line)) {
      closeList();
      const level = line.startsWith("###") ? 3 : line.startsWith("##") ? 2 : 1;
      out.push(`<h${level + 1}>${inline(line.replace(/^#{1,3} /, ""))}</h${level + 1}>`);
    } else if (/^\s*[-*] /.test(line) || /^\s*\d+\. /.test(line)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inline(line.replace(/^\s*(?:[-*]|\d+\.) /, ""))}</li>`);
    } else if (line.startsWith("> ")) {
      closeList();
      out.push(`<p style="border-left:3px solid #b45309;padding-left:8px;color:#b45309"><strong>${inline(line.slice(2))}</strong></p>`);
    } else if (line.trim() === "" || line.trim() === "---") {
      closeList();
      out.push(line.trim() === "---" ? "<hr>" : "");
    } else {
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  if (inCode) out.push("</pre>");
  closeList();
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#1a1a1a;max-width:640px;margin:0 auto;padding:16px">${out.join("\n")}</div>`;
}

router.post(
  "/break-glass/email",
  requireFounder,
  async (_req: Request, res: Response) => {
    try {
      // 1. The card itself — read from the repo copy; refuse honestly if the
      // deployment doesn't carry it (never send a placeholder).
      let markdown: string;
      try {
        const { readFile } = await import("node:fs/promises");
        const path = await import("node:path");
        markdown = await readFile(
          path.resolve(process.cwd(), "docs/runbooks/break-glass-card.md"),
          "utf-8",
        );
      } catch {
        return res.json({
          sent: false,
          reason:
            "The break-glass card file (docs/runbooks/break-glass-card.md) isn't present in this deployment — nothing was sent.",
        });
      }

      // 2. The founder's address — Connections (DB) first, FOUNDER_EMAIL env
      // fallback; same resolution the pager's email fallback uses.
      let founderEmail = process.env.FOUNDER_EMAIL?.trim() || null;
      try {
        const { resolveConnection } = await import("./services/connections/platformConnections");
        const e = await resolveConnection("paging", "founder_email");
        if (e.source === "db" && e.value) founderEmail = e.value;
      } catch {
        /* env stands */
      }
      if (!founderEmail) {
        return res.json({
          sent: false,
          reason:
            "No founder email is configured — set it under Controls → Connections → Paging (or the FOUNDER_EMAIL server secret). Nothing was sent.",
        });
      }

      // 3. Send on the SYSTEM lane (platform identity is exactly for this).
      const { emailService } = await import("./services/emailService");
      const result = await emailService.sendEmail({
        to: founderEmail,
        subject: "Eighty Chains break-glass card — print this or file it outside the app",
        html: renderBreakGlassHtml(markdown),
        text: markdown,
        purpose: "system",
        transactional: true,
      });
      return res.json({
        sent: result.success,
        reason: result.success
          ? null
          : result.error ?? "the email send failed (no further detail recorded)",
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  },
);

export default router;
