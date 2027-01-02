// Analytics + reporting data layer: executive metrics, revenue / lead /
// deal / campaign metric rollups, deal velocity, pipeline value, and
// conversion rates. Extracted from the god-class server/storage.ts in the
// storage refactor. Methods are merged into DatabaseStorage.prototype at
// construction time; `this` refers to the full DatabaseStorage instance
// (the cross-repo self-call this.getActiveNotesValue resolves against the
// composed prototype — it lives in noteRepo).

import { and, count, eq, gte, inArray, lt, lte, notInArray, sql, sum, isNull } from "drizzle-orm";
import { ACTIVE_DEAL_STATUSES, ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { db } from "../db";
import { campaignReplyRate } from "@shared/outreach/campaignReplies";
import { withLoggedReplies } from "./campaignReplies";
import {
  acquiredNotes,
  campaigns,
  deals,
  leads,
  payments,
} from "@shared/schema";
import { addDaysIso } from "@shared/dates/calendar";
import { dayIn, dayStartsAt } from "@shared/dates/periods";
import { centsFromDecimal } from "@shared/finance/cents";
import { clock } from "../utils/clock";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { dealValueCentsSql } from "./dealValueSql";
import { averagePrices, firstCloseByLead, readClosedDeals } from "./closedSales";
import { countedPayment } from "./countedPayments";
import type { DatabaseStorage } from "../storage";

const round1 = (rate: number | null): number | null => (rate === null ? null : Number(rate.toFixed(1)));

export const analyticsRepo = {
  // Analytics & Reporting
  async getExecutiveMetrics(this: DatabaseStorage, orgId: number, dateRange: { startDate: Date; endDate: Date }) {
    const { startDate, endDate } = dateRange;
    // The same length again. Both ends of the range are in it, hence the 1 ms.
    const prevStartDate = new Date(startDate.getTime() - (endDate.getTime() - startDate.getTime()) - 1);
    
    const currentPayments = await db.select({ total: sum(payments.amount) })
      .from(payments)
      .where(and(
        eq(payments.organizationId, orgId),
        countedPayment(),
        gte(payments.paymentDate, startDate),
        lte(payments.paymentDate, endDate)
      ));
    const totalRevenue = Number(currentPayments[0]?.total || 0);
    
    const prevPayments = await db.select({ total: sum(payments.amount) })
      .from(payments)
      .where(and(
        eq(payments.organizationId, orgId),
        countedPayment(),
        gte(payments.paymentDate, prevStartDate),
        lt(payments.paymentDate, startDate)
      ));
    const prevRevenue = Number(prevPayments[0]?.total || 0);
    // `: 0` was here. A customer with no revenue in the prior window is not a
    // customer whose revenue held flat — the KPI card renders `change >= 0` as
    // a green up-arrow and a '+' prefix, so a zero read as "+0.0% from last
    // period" on a period nobody measured. `undefined` is the honest answer and
    // KPICard already omits the row for it.
    const revenueChange = prevRevenue > 0 ? ((totalRevenue - prevRevenue) / prevRevenue) * 100 : undefined;
    
    const currentNotesValue = await this.getActiveNotesValue(orgId);
    
    const currentDeals = await db.select({ count: count() })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        // Canonical, not spelled again. The four literals that used to be
        // here — 'negotiation', 'pending', 'due_diligence', 'under_contract' —
        // are NONE of them members of DEAL_STATUSES, and 'negotiation' is a
        // typo for the schema default 'negotiating'. routes.ts validates every
        // write against DEAL_STATUSES, so this card read 0 for every
        // organization, forever (2026-09-04).
        inArray(deals.status, ACTIVE_DEAL_STATUSES)
      ));
    const dealsInPipeline = Number(currentDeals[0]?.count || 0);
    
    // One group of leads: the ones added in the period, and how many of THOSE
    // have a closed deal. It used to divide leads closed in the period by leads
    // added in it, two different groups, so it could pass 100%. No change from
    // the period before: those leads have had longer to close.
    const timeZone = await resolveOrgTimeZone(orgId);
    const closedLeadIds = [...firstCloseByLead(await readClosedDeals(orgId, timeZone)).keys()];
    const addedInPeriod = and(gte(leads.createdAt, startDate), lte(leads.createdAt, endDate));
    const [added] = await db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), addedInPeriod));
    const [closedOfThem] = closedLeadIds.length > 0
      ? await db.select({ count: count() }).from(leads).where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), addedInPeriod, inArray(leads.id, closedLeadIds)))
      : [{ count: 0 }];
    const newLeadCloseRate = added.count > 0 ? Number(((closedOfThem.count / added.count) * 100).toFixed(1)) : null;

    // Notes the customer bought keep their own payments, on their own page.
    const boughtNotes = await db.select({ id: acquiredNotes.id }).from(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId)).limit(1);

    const round1 = (n: number | undefined) => (n === undefined ? undefined : Number(n.toFixed(1)));

    return {
      totalRevenue,
      revenueChange: round1(revenueChange),
      activeNotesValue: currentNotesValue,
      // NOT MEASURED, and now says so instead of saying zero.
      //
      // `notesValueChange: 0` and `dealsChange: 0` were hardcoded literals, and
      // KPICard renders any defined `change` as a trend row where `change >= 0`
      // selects the positive colour, a TrendingUp icon and a '+' prefix. Active
      // Notes Value and Deals in Pipeline therefore painted a green
      // "+0.0% from last period" on every load, for every customer, forever —
      // and handleExportReport pushed both into the customer's CSV as
      // measurements (2026-09-04 review; the no-fabrication hard-stop).
      //
      // Both are POINT-IN-TIME quantities: getActiveNotesValue sums the notes
      // that are active NOW, and dealsInPipeline counts the deals in an active
      // status NOW. Neither has a historical snapshot to compare against, so
      // there is no honest delta to compute here — only one to invent. They are
      // omitted, which KPICard and the CSV both already handle, until something
      // stores the history that would make them real.
      notesValueChange: undefined as number | undefined,
      dealsInPipeline,
      dealsChange: undefined as number | undefined,
      newLeadCloseRate,
      hasBoughtNotes: boughtNotes.length > 0,
    };
  },

  async getRevenueMetrics(this: DatabaseStorage, orgId: number, dateRange: { startDate: Date; endDate: Date }) {
    const { startDate, endDate } = dateRange;
    
    // By the lender's own calendar day, as every other payment report counts.
    const timeZone = await resolveOrgTimeZone(orgId);
    const today = dayIn(clock.now(), timeZone);
    const last30Start = dayStartsAt(addDaysIso(today, -29), timeZone);
    const last30End = dayStartsAt(addDaysIso(today, 1), timeZone);
    const received = await db.select({ paidAt: payments.paymentDate, amount: payments.amount })
      .from(payments)
      .where(and(
        eq(payments.organizationId, orgId),
        countedPayment(),
        gte(payments.paymentDate, startDate),
        lte(payments.paymentDate, endDate)
      ));
    const centsByDay = new Map<string, number>();
    for (const p of received) {
      const day = dayIn(p.paidAt, timeZone);
      centsByDay.set(day, (centsByDay.get(day) ?? 0) + centsFromDecimal(p.amount));
    }
    const revenueOverTime = [...centsByDay]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, cents]) => ({ date, revenue: cents / 100 }));
    const totalCents = [...centsByDay.values()].reduce((sum, cents) => sum + cents, 0);

    const [last30] = await db.select({ total: sum(payments.amount) })
      .from(payments)
      .where(and(
        eq(payments.organizationId, orgId),
        countedPayment(),
        gte(payments.paymentDate, last30Start),
        lt(payments.paymentDate, last30End)
      ));

    return {
      revenueOverTime,
      totalRevenue: totalCents / 100,
      // Today and the 29 days before it, whatever range is picked. The page
      // took the last seven days that HAD a payment for the last seven days,
      // and called $9,000 "current MRR" on $2,400 a month.
      receivedLast30Days: Number(last30?.total ?? 0),
      // `avgDealSize` (note payments divided by closed deals) was here: not the
      // size of anything.
      // `projectedRevenue: totalRevenue * 1.1` was here and is deleted. A flat
      // 10% growth multiplier is not a projection — it is an assumption wearing
      // one, and it was exported to the customer's CSV as "Projected revenue".
      // The standard already exists 200 lines below in this same file:
      // getConversionRates returns honest-empty with the comment "are NOT
      // tracked, so we return honest-empty rather than fabricating".
      // 2026-12-30: the page's own three-month projection went too. It
      // compounded that same "current MRR".
    };
  },

  async getLeadMetrics(this: DatabaseStorage, orgId: number, dateRange: { startDate: Date; endDate: Date }) {
    const { startDate, endDate } = dateRange;
    
    const allLeadsResult = await db.select({ count: count() })
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)));
    const totalLeads = Number(allLeadsResult[0]?.count || 0);
    
    const newLeadsResult = await db.select({ count: count() })
      .from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        gte(leads.createdAt, startDate),
        lte(leads.createdAt, endDate),
        isNull(leads.deletedAt),
      ));
    const newLeads = Number(newLeadsResult[0]?.count || 0);
    
    const convertedResult = await db.select({ count: count() })
      .from(leads)
      .where(and(
        eq(leads.organizationId, orgId),
        eq(leads.status, 'closed'),
        isNull(leads.deletedAt),
      ));
    const convertedLeads = Number(convertedResult[0]?.count || 0);
    const conversionRate = totalLeads > 0 ? (convertedLeads / totalLeads) * 100 : 0;
    
    const sourceResults = await db.select({
      source: leads.source,
      count: count(),
    })
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .groupBy(leads.source);
    
    const leadsBySource = sourceResults.map(r => ({
      source: r.source || 'Unknown',
      count: Number(r.count),
    }));
    
    const statusResults = await db.select({
      status: leads.status,
      count: count(),
    })
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .groupBy(leads.status);
    
    const leadsByStatus = statusResults.map(r => ({
      status: r.status,
      count: Number(r.count),
    }));
    
    return {
      totalLeads,
      newLeads,
      convertedLeads,
      conversionRate: Number(conversionRate.toFixed(1)),
      leadsBySource,
      leadsByStatus,
    };
  },

  async getDealMetrics(this: DatabaseStorage, orgId: number, dateRange: { startDate: Date; endDate: Date }) {
    // A deleted deal is stored as status "deleted" (deleteProperty's cascade,
    // bulkDeleteDeals). It is a deal withdrawn from the count, not a deal in
    // a stage, so it is not counted in the total, gets no "deleted" bar in
    // the stage chart and does not move the average deal value. The rule is
    // the deals list's own (dealRepo leaves ADMINISTRATIVE_DEAL_STATUSES
    // out), so the page's figures count the deals the list shows.
    const allDealsResult = await db.select({ count: count() })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])));
    const totalDeals = Number(allDealsResult[0]?.count || 0);
    
    const wonDealsResult = await db.select({ count: count() })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        eq(deals.status, 'closed')
      ));
    const wonDeals = Number(wonDealsResult[0]?.count || 0);
    
    const lostDealsResult = await db.select({ count: count() })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        // 'dead' is a LEAD status (pipeline-status.ts LEAD_STATUSES), never a
        // deal one, so it matched nothing and the win-rate denominator was
        // short by every cancelled-but-not-'dead' deal. 'cancelled' is the
        // deal vocabulary's only loss terminal.
        eq(deals.status, 'cancelled')
      ));
    const lostDeals = Number(lostDealsResult[0]?.count || 0);
    
    const winRate = (wonDeals + lostDeals) > 0 ? (wonDeals / (wonDeals + lostDeals)) * 100 : 0;
    
    const stageResults = await db.select({
      stage: deals.status,
      count: count(),
      // An open deal at its value (dealValue.ts); a closed or cancelled one at its agreed price only.
      valueCents: sql<string>`coalesce(sum(case when ${inArray(deals.status, ACTIVE_DEAL_STATUSES)} then ${dealValueCentsSql()} else round(${deals.acceptedAmount} * 100) end), 0)`,
    })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])))
      .groupBy(deals.status);
    
    const dealsByStage = stageResults.map(r => ({
      stage: r.stage,
      count: Number(r.count),
      value: Number(r.valueCents) / 100,
    }));
    
    return {
      totalDeals,
      wonDeals,
      lostDeals,
      winRate: Number(winRate.toFixed(1)),
      dealsByStage,
      // Buying and selling are different prices, and an open deal has none yet.
      ...averagePrices(await readClosedDeals(orgId, await resolveOrgTimeZone(orgId))),
    };
  },

  async getCampaignMetrics(this: DatabaseStorage, orgId: number, dateRange: { startDate: Date; endDate: Date }) {
    const stored = await db.select()
      .from(campaigns)
      .where(eq(campaigns.organizationId, orgId));
    const allCampaigns = await withLoggedReplies(orgId, stored);
    
    const campaignData = allCampaigns.map(c => ({
      id: c.id,
      name: c.name,
      sent: c.totalSent || 0,
      responses: c.totalResponded || 0,
      // Null when no reply is logged: that is not a measured 0%.
      responseRate: round1(campaignReplyRate(c.totalResponded || 0, c.totalSent || 0)),
      roi: 0,
    }));
    
    const totalSent = campaignData.reduce((sum, c) => sum + c.sent, 0);
    const totalResponses = campaignData.reduce((sum, c) => sum + c.responses, 0);
    const avgResponseRate = campaignReplyRate(totalResponses, totalSent);
    
    return {
      campaigns: campaignData,
      totalSent,
      totalResponses,
      avgResponseRate: round1(avgResponseRate),
    };
  },

  async getDealVelocity(this: DatabaseStorage, orgId: number, _dateRange: { startDate: Date; endDate: Date }) {
    // Truth-immutable: report only what the data supports. We have
    // created_at and closing_date on closed deals, so the total
    // create→close cycle time is real. Per-stage durations are NOT
    // tracked (no stage-history table), so we return an empty per-stage
    // breakdown and no fabricated bottleneck rather than random numbers.
    const closedDeals = await db.select({
      createdAt: deals.createdAt,
      closingDate: deals.closingDate,
    })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        eq(deals.status, 'closed')
      ));

    const cycleDays = closedDeals
      .map((d) => {
        if (!d.createdAt || !d.closingDate) return null;
        const ms = new Date(d.closingDate).getTime() - new Date(d.createdAt).getTime();
        return ms >= 0 ? ms / 86_400_000 : null;
      })
      .filter((v): v is number => v !== null);

    const avgTotalDays = cycleDays.length > 0
      ? Math.round(cycleDays.reduce((sum, v) => sum + v, 0) / cycleDays.length)
      : null;

    return {
      // Per-stage durations are not yet tracked — honest empty, not random.
      avgDaysPerStage: [] as { stage: string; avgDays: number }[],
      avgTotalDays,
      bottleneckStage: null as string | null,
    };
  },

  async getPipelineValue(this: DatabaseStorage, orgId: number) {
    const stageResults = await db.select({
      stage: deals.status,
      valueCents: sql<string>`coalesce(sum(${dealValueCentsSql()}), 0)`,
      count: count(),
    })
      .from(deals)
      .where(and(
        eq(deals.organizationId, orgId),
        // Same canonical list as getExecutiveMetrics — the pipeline-value
        // chart repeated the identical four non-canonical literals and was
        // structurally empty for the same reason.
        inArray(deals.status, ACTIVE_DEAL_STATUSES)
      ))
      .groupBy(deals.status);
    
    const stageValues = stageResults.map(r => ({
      stage: r.stage,
      value: Number(r.valueCents) / 100,
      count: Number(r.count),
    }));
    
    const totalValue = stageValues.reduce((sum, s) => sum + s.value, 0);
    
    return {
      stageValues,
      totalValue,
    };
  },

  async getConversionRates(this: DatabaseStorage, orgId: number, _dateRange: { startDate: Date; endDate: Date }) {
    // Truth-immutable: the overall win rate is computable from real
    // won/lost counts. Per-stage conversion rates and categorized loss
    // reasons are NOT tracked, so we return honest-empty for those rather
    // than fabricating per-stage rates or invented loss-reason tallies.
    const wonDeals = await db.select({ count: count() })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), eq(deals.status, 'closed')));
    const lostDeals = await db.select({ count: count() })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), eq(deals.status, 'cancelled')));

    const won = Number(wonDeals[0]?.count || 0);
    const lost = Number(lostDeals[0]?.count || 0);
    const overallWinRate = (won + lost) > 0 ? (won / (won + lost)) * 100 : 0;

    return {
      // Per-stage conversion requires a stage-history table we don't have.
      stageConversions: [] as { fromStage: string; toStage: string; rate: number }[],
      overallWinRate: Number(overallWinRate.toFixed(1)),
      // Loss reasons are not captured as structured data — honest empty.
      lossReasons: [] as { reason: string; count: number }[],
      sampleSize: won + lost,
    };
  },
};

export type AnalyticsRepo = typeof analyticsRepo;
