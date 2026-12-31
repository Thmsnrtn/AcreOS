/**
 * T41 — Cohort Analysis for Lead Conversion
 *
 * Segments leads by source, import date, state/county, campaign.
 * Tracks them through the funnel over time.
 *
 * Answers:
 *   - Of leads imported in Q4 2025, what % closed within 90 days?
 *   - Which source produces the most conversions?
 *   - What's the average time from import to close by market?
 *
 * Exposed via GET /api/analytics/cohorts
 */

import { db } from "../db";
import { leads, campaigns } from "@shared/schema";
import { eq, and, gte, lte, isNull } from "drizzle-orm";

import { ENGAGED_LEAD_STATUSES, NEGOTIATING_LEAD_STATUSES, UNDER_CONTRACT_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { dayIn } from "@shared/dates/periods";
import { firstCloseByLead, readClosedDeals } from "../storage/closedSales";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { clock } from "../utils/clock";
export type CohortSegment =
  | "source"
  | "state"
  | "county"
  | "campaign"
  | "import_month"
  | "import_quarter";

export interface CohortRow {
  segment: string;
  totalLeads: number;
  contacted: number;
  /** Leads at or past NEGOTIATION. Was `negotiating`, which named a lead
   *  state that does not exist — offers live on deals, not leads. */
  negotiating: number;
  underContract: number;
  /** Leads with a closed deal on land they sold: bought, or assigned to a buyer. */
  closed: number;
  contactedRate: number;
  negotiationRate: number;
  closedRate: number;
  avgDaysToClose: number | null;
}

export interface CohortReport {
  segmentBy: CohortSegment;
  cohorts: CohortRow[];
  totalLeads: number;
  overallClosedRate: number;
  generatedAt: string;
}

/**
 * Cohort labels — compute in UTC because `createdAt` is stored UTC and a
 * lead in PST created on April 1 03:00 UTC is still "April" from the
 * cohort-bucketing perspective. Using local time here would put PST
 * users' April leads into March cohorts.
 */
function quarterLabel(date: Date): string {
  const q = Math.floor(date.getUTCMonth() / 3) + 1;
  return `Q${q} ${date.getUTCFullYear()}`;
}

function monthLabel(date: Date): string {
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}

export async function buildCohortReport(
  orgId: number,
  segmentBy: CohortSegment,
  fromDate?: Date,
  toDate?: Date
): Promise<CohortReport> {
  const whereDate =
    fromDate && toDate
      ? and(
          eq(leads.organizationId, orgId),
          isNull(leads.deletedAt),
          gte(leads.createdAt, fromDate),
          lte(leads.createdAt, toDate)
        )
      : and(eq(leads.organizationId, orgId), isNull(leads.deletedAt));

  const allLeads = await db
    .select({
      id: leads.id,
      status: leads.status,
      source: leads.source,
      state: leads.state,
      county: leads.county,
      createdAt: leads.createdAt,
      campaignId: leads.campaignId,
      sourceCampaignId: leads.sourceCampaignId,
    })
    .from(leads)
    .where(whereDate);

  // A deal belongs to the lead its parcel was bought from (properties.sellerId).
  const timeZone = await resolveOrgTimeZone(orgId);
  const closeByLead = firstCloseByLead(await readClosedDeals(orgId, timeZone));

  // Fetch campaign names
  const campaignList = await db
    .select({ id: campaigns.id, name: campaigns.name })
    .from(campaigns)
    .where(eq(campaigns.organizationId, orgId));
  const campaignMap = new Map(campaignList.map(c => [c.id, c.name]));

  // Segment leads
  const cohortMap = new Map<string, typeof allLeads>();

  for (const lead of allLeads) {
    let key: string;
    switch (segmentBy) {
      case "source":
        key = lead.source || "Unknown";
        break;
      case "state":
        key = lead.state || "Unknown";
        break;
      case "county":
        key = lead.county ? [lead.county, lead.state].filter(Boolean).join(", ") : "Unknown";
        break;
      case "campaign": {
        const campaignId = lead.sourceCampaignId ?? lead.campaignId;
        key = campaignId ? (campaignMap.get(campaignId) ?? `Campaign #${campaignId}`) : "No Campaign";
        break;
      }
      case "import_month":
        key = lead.createdAt ? monthLabel(new Date(lead.createdAt)) : "Unknown";
        break;
      case "import_quarter":
        key = lead.createdAt ? quarterLabel(new Date(lead.createdAt)) : "Unknown";
        break;
      default:
        key = "All";
    }

    if (!cohortMap.has(key)) cohortMap.set(key, []);
    cohortMap.get(key)!.push(lead);
  }

  const cohorts: CohortRow[] = [];

  for (const [segment, segLeads] of cohortMap) {
    const total = segLeads.length;
    let contacted = 0;
    let negotiating = 0;
    let underContract = 0;
    let closed = 0;
    let totalDaysToClose = 0;
    let closedWithDays = 0;

    for (const lead of segLeads) {
      const status = lead.status || "new";
      // All three tiers were spelled inline and all three were wrong in the
      // same way. `offer_sent` is a DEAL status — a lead has no "offer sent"
      // state, because offers live on deals — so it matched nothing in every
      // list it appeared in, while `responded`, `interested`, `qualified` and
      // `accepted` were missing from tiers they plainly belong to. A lead that
      // REPLIED counted as not yet contacted.
      if ((ENGAGED_LEAD_STATUSES as readonly string[]).includes(status)) contacted++;
      if ((NEGOTIATING_LEAD_STATUSES as readonly string[]).includes(status)) negotiating++;
      if ((UNDER_CONTRACT_LEAD_STATUSES as readonly string[]).includes(status)) underContract++;

      const close = closeByLead.get(lead.id);
      if (close) {
        closed++;
        // Only from a recorded closing date. One before the lead was added is
        // a deal entered afterwards, and says nothing about how long it took.
        const days = close.boughtDay && lead.createdAt
          ? (Date.parse(close.boughtDay) - Date.parse(dayIn(lead.createdAt, timeZone))) / 86_400_000
          : -1;
        if (days >= 0) {
          totalDaysToClose += days;
          closedWithDays++;
        }
      }
    }

    cohorts.push({
      segment,
      totalLeads: total,
      contacted,
      negotiating,
      underContract,
      closed,
      contactedRate: total > 0 ? contacted / total : 0,
      negotiationRate: total > 0 ? negotiating / total : 0,
      closedRate: total > 0 ? closed / total : 0,
      avgDaysToClose: closedWithDays > 0 ? Math.round(totalDaysToClose / closedWithDays) : null,
    });
  }

  // Sort by totalLeads descending
  cohorts.sort((a, b) => b.totalLeads - a.totalLeads);

  const totalClosed = cohorts.reduce((s, c) => s + c.closed, 0);
  const totalAll = allLeads.length;

  return {
    segmentBy,
    cohorts,
    totalLeads: totalAll,
    overallClosedRate: totalAll > 0 ? totalClosed / totalAll : 0,
    generatedAt: clock.now().toISOString(),
  };
}
