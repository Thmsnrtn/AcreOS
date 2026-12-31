// IStorage contract — analytics & reporting (executive / revenue / lead / deal
// / campaign metrics, velocity, pipeline value, conversion rates). Moved
// VERBATIM out of the IStorage interface in server/storage.ts (monolith wave,
// 2026-12-06); IStorage extends this interface, so the declared storage
// surface is unchanged (tests/unit/monolithSplitPreservesPopulation.test.ts).
// The implementation lives in server/storage/analyticsRepo.ts, mixed into
// DatabaseStorage.prototype.

import type {
  count,
} from "drizzle-orm";
import type {
  campaigns,
} from "@shared/schema";

export interface AnalyticsStorageContract {
  // Analytics & Reporting
  getExecutiveMetrics(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    /** Payments received on the organization's own notes. Nothing else is in it. */
    totalRevenue: number;
    // Optional means NOT MEASURED — see analyticsRepo.getExecutiveMetrics.
    revenueChange?: number;
    activeNotesValue: number;
    notesValueChange?: number;
    dealsInPipeline: number;
    dealsChange?: number;
    /** % of the leads added in the period with a closed deal; null when none were added. */
    newLeadCloseRate: number | null;
    /** The organization bought notes, whose payments are not in these figures. */
    hasBoughtNotes: boolean;
  }>;
  getRevenueMetrics(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    revenueOverTime: { date: string; revenue: number }[];
    totalRevenue: number;
    receivedLast30Days: number;
  }>;
  getLeadMetrics(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    totalLeads: number;
    newLeads: number;
    convertedLeads: number;
    conversionRate: number;
    leadsBySource: { source: string; count: number }[];
    leadsByStatus: { status: string; count: number }[];
  }>;
  getDealMetrics(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    totalDeals: number;
    wonDeals: number;
    lostDeals: number;
    winRate: number;
    dealsByStage: { stage: string; count: number; value: number }[];
    /** On closed deals with a price recorded; null when there are none. */
    avgPurchasePrice: number | null;
    avgSalePrice: number | null;
  }>;
  getCampaignMetrics(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    campaigns: { id: number; name: string; sent: number; responses: number; responseRate: number | null; roi: number }[];
    totalSent: number;
    totalResponses: number;
    avgResponseRate: number | null;
  }>;
  getDealVelocity(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    avgDaysPerStage: { stage: string; avgDays: number }[];
    /** Null when no closed deal has both dates. */
    avgTotalDays: number | null;
    bottleneckStage: string | null;
  }>;
  getPipelineValue(orgId: number): Promise<{
    stageValues: { stage: string; value: number; count: number }[];
    totalValue: number;
  }>;
  getConversionRates(orgId: number, dateRange: { startDate: Date; endDate: Date }): Promise<{
    stageConversions: { fromStage: string; toStage: string; rate: number }[];
    overallWinRate: number;
    lossReasons: { reason: string; count: number }[];
  }>;
}
