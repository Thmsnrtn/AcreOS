/**
 * Autonomous Deal Machine (EPIC 2 — 24/7 Agent)
 *
 * The single biggest differentiator in RangeMeridian:
 * "Set your criteria once. RangeMeridian works while you sleep. New warm leads every morning."
 *
 * Expert land investing wisdom integrated throughout:
 *
 * WHAT ACTUALLY RUNS (once per UTC day from 01:00 via server/jobs/overnightJobs.ts,
 * wired 2026-12-07; briefings at 13 UTC):
 *   1. Matches each org's OWN available tax-sale listings against the buy box
 *      the org already set (target counties, territories, radar
 *      targetCriteria), skipping listings already among its leads, and scores
 *      them on measured signals only — unknowns are named, never guessed
 *      (server/services/dealMachineFeedstock.ts). An org with no criteria has
 *      no buy box and gets no matches, said so in its run slice.
 *   2. Pre-builds the org's daily deal feed (dealFeedEngine, its own parcels)
 *      when today's does not exist yet.
 *   3. Runs the follow-up engine, which is QUARANTINED (enrols nothing at any
 *      stance) until a real approval path replaces it.
 *   4. Records each org's own counts for its morning briefing.
 *
 * It does not scrape, read any platform-wide pool, create leads, skip-trace,
 * or enrol anyone in a campaign.
 *
 * EXPERT INSIGHT — The Follow-Up Formula:
 *   Touch 1 (Letter): ~2-4% response
 *   Touch 2 (30 days, Postcard): ~4-6% cumulative
 *   Touch 3 (60 days, Letter): ~7-9% cumulative
 *   Touch 4 (90 days, Phone): ~12-15% cumulative
 *   Touch 5 (120 days, Different angle): ~15-18% cumulative
 *   The investor who sends 5 touches gets 4-5x the deals of someone who sends 1.
 *
 * EXPERT INSIGHT — The Morning Briefing:
 *   Top investors review their pipeline every morning before doing anything else.
 *   The 5-minute morning review determines the day's priorities.
 *   RangeMeridian automates this with AI — the user wakes up to a curated action list.
 *
 * Runs once per UTC day from 1 AM UTC. Morning briefing fires at 7 AM CT (13 UTC).
 */

import { db } from "../db";
import { appOrigin } from "../utils/appOrigin";
import {
  leads,
  deals,
  organizations,
  campaignLeads,
  campaigns,
  backgroundJobs,
  dailyDealFeed,
  properties,
  teamMembers,
} from "@shared/schema";
import { eq, and, desc, gte, inArray, lte, lt, notInArray, sql, or, isNull, not } from "drizzle-orm";
import { subDays, addDays, differenceInDays } from "date-fns";
import { users } from "@shared/models/auth";
import { emailService } from "../services/emailService";
import { outwardActionOnRecord } from "../services/actions/outwardAction";
import { leadNotOptedOutSql } from "../services/leadContactability";
import { notificationPrefsService } from "../services/notificationPreferences";
import { realDeal, realLead } from "../services/onboarding/sampleFilters";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { ACTIVE_DEAL_STATUSES, TERMINAL_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { addDaysIso } from "@shared/dates/calendar";
import { dayIn, recordedDay } from "@shared/dates/periods";
import { escapeHtmlText } from "@shared/outreach/plainTextHtml";
import { getRelevantMemories, formatMemoriesForContext } from "../services/atlasMemory";
import { logger } from "../utils/logger";
import { orgMayActFilter } from "../services/orgOperating";
import { getPaxControls, type PaxControlsState } from "../services/paxControls";
import type { ListingMatch } from "../services/dealMachineFeedstock";
import { clock } from "../utils/clock";
import { pgErrorCode } from "../storage/pgErrorCode";

// ---------------------------------------------------------------------------
// TENANT QUARANTINE (P1-15 / TAIL-A2, CR-033 lineage)
//
// This engine was once safe only by accident: its BullMQ registration path
// had no caller, so the overnight run never produced the platform-wide
// `background_jobs` row its briefing sender reads. It is now WIRED
// (2026-12-07): the scheduler's deal-machine tick calls
// `runAutonomousDealMachineOnce` once per UTC day, and the fences below live
// inside this module's own data access, so the wiring inherits them:
//
//   1. `background_jobs` has no organizationId column and the run row's
//      `result` is a cross-org aggregate by construction. A briefing may only
//      ever show the slice recorded under its OWN org id
//      (`overnightActivityForOrg`). A row with no per-org slice for the
//      requesting org yields ZEROS — the aggregate is never a fallback.
//   2. The follow-up engine may not enrol leads into a sending campaign
//      without a tap (`followUpEnrolmentQuarantined`): every offered Pax
//      stance is ask-before-sending and this engine creates no
//      pending_actions tap, so enrolment is refused for every org.
//   3. Every other read/write below is filtered by the org id the engine was
//      invoked for — the feedstock reads (listings, buy box, existing leads)
//      and the deal feed included. There is no platform pool any more: the
//      `scraped_deals` read was removed with the scraped-deal scorer (PR 2).
//
// Do not weaken these fences as part of wiring this engine to a caller; a
// future wiring inherits them.
// ---------------------------------------------------------------------------

/** One org's overnight activity — the only shape a briefing may show. */
export interface OvernightActivity {
  newDealsFound: number;
  hotDealsFound: number;
  leadsAutoEnrolled: number;
  followUpsScheduled: number;
}

export const ZERO_OVERNIGHT_ACTIVITY: OvernightActivity = {
  newDealsFound: 0,
  hotDealsFound: 0,
  leadsAutoEnrolled: 0,
  followUpsScheduled: 0,
};

function activityCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * Test seam / quarantine fence #1: extract ONE org's overnight activity from
 * a machine-run row's `result`. Returns the org's own recorded slice, or
 * zeros when the row carries no slice for that org (including every legacy
 * aggregate-only row). The platform aggregate fields are never returned:
 * showing them to any org would read every other org's totals into its
 * briefing. REVOCATION: none — this is production data access, exported so
 * the quarantine test can pin it directly.
 */
export function overnightActivityForOrg(
  result: unknown,
  orgId: number
): OvernightActivity {
  if (!result || typeof result !== "object") return { ...ZERO_OVERNIGHT_ACTIVITY };
  const perOrg = (result as Record<string, unknown>).perOrg;
  if (!perOrg || typeof perOrg !== "object") return { ...ZERO_OVERNIGHT_ACTIVITY };
  const slice = (perOrg as Record<string, unknown>)[String(orgId)];
  if (!slice || typeof slice !== "object") return { ...ZERO_OVERNIGHT_ACTIVITY };
  const s = slice as Record<string, unknown>;
  return {
    newDealsFound: activityCount(s.newDealsFound),
    hotDealsFound: activityCount(s.hotDealsFound),
    leadsAutoEnrolled: activityCount(s.leadsAutoEnrolled),
    followUpsScheduled: activityCount(s.followUpsScheduled),
  };
}

/**
 * Quarantine fence #2: whether the follow-up engine's campaign enrolment is
 * quarantined for an org with these controls. Enrolment into an active
 * sending campaign is an unattended send-path commitment; both offered
 * stances (`ask_before_sending`, `ask_before_everything`) require a tap
 * before sending, and this engine creates no pending_actions tap — so
 * enrolment is quarantined under every stance that exists today. A future
 * stance that permits unattended sends, or a real tap mechanism, changes
 * THIS function deliberately and nowhere else.
 */
function followUpEnrolmentQuarantined(controls: PaxControlsState): boolean {
  // Both offered stances require a tap before sending, and this engine
  // creates no tap — so both quarantine enrolment. (An unrecognised stored
  // stance never reaches here as itself: getPaxControls resolves it to
  // `ask_before_everything`.) A future permissive stance or a real tap
  // mechanism changes THIS function deliberately, and nowhere else.
  return (
    controls.stance === "ask_before_sending" ||
    controls.stance === "ask_before_everything"
  );
}

// ---------------------------------------------------------------------------
// Auto-Follow-Up Engine
//
// Expert principle: Most investors give up after 1–2 touches.
// The deals are won on touches 3–5. This engine auto-generates follow-ups.
// ---------------------------------------------------------------------------

interface FollowUpResult {
  leadsReenraged: number;
  touchesScheduled: number;
  campaignsCreated: number;
}

/** Exported as a test seam (quarantine fence #2): the tenant-quarantine test
 * invokes this engine directly and asserts it enrols nothing. REVOCATION:
 * if a production module imports it, remove this note — the export stays. */
export async function runAutoFollowUpEngine(
  organizationId: number
): Promise<FollowUpResult> {
  // Quarantine fence #2 (P1-15 / TAIL-A2): enrolment happens inside this
  // function, so the refusal lives here too — not in caller discipline. A
  // paused org, an unreadable controls state (getPaxControls fails closed),
  // or the untapped-enrolment quarantine each refuse the whole run before a
  // single lead is read.
  const controls = await getPaxControls(organizationId);
  if (controls.paused || controls.checkFailed || followUpEnrolmentQuarantined(controls)) {
    logger.warn(
      `[DealMachine] Follow-up enrolment refused for org ${organizationId} ` +
        `(paused=${controls.paused}, checkFailed=${controls.checkFailed}, ` +
        `stance=${controls.stance}): campaign enrolment without a tap is quarantined`
    );
    return { leadsReenraged: 0, touchesScheduled: 0, campaignsCreated: 0 };
  }

  const now = clock.now();
  let leadsReengaged = 0;
  let touchesScheduled = 0;
  let campaignsCreated = 0;

  // Find leads that have gone cold — no activity in N days based on touch count
  // Expert touchpoint gaps: T1→T2: 30 days, T2→T3: 30 days, T3→T4: 30 days, T4→T5: 30 days
  const coldThresholds = [
    { touchCount: 0, daysWithoutActivity: 0, nextAction: "initial_outreach" },
    { touchCount: 1, daysWithoutActivity: 30, nextAction: "follow_up_2" },
    { touchCount: 2, daysWithoutActivity: 30, nextAction: "follow_up_3" },
    { touchCount: 3, daysWithoutActivity: 30, nextAction: "phone_call" },
    { touchCount: 4, daysWithoutActivity: 30, nextAction: "final_offer" },
  ];

  // Get active leads with score >= 50 (worth following up)
  const activeLeads = await db
    .select()
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, organizationId),
        // W3.4: "active" is never written to leads.status — in-play means
        // not closed/dead. The old filter matched zero rows, so the deal
        // machine never saw a single lead.
        sql`${leads.status} NOT IN ('closed', 'dead')`,
        gte(leads.score as any, 50),
        isNull(leads.deletedAt),
      )
    )
    .orderBy(desc(leads.score as any))
    .limit(200);

  for (const lead of activeLeads) {
    const touchCount = (lead as any).touchCount || 0;
    const lastContactDate = (lead as any).lastContactedAt
      ? new Date((lead as any).lastContactedAt)
      : lead.createdAt
      ? new Date(lead.createdAt)
      : subDays(now, 60);

    const daysSinceContact = differenceInDays(now, lastContactDate);

    const threshold = coldThresholds.find((t) => t.touchCount === touchCount);
    if (!threshold) continue;

    if (daysSinceContact >= threshold.daysWithoutActivity + 5) {
      // This lead needs a follow-up
      try {
        // Find or create a follow-up campaign for this org
        let [followUpCampaign] = await db
          .select()
          .from(campaigns)
          .where(
            and(
              eq(campaigns.organizationId, organizationId),
              eq(campaigns.name, "Auto Follow-Up Sequence"),
              eq(campaigns.status, "active")
            )
          )
          .limit(1);

        if (!followUpCampaign) {
          // Create default follow-up campaign
          const [newCampaign] = await db
            .insert(campaigns)
            .values({
              organizationId,
              name: "Auto Follow-Up Sequence",
              status: "active",
              type: "drip",
              description:
                "Automatically generated follow-up sequence for cold leads. " +
                "5-touch system based on expert land investing methodology.",
              touchCount: 5,
              touchIntervalDays: 30,
            } as any)
            .returning();
          followUpCampaign = newCampaign;
          campaignsCreated++;
        }

        if (followUpCampaign) {
          // Add to follow-up campaign (prevents duplicates via unique constraint)
          try {
            await db.insert(campaignLeads).values({
              campaignId: followUpCampaign.id,
              leadId: lead.id,
              organizationId,
              status: "pending",
              scheduledAt: addDays(now, 1), // Send tomorrow
              touchNumber: touchCount + 1,
            } as any);

            touchesScheduled++;
            leadsReengaged++;
          } catch (e: any) {
            // Unique constraint = already in campaign, skip
            if (pgErrorCode(e) !== "23505") throw e;
          }
        }
      } catch (err: any) {
        logger.warn(`[DealMachine] Follow-up scheduling failed for lead ${lead.id}`, { metadata: { detail: err.message } });
      }
    }
  }

  return { leadsReenraged: leadsReengaged, touchesScheduled, campaignsCreated };
}

// ---------------------------------------------------------------------------
// Overnight feedstock (PR 2, founder decision 2026-12-07: "converge")
//
// The machine no longer reads `scraped_deals` (no writer, a platform pool)
// against `auto_bid_rules` (no writer, a bidding table). Each night, per org:
//   1. the org's OWN tax-sale listings are matched against the buy box the org
//      already set (target counties, territories, radar targetCriteria) and
//      scored on measured signals only — server/services/dealMachineFeedstock.ts;
//   2. the org's daily deal feed (dealFeedEngine, built from its own parcels)
//      is pre-built if today's does not exist yet, so the morning has it
//      ready instead of building it on first view.
// Neither step writes a lead: matches are recorded in the org's own slice of
// the run row and surfaced for the customer to act on.
// ---------------------------------------------------------------------------

/** Matches kept per org in the run row (the briefing shows at most these). */
const TOP_MATCHES_PER_ORG = 10;
const HOT_MATCH_SCORE = 80;

interface OrgFeedstockActivity {
  buyBox: "set" | "none";
  listingsConsidered: number;
  matches: ListingMatch[];
  feedOpportunities: number;
}

async function ensureTodaysDealFeed(organizationId: number): Promise<number> {
  const startOfTodayUtc = new Date(Date.UTC(clock.now().getUTCFullYear(), clock.now().getUTCMonth(), clock.now().getUTCDate()));
  const [existing] = await db
    .select({ opportunities: dailyDealFeed.opportunities })
    .from(dailyDealFeed)
    .where(and(eq(dailyDealFeed.organizationId, organizationId), gte(dailyDealFeed.generatedAt, startOfTodayUtc)))
    .limit(1);
  if (existing) return existing.opportunities?.length ?? 0;
  const { generateDealFeed } = await import("../services/dealFeedEngine");
  const feed = await generateDealFeed(organizationId);
  return feed.length;
}

async function runFeedstockForOrg(organizationId: number): Promise<OrgFeedstockActivity> {
  const { matchOrgTaxListings } = await import("../services/dealMachineFeedstock");
  const listing = await matchOrgTaxListings(organizationId);
  const feedOpportunities = await ensureTodaysDealFeed(organizationId);
  if (!listing.ok) return { buyBox: "none", listingsConsidered: 0, matches: [], feedOpportunities };
  return {
    buyBox: "set",
    listingsConsidered: listing.considered,
    matches: listing.matches.slice(0, TOP_MATCHES_PER_ORG),
    feedOpportunities,
  };
}

// ---------------------------------------------------------------------------
// Enhanced Morning Briefing
//
// The expert investor's morning ritual — digitized and AI-enhanced:
//   - "What's the most important deal to work on today?"
//   - "Which lead is about to go cold and needs a call?"
//   - "What did my pipeline do while I was sleeping?"
//   - "Are any market conditions changing in my target counties?"
//
// This briefing answers all of these questions in under 3 minutes of reading.
// ---------------------------------------------------------------------------

interface EnhancedBriefingData {
  orgId: number;
  orgName: string;
  recipientEmail: string;
  recipientName: string;
  date: string;

  // Overnight activity
  overnightActivity: {
    newDealsFound: number;
    hotDealsFound: number;
    leadsAutoEnrolled: number;
    followUpsScheduled: number;
  };

  // Pipeline health
  pipeline: {
    activeDeals: number;
    dealsClosingThisWeek: number;
    hotLeads: number;
    leadsGoingColdToday: number; // Score was >= 60, last contact > 25 days ago
    offersAwaitingResponse: number;
    totalPipelineValue: number;
  };

  // Today's top 3 actions (AI-prioritized)
  topActions: Array<{
    priority: number;
    action: string;
    reason: string;
    urgency: "critical" | "high" | "medium";
    link: string;
  }>;

  // Market pulse for target counties
  marketPulse: Array<{
    county: string;
    state: string;
    trend: "rising" | "stable" | "falling";
    insight: string;
  }>;

  // Top leads to contact today
  topLeadsToContact: Array<{
    name: string;
    state: string;
    score: number;
    grade: string;
    reason: string;
  }>;

  // What Pax has saved about this business
  paxHighlights: string;
}

/** The account owner: who the morning email goes to, and whose switch decides. */
async function briefingRecipient(orgId: number): Promise<{ userId: string; email: string; name: string } | null> {
  const [owner] = await db
    .select({ userId: teamMembers.userId, email: sql<string | null>`coalesce(${teamMembers.email}, ${users.email})`, name: teamMembers.displayName })
    .from(teamMembers)
    .leftJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.organizationId, orgId), eq(teamMembers.role, "owner"), eq(teamMembers.isActive, true)))
    .limit(1);
  if (!owner?.email) return null;
  return { userId: owner.userId, email: owner.email, name: owner.name || owner.email.split("@")[0] };
}

async function collectEnhancedBriefingData(
  orgId: number,
  recipient: { email: string; name: string },
  overnightActivity: {
    newDealsFound: number;
    hotDealsFound: number;
    leadsAutoEnrolled: number;
    followUpsScheduled: number;
  }
): Promise<EnhancedBriefingData | null> {
  const [org] = await db
    .select()
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  if (!org) return null;

  const now = clock.now();
  // Days are the account's own, wherever the server runs.
  const timeZone = await resolveOrgTimeZone(orgId);
  const today = dayIn(now, timeZone);

  // Sample data is for looking around: it is nobody's pipeline and nobody to call.
  const activeDeals = await db
    .select()
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), inArray(deals.status, ACTIVE_DEAL_STATUSES), realDeal()));
  const nextWeek = addDaysIso(today, 7);
  const closingThisWeek = activeDeals.filter((d) => {
    if (!d.closingDate) return false;
    const day = recordedDay(d.closingDate, timeZone);
    return day >= today && day <= nextWeek;
  });

  const totalPipelineValue = activeDeals.reduce(
    (sum, d) => sum + parseFloat(d.acceptedAmount || d.offerAmount || "0"),
    0
  );

  // Leads to contact. Someone who said stop is not one, however they score.
  const contactable = and(
    eq(leads.organizationId, orgId),
    isNull(leads.deletedAt),
    notInArray(leads.status, [...TERMINAL_LEAD_STATUSES]),
    leadNotOptedOutSql(),
    realLead(),
  );
  const lastTouch = sql`coalesce(${leads.lastContactedAt}, ${leads.createdAt})`;
  const [counts] = await db
    .select({
      hot: sql<number>`count(*) filter (where ${leads.score} >= 75)::int`,
      // Warm, and not contacted in 25+ days
      goingCold: sql<number>`count(*) filter (where ${leads.score} >= 55 and ${leads.score} < 75 and ${lastTouch} < ${subDays(now, 25)})::int`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), contactable));
  const hotLeads = counts?.hot ?? 0;
  const leadsGoingCold = counts?.goingCold ?? 0;

  // Top leads to contact today
  const topLeads = await db
    .select({ firstName: leads.firstName, lastName: leads.lastName, state: leads.state, score: leads.score, taxDelinquent: leads.taxDelinquent })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), contactable, gte(leads.score, 60)))
    .orderBy(desc(leads.score), desc(leads.id))
    .limit(5);
  const topLeadsToContact = topLeads.map((l) => {
    const score = l.score ?? 0;
    return {
      name: `${l.firstName || ""} ${l.lastName || ""}`.trim() || "Unknown Owner",
      state: l.state || "",
      score,
      grade: score >= 80 ? "A" : score >= 65 ? "B+" : "B",
      reason: l.taxDelinquent ? "Tax delinquent" : "High score",
    };
  });

  // Offers awaiting response (deals in "offer_sent" stage with no response in 5+ days)
  const offersAwaitingResponse = activeDeals.filter(
    (d) =>
      d.status === "offer_sent" &&
      d.updatedAt &&
      differenceInDays(now, new Date(d.updatedAt)) >= 5
  ).length;

  // Build top actions
  const topActions: EnhancedBriefingData["topActions"] = [];

  if (overnightActivity.hotDealsFound > 0) {
    topActions.push({
      priority: 1,
      action: `Review ${overnightActivity.hotDealsFound} hot deal(s) found overnight`,
      reason: `RangeMeridian found ${overnightActivity.hotDealsFound} high-motivation opportunity(ies) while you slept`,
      urgency: "critical",
      // `/deal-hunter` was retired 2026-06-08 and survives only as a Redirect
      // chain (→ /deals/discover → /deals). Point at the destination directly:
      // an overnight hot-deal belongs on the deals board.
      link: "/deals",
    });
  }

  if (offersAwaitingResponse > 0) {
    topActions.push({
      priority: 2,
      action: `Follow up on ${offersAwaitingResponse} offer(s) awaiting seller response`,
      reason: "An offer older than 5 days is worth a polite phone call to see whether the owner has questions",
      urgency: "critical",
      link: "/deals",
    });
  }

  if (leadsGoingCold > 0) {
    topActions.push({
      priority: 3,
      action: `Re-engage ${leadsGoingCold} warm lead(s) before they go cold`,
      reason: "These leads haven't been contacted in 25+ days — reach out today, before they forget you",
      urgency: "high",
      link: "/leads",
    });
  }

  if (closingThisWeek.length > 0) {
    topActions.push({
      priority: 4,
      action: `${closingThisWeek.length} deal(s) closing this week — confirm title and wire details`,
      reason: "Week-of follow-up prevents last-minute closing surprises",
      urgency: "high",
      link: "/deals",
    });
  }

  if (hotLeads > 0 && topActions.length < 3) {
    topActions.push({
      priority: 5,
      action: `Call your top ${Math.min(3, hotLeads)} hot lead(s) this morning`,
      reason: "Call your hottest leads first, while they are expecting to hear from you",
      urgency: "medium",
      link: "/leads",
    });
  }

  // Default actions if pipeline is clean.
  //
  // These are the FALLBACK cards — they fire when there is nothing else to show,
  // so the quietest and newest accounts are the ones that see them. Two of the
  // three used to lead nowhere useful:
  //
  //   - `/market-intelligence` is a FlaggedRoute. `FlaggedRoute` renders
  //     <NotFound /> when the flag is off, and `feature_market_intelligence` is
  //     seeded FALSE, so this card ended at a 404. A route EXISTING is not the
  //     same as a customer being able to reach it, which is why the link check
  //     in serverEmittedLinksResolve.test.ts now tests both.
  //   - `/deal-hunter` is a retired path kept only as a Redirect (to
  //     /deals/discover, which redirects again to /deals). It resolves, but it
  //     sends someone asking about county CRITERIA to the deals board.
  //
  // Both now point at `/counties`, which is the one live surface that owns
  // target counties: it reads and writes `/api/target-counties` — add, edit and
  // remove — so "review the data" and "update the criteria" are genuinely the
  // same door, and saying so is better than inventing a distinction.
  if (topActions.length === 0) {
    topActions.push(
      { priority: 1, action: "Review your target county market data", reason: "Stay ahead of price trends", urgency: "medium", link: "/counties" },
      { priority: 2, action: "Send this week's outreach batch", reason: "Steady weekly outreach keeps new conversations coming in", urgency: "medium", link: "/campaigns" },
      { priority: 3, action: "Update your target county criteria", reason: "Tighter criteria leave you fewer poor-fit leads to sort through", urgency: "medium", link: "/counties" }
    );
  }

  // What Pax has saved ("atlas" is the stored name of its memories)
  const memories = await getRelevantMemories(orgId, "atlas", 5);
  const paxHighlights = formatMemoriesForContext(memories).trim();

  return {
    orgId,
    orgName: org.name || "Your Organization",
    recipientEmail: recipient.email,
    recipientName: recipient.name,
    date: now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone }),
    overnightActivity,
    pipeline: {
      activeDeals: activeDeals.length,
      dealsClosingThisWeek: closingThisWeek.length,
      hotLeads,
      leadsGoingColdToday: leadsGoingCold,
      offersAwaitingResponse,
      totalPipelineValue,
    },
    topActions: topActions.slice(0, 5),
    marketPulse: [], // Populated separately from countyMarkets table
    topLeadsToContact,
    paxHighlights,
  };
}

function generateEnhancedBriefingEmail(data: EnhancedBriefingData): string {
  const appUrl = appOrigin();

  const urgencyColors = {
    critical: "#ef4444",
    high: "#f59e0b",
    medium: "#3b82f6",
  };
  const urgencyLabels = { critical: "🚨 CRITICAL", high: "⚡ HIGH", medium: "📋 TODAY" };

  const actionsHtml = data.topActions
    .map(
      (a) => `
    <div style="border-left: 4px solid ${urgencyColors[a.urgency]}; padding: 12px 16px; margin-bottom: 12px; background: #fafafa; border-radius: 0 6px 6px 0;">
      <div style="font-size: 11px; color: ${urgencyColors[a.urgency]}; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;">${urgencyLabels[a.urgency]}</div>
      <div style="font-size: 15px; font-weight: 600; color: #1a1a1a; margin: 4px 0;">${a.action}</div>
      <div style="font-size: 13px; color: #6b7280;">${a.reason}</div>
      <a href="${appUrl}${a.link}" style="font-size: 12px; color: #3b82f6; text-decoration: none;">View in RangeMeridian →</a>
    </div>`
    )
    .join("");

  const leadsHtml = data.topLeadsToContact
    .slice(0, 4)
    .map(
      (l) => `
    <div style="display:flex; justify-content:space-between; align-items:center; padding: 10px 0; border-bottom: 1px solid #f3f4f6;">
      <div>
        <div style="font-weight: 600; font-size: 14px;">${escapeHtmlText(l.name)}</div>
        <div style="font-size: 12px; color: #6b7280;">${l.state ? `${escapeHtmlText(l.state)} · ` : ""}${l.reason}</div>
      </div>
      <div style="text-align:right;">
        <span style="background: ${l.score >= 80 ? "#fef2f2" : "#fffbeb"}; color: ${l.score >= 80 ? "#dc2626" : "#d97706"}; padding: 4px 8px; border-radius: 4px; font-weight: 700; font-size: 12px;">${l.grade} · ${l.score}</span>
      </div>
    </div>`
    )
    .join("");

  // The two match counts are measured every run, so a zero there is a real
  // answer. "Leads Added" and "Follow-Ups Queued" are not: the machine creates
  // no leads (leadsAutoEnrolled is 0 by construction) and the follow-up engine
  // is quarantined under every offered stance, so both tiles printed a
  // permanent 0 dressed as a night's measurement. Each renders only when it
  // counts something that happened.
  const overnightTiles: Array<{ value: number; label: string; color: string }> = [
    { value: data.overnightActivity.hotDealsFound, label: "Hot Deals Found", color: "#dc2626" },
    { value: data.overnightActivity.newDealsFound, label: "Matched", color: "#1e3a5f" },
    ...(data.overnightActivity.leadsAutoEnrolled > 0
      ? [{ value: data.overnightActivity.leadsAutoEnrolled, label: "Leads Added", color: "#059669" }]
      : []),
    ...(data.overnightActivity.followUpsScheduled > 0
      ? [{ value: data.overnightActivity.followUpsScheduled, label: "Follow-Ups Queued", color: "#7c3aed" }]
      : []),
  ];
  const overnightHtml =
    data.overnightActivity.hotDealsFound > 0 ||
    data.overnightActivity.newDealsFound > 0
      ? `
  <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
    <h2 style="margin: 0 0 12px; font-size: 15px; color: #166534;">🌙 Overnight Activity</h2>
    <div style="display: grid; grid-template-columns: ${overnightTiles.map(() => "1fr").join(" ")}; gap: 12px; text-align: center;">
${overnightTiles
  .map(
    (t) =>
      `      <div><div style="font-size: 22px; font-weight: 700; color: ${t.color};">${t.value}</div><div style="font-size: 11px; color: #6b7280;">${t.label}</div></div>`,
  )
  .join("\n")}
    </div>
  </div>`
      : "";

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 640px; margin: 0 auto; padding: 20px; color: #1a1a1a; background: #ffffff;">

  <div style="background: linear-gradient(135deg, #0f2a4a 0%, #1a4a3a 100%); padding: 28px; border-radius: 12px; margin-bottom: 20px;">
    <div style="display: flex; justify-content: space-between; align-items: center;">
      <div>
        <h1 style="color: white; margin: 0; font-size: 22px;">☀️ Good Morning, ${escapeHtmlText(data.recipientName)}</h1>
        <p style="color: rgba(255,255,255,0.75); margin: 6px 0 0; font-size: 13px;">${data.date} · Your RangeMeridian morning briefing</p>
      </div>
      <div style="text-align: right;">
        <div style="color: white; font-size: 28px; font-weight: 800;">${data.pipeline.totalPipelineValue > 0 ? "$" + (data.pipeline.totalPipelineValue / 1000).toFixed(0) + "K" : "—"}</div>
        <div style="color: rgba(255,255,255,0.65); font-size: 11px;">Pipeline Value</div>
      </div>
    </div>
  </div>

  ${overnightHtml}

  <!-- Pipeline Snapshot -->
  <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
    <h2 style="margin: 0 0 12px; font-size: 15px; color: #374151;">📊 Pipeline Snapshot</h2>
    <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
      <div style="text-align: center; background: white; padding: 10px; border-radius: 6px;">
        <div style="font-size: 24px; font-weight: 700; color: #1e3a5f;">${data.pipeline.activeDeals}</div>
        <div style="font-size: 11px; color: #6b7280;">Active Deals</div>
      </div>
      <div style="text-align: center; background: white; padding: 10px; border-radius: 6px;">
        <div style="font-size: 24px; font-weight: 700; color: ${data.pipeline.hotLeads > 0 ? "#dc2626" : "#6b7280"};">${data.pipeline.hotLeads}</div>
        <div style="font-size: 11px; color: #6b7280;">Hot Leads</div>
      </div>
      <div style="text-align: center; background: white; padding: 10px; border-radius: 6px;">
        <div style="font-size: 24px; font-weight: 700; color: ${data.pipeline.leadsGoingColdToday > 0 ? "#f59e0b" : "#6b7280"};">${data.pipeline.leadsGoingColdToday}</div>
        <div style="font-size: 11px; color: #6b7280;">Going Cold</div>
      </div>
    </div>
    ${data.pipeline.dealsClosingThisWeek > 0 ? `<div style="margin-top: 10px; padding: 8px; background: #fef3c7; border-radius: 6px; font-size: 13px; color: #92400e;">⏰ ${data.pipeline.dealsClosingThisWeek} deal(s) closing this week — verify closing details today</div>` : ""}
    ${data.pipeline.offersAwaitingResponse > 0 ? `<div style="margin-top: 8px; padding: 8px; background: #fef2f2; border-radius: 6px; font-size: 13px; color: #991b1b;">📬 ${data.pipeline.offersAwaitingResponse} offer(s) waiting for seller response — follow up by phone</div>` : ""}
  </div>

  <!-- Today's Top Actions -->
  <div style="margin-bottom: 16px;">
    <h2 style="font-size: 15px; color: #374151; margin-bottom: 12px;">✅ Today's Priority Actions</h2>
    ${actionsHtml}
  </div>

  ${data.topLeadsToContact.length > 0 ? `
  <!-- Top Leads to Contact -->
  <div style="background: white; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
    <h2 style="margin: 0 0 12px; font-size: 15px; color: #374151;">📞 Call These Leads Today</h2>
    ${leadsHtml}
    <a href="${appUrl}/leads" style="display: block; text-align: center; margin-top: 12px; font-size: 13px; color: #3b82f6; text-decoration: none;">View All Leads →</a>
  </div>` : ""}

  ${data.paxHighlights ? `
  <div style="background: #faf5ff; border: 1px solid #e9d5ff; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
    <h2 style="margin: 0 0 8px; font-size: 15px; color: #7c3aed;">🧠 What Pax Remembers</h2>
    <div style="font-size: 13px; color: #6b21a8; white-space: pre-wrap;">${escapeHtmlText(data.paxHighlights)}</div>
  </div>` : ""}

  <!-- Expert Tip of the Day (rotating wisdom) -->
  <div style="background: #f0f9ff; border: 1px solid #bae6fd; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
    <div style="font-size: 11px; color: #0369a1; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;">💡 Real Estate Wisdom</div>
    <div style="font-size: 13px; color: #0c4a6e; margin-top: 6px; line-height: 1.6;">${getDailyWisdom()}</div>
  </div>

  <div style="text-align: center; margin: 20px 0;">
    <a href="${appUrl}/dashboard" style="display: inline-block; background: #1e3a5f; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 15px;">Open RangeMeridian →</a>
  </div>

  <p style="text-align: center; font-size: 11px; color: #9ca3af; margin-top: 16px;">
    RangeMeridian morning briefing for ${escapeHtmlText(data.orgName)}<br>
    <a href="${appUrl}/settings?tab=notifications" style="color: #9ca3af;">Choose which emails you get</a>
  </p>
</body>
</html>`;
}

// Rotating expert wisdom — one per day of year
function getDailyWisdom(): string {
  const wisdomList = [
    "An easy mistake is to send one letter and give up. Plan several polite contacts before you move on, and stop when an owner says no.",
    "An out-of-state owner behind on property tax may be glad to hear from a buyer. Make a clear, fair offer, and give them time to check it.",
    "25–35% of market value is a common starting point for a cash offer, not a rule. Check it against recent sales, and be ready to explain how you got there.",
    "Selling on terms trades cash today for monthly payments over several years. Those payments last only as long as the buyer keeps paying, so check the buyer and keep the paperwork clean.",
    "Choose the county before the parcel. A cheap parcel is no bargain in a county where nothing sells.",
    "The 5-minute rule: if you can't explain the deal to someone in 5 minutes, you don't understand it well enough to buy it.",
    "Many banks do not lend on raw land. Offering owner financing opens your listing to buyers who cannot pay cash.",
    "Due diligence checklist: access road? Utilities available? Flood zone? Zoning? Environmental issues? If any of these are 'no / unknown', price accordingly.",
    "The deals you DON'T do are just as important as the ones you do. Pass when the county or the price does not fit your rules.",
    "A land note has no tenants and no repairs, but it still needs work: record every payment, and call early when one is late.",
    "Your mailing list IS your business. Keep it clean: remove duplicates, fix bad addresses, and take off anyone who asks.",
    "When a seller calls after seeing your letter, call back the same day, while your offer is still in front of them.",
    "Decide the most you will pay before you call. It is easier to raise an offer calmly than to walk back one you cannot afford.",
    "Mail on a steady schedule you can keep up. Replies you have time to answer are worth more than a pile you do not.",
    "An LLC protects you, but more importantly — having a business entity signals professionalism to sellers and title companies. Set it up before your first deal.",
  ];

  const dayOfYear = Math.floor(
    (clock.nowMs() - new Date(clock.now().getFullYear(), 0, 0).getTime()) /
      86400000
  );
  return wisdomList[dayOfYear % wisdomList.length];
}

// ---------------------------------------------------------------------------
// Main orchestrator job
// ---------------------------------------------------------------------------

/**
 * One overnight run across every org that may act (orgMayActFilter), each org
 * isolated: one org's failure is logged and the run moves on. Records one
 * `background_jobs` row (type `autonomous_deal_machine`) with each org's own
 * slice under `perOrg` — the row the 13 UTC briefing reads and job health
 * shows. Called by the scheduler's deal-machine tick under the
 * `autonomous_deal_machine` job lock (server/jobs/overnightJobs.ts).
 */
export async function runAutonomousDealMachineOnce(trigger: { source: string }): Promise<void> {
  const startedAt = clock.now();

  const jobRecord = await db
    .insert(backgroundJobs)
    .values({
      type: "autonomous_deal_machine",
      status: "running",
      scheduledFor: startedAt,
      payload: { trigger: trigger.source },
    })
    .returning({ id: backgroundJobs.id });

  const bgJobId = jobRecord[0]?.id;

  let totalOrgsProcessed = 0;
  let orgsFailed = 0;
  const aggregateActivity = {
    newDealsFound: 0,
    hotDealsFound: 0,
    leadsAutoEnrolled: 0,
    followUpsScheduled: 0,
  };
  // Quarantine fence #1: each org's activity is ALSO recorded under its own
  // org id. Briefings read only their own slice (overnightActivityForOrg);
  // the aggregate fields remain for founder-level rollups (founderWeeklyDigest)
  // and must never be rendered into a tenant's briefing.
  const perOrgActivity: Record<string, OvernightActivity> = {};
  // Each org's own matches and why they scored — read back only by that org
  // (the same fence as perOrg): overnightMatchesForOrg in
  // server/services/overnightMatches.ts, served to the org's Today panel by
  // GET /api/today/overnight-matches.
  const perOrgFeedstock: Record<string, OrgFeedstockActivity> = {};

  try {
    // Get all active organizations
    const activeOrgs = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(orgMayActFilter());

    for (const { id: orgId } of activeOrgs) {
      try {
        // 1. The org's own listings against its buy box, and its deal feed.
        const feedstock = await runFeedstockForOrg(orgId);
        const allMatches = feedstock.matches.length;
        const hotMatches = feedstock.matches.filter((m) => m.score >= HOT_MATCH_SCORE).length;
        aggregateActivity.newDealsFound += allMatches;
        aggregateActivity.hotDealsFound += hotMatches;

        // 2. Run auto-follow-up engine
        const followUpActivity = await runAutoFollowUpEngine(orgId);
        aggregateActivity.followUpsScheduled += followUpActivity.touchesScheduled;

        perOrgActivity[String(orgId)] = {
          newDealsFound: allMatches,
          hotDealsFound: hotMatches,
          // The machine creates no leads: matches wait for the customer.
          leadsAutoEnrolled: 0,
          followUpsScheduled: followUpActivity.touchesScheduled,
        };
        perOrgFeedstock[String(orgId)] = feedstock;

        totalOrgsProcessed++;
      } catch (err: any) {
        // Isolated: one org's failure is counted and the run moves on.
        orgsFailed++;
        logger.error(`[DealMachine] Org ${orgId} failed`, err);
      }
    }

    // 3. Store overnight summary for morning briefing jobs to pick up
    if (bgJobId) {
      await db
        .update(backgroundJobs)
        .set({
          status: "completed",
          completedAt: clock.now(),
          result: {
            orgsProcessed: totalOrgsProcessed,
            orgsFailed,
            ...aggregateActivity,
            perOrg: perOrgActivity,
            perOrgFeedstock,
            durationMs: clock.nowMs() - startedAt.getTime(),
          },
        })
        .where(eq(backgroundJobs.id, bgJobId));
    }

    logger.info("[DealMachine] Overnight run complete", { metadata: { detail: aggregateActivity } });
  } catch (err: any) {
    logger.error("[DealMachine] Fatal error", err);
    if (bgJobId) {
      await db
        .update(backgroundJobs)
        .set({ status: "failed", completedAt: clock.now(), error: err.message })
        .where(eq(backgroundJobs.id, bgJobId));
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Enhanced morning briefing sender
// ---------------------------------------------------------------------------

/**
 * One morning email to each account owner who has it switched on.
 *
 * Safe to call again the same day: a send that already happened, or may have,
 * is passed over, and one that failed is tried again. The scheduler calls it on
 * every tick of the morning, so a restart neither sends twice nor skips a day.
 */
export async function sendEnhancedMorningBriefings(): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;

  // Get last night's machine run record. The row itself is a platform-level
  // run record (background_jobs has no org column); what each org may SEE of
  // it is decided per org by overnightActivityForOrg — never from the row's
  // aggregate fields (quarantine fence #1, P1-15 / TAIL-A2).
  const [lastMachineRun] = await db
    .select()
    .from(backgroundJobs)
    .where(eq(backgroundJobs.type, "autonomous_deal_machine"))
    .orderBy(desc(backgroundJobs.scheduledFor))
    .limit(1);

  const allOrgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(orgMayActFilter());

  const utcDay = clock.now().toISOString().slice(0, 10);
  for (const { id } of allOrgs) {
    try {
      const recipient = await briefingRecipient(id);
      if (!recipient) continue;
      if (!(await notificationPrefsService.shouldNotify(recipient.userId, id, "summary.daily_briefing", "email"))) continue;
      const idempotencyKey = `daily-briefing:${id}:${utcDay}`;
      if (await outwardActionOnRecord(id, "email.system", idempotencyKey)) continue;

      const overnightActivity = overnightActivityForOrg(lastMachineRun?.result, id);
      const data = await collectEnhancedBriefingData(id, recipient, overnightActivity);
      if (!data) continue;

      const html = generateEnhancedBriefingEmail(data);
      const hotCount = data.overnightActivity.hotDealsFound;
      const subject =
        hotCount > 0
          ? `☀️ ${hotCount} hot deal(s) overnight + your morning briefing`
          : `☀️ Your RangeMeridian morning briefing — ${data.date}`;

      const result = await emailService.sendEmail({
        to: data.recipientEmail,
        subject,
        html,
        text: `Good morning, ${data.recipientName}! RangeMeridian found ${hotCount} hot deals overnight. Pipeline: ${data.pipeline.activeDeals} active deals, ${data.pipeline.hotLeads} hot leads. Top action: ${data.topActions[0]?.action || "Review your pipeline"}`,
        organizationId: id,
        idempotencyKey,
        ownSwitch: { eventId: "summary.daily_briefing", label: "Your daily email" },
      });

      if (result.success) {
        sent++;
      } else {
        failed++;
        logger.warn(`[EnhancedBriefing] Not sent for org ${id}`, { metadata: { error: result.error } });
      }
    } catch (err: any) {
      logger.error(`[EnhancedBriefing] Failed for org ${id}`, err);
      failed++;
    }
  }

  logger.info(`[EnhancedBriefing] Sent: ${sent}, Failed: ${failed}`);
  return { sent, failed };
}

// Export for use in morning briefing scheduler
export { generateEnhancedBriefingEmail, collectEnhancedBriefingData };
