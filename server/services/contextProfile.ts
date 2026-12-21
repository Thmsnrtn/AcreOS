/**
 * Context Profile Service — AcreOS Phase 2
 *
 * Detects investor type, experience level, and business focus
 * from their actual data in AcreOS, then surfaces the right
 * features and dashboard widgets for their workflow.
 *
 * Investor Types:
 *   - wholesaler       — volume buyer/seller, focus on leads + campaigns
 *   - note_investor    — seller financing focus, cash flow, borrower portal
 *   - fix_and_flip     — acquisition + exit pricing, timeline tracking
 *   - portfolio_builder — long-term holds, portfolio optimizer, cash flow
 *   - auction_hunter   — deal hunter, distress scoring, auto-bid rules
 *   - developer        — zoning, entitlement, subdivision potential
 *   - new_investor     — education first, guided workflows
 */

import { db } from '../db';
import {
  leads,
  properties,
  deals,
  organizations,
  campaigns,
  notes as financeNotes,
  taxSaleAuctions,
} from '../../shared/schema';
import { eq, count, isNull, and } from 'drizzle-orm';
import { clock } from "../utils/clock";
import { liveNote } from "../storage/liveNotes";
import { liveDeal, liveProperty } from "../storage/liveBook";

export type InvestorType =
  | 'wholesaler'
  | 'note_investor'
  | 'fix_and_flip'
  | 'portfolio_builder'
  | 'auction_hunter'
  | 'developer'
  | 'new_investor';

/**
 * Bridge: map the 14 onboarding businessType strings (defined in the
 * onboarding wizard + schema.ts) to our 7 InvestorType buckets.
 *
 * New verticals get mapped to their closest existing bucket until a
 * dedicated InvestorType is worth adding (requires its own primary
 * focus, widgets, quick actions — not just a label).
 */
export function mapBusinessTypeToInvestorType(businessType: string): InvestorType | null {
  const map: Record<string, InvestorType> = {
    land_flipper: 'wholesaler',
    residential_wholesaler: 'wholesaler',
    wholesaling: 'wholesaler',
    note_investor: 'note_investor',
    creative_finance: 'note_investor',
    fix_and_flip: 'fix_and_flip',
    buy_and_hold: 'portfolio_builder',
    multifamily: 'portfolio_builder',
    short_term_rental: 'portfolio_builder',
    commercial: 'portfolio_builder',
    mobile_home: 'portfolio_builder',
    tax_lien_deed: 'auction_hunter',
    developer: 'developer',
    subdivider: 'developer',
    agent_investor: 'wholesaler',
    hybrid: 'portfolio_builder',
  };
  return map[businessType] ?? null;
}

export interface ContextProfile {
  organizationId: number;
  investorType: InvestorType;
  experienceLevel: 'beginner' | 'intermediate' | 'advanced';
  primaryFocus: string[];
  suggestedModules: string[];
  dashboardWidgets: DashboardWidget[];
  quickActions: QuickAction[];
  detectedAt: string;
}

export interface DashboardWidget {
  id: string;
  title: string;
  priority: number; // 1 = highest
  reason: string;
}

export interface QuickAction {
  label: string;
  path: string;
  icon: string;
  reason: string;
}

const INVESTOR_CONFIGS: Record<InvestorType, {
  primaryFocus: string[];
  suggestedModules: string[];
  dashboardWidgets: Omit<DashboardWidget, 'reason'>[];
  quickActions: Omit<QuickAction, 'reason'>[];
}> = {
  wholesaler: {
    primaryFocus: ['Lead Volume', 'Campaign Performance', 'Offer Speed'],
    suggestedModules: ['Deal Hunter', 'Campaigns', 'Negotiation Copilot', 'Acquisition Radar'],
    dashboardWidgets: [
      { id: 'leads_pipeline', title: 'Lead Pipeline', priority: 1 },
      { id: 'campaign_response_rate', title: 'Campaign Response Rates', priority: 2 },
      { id: 'deal_hunter_today', title: 'New Deal Hunter Matches', priority: 3 },
      { id: 'active_negotiations', title: 'Active Negotiations', priority: 4 },
    ],
    quickActions: [
      { label: 'Import Leads', path: '/leads?import=true', icon: 'upload' },
      { label: 'Launch Campaign', path: '/campaigns?new=true', icon: 'megaphone' },
      { label: 'Hunt Deals', path: '/deal-hunter', icon: 'search' },
    ],
  },
  note_investor: {
    primaryFocus: ['Seller Financing', 'Cash Flow', 'Borrower Management'],
    suggestedModules: ['Finance', 'Cash Flow Forecaster', 'Capital Markets', 'Land Credit'],
    dashboardWidgets: [
      { id: 'active_notes', title: 'Active Seller Finance Notes', priority: 1 },
      { id: 'monthly_cash_flow', title: 'Monthly Cash Flow', priority: 2 },
      { id: 'upcoming_payments', title: 'Upcoming Payments', priority: 3 },
      { id: 'delinquency_watch', title: 'Delinquency Watch', priority: 4 },
    ],
    quickActions: [
      { label: 'Record Payment', path: '/finance?new=true', icon: 'dollar-sign' },
      { label: 'Cash Flow Forecast', path: '/cash-flow', icon: 'trending-up' },
      { label: 'Land Credit Check', path: '/land-credit', icon: 'shield' },
    ],
  },
  fix_and_flip: {
    primaryFocus: ['Acquisition Price', 'Exit Strategy', 'Timeline Tracking'],
    suggestedModules: ['AVM', 'Deals', 'Portfolio Optimizer', 'Vision AI'],
    dashboardWidgets: [
      { id: 'active_deals_timeline', title: 'Deals in Progress', priority: 1 },
      { id: 'avm_valuations', title: 'Recent Valuations', priority: 2 },
      { id: 'exit_opportunities', title: 'Exit Opportunities', priority: 3 },
      { id: 'market_conditions', title: 'Market Conditions', priority: 4 },
    ],
    quickActions: [
      { label: 'Run Valuation', path: '/avm', icon: 'trending-up' },
      // '/vision-ai' quick action removed 2026-08-01 — subsystem deleted.
      { label: 'List on Marketplace', path: '/marketplace', icon: 'store' },
    ],
  },
  portfolio_builder: {
    primaryFocus: ['Long-Term Returns', 'Diversification', 'Risk Management'],
    suggestedModules: ['Portfolio Optimizer', 'Market Intelligence', 'Cash Flow Forecaster', 'AVM'],
    dashboardWidgets: [
      { id: 'portfolio_performance', title: 'Portfolio Performance', priority: 1 },
      { id: 'monte_carlo_projection', title: 'Monte Carlo Projection', priority: 2 },
      { id: 'diversification_score', title: 'Diversification Score', priority: 3 },
      { id: 'market_predictions', title: 'Market Predictions', priority: 4 },
    ],
    quickActions: [
      { label: 'Optimize Portfolio', path: '/portfolio-optimizer', icon: 'bar-chart-2' },
      { label: 'Market Intelligence', path: '/market-intelligence', icon: 'globe' },
      { label: 'Run Cash Flow', path: '/cash-flow', icon: 'activity' },
    ],
  },
  auction_hunter: {
    primaryFocus: ['Distress Scores', 'Auto-Bid Rules', 'County Auctions'],
    suggestedModules: ['Deal Hunter', 'Acquisition Radar', 'Counties', 'Negotiation Copilot'],
    dashboardWidgets: [
      { id: 'todays_auctions', title: "Today's Deal Hunter Finds", priority: 1 },
      { id: 'high_distress_deals', title: 'High Distress Opportunities', priority: 2 },
      { id: 'auto_bid_status', title: 'Auto-Bid Rules Status', priority: 3 },
      { id: 'county_coverage', title: 'County Coverage', priority: 4 },
    ],
    quickActions: [
      { label: 'Deal Hunter', path: '/deal-hunter', icon: 'search' },
      { label: 'Browse Counties', path: '/counties', icon: 'map-pin' },
      { label: 'Acquisition Radar', path: '/radar', icon: 'target' },
    ],
  },
  developer: {
    primaryFocus: ['Zoning & Entitlement', 'Subdivision Potential', 'Regulatory Compliance'],
    suggestedModules: ['Vision AI', 'Compliance AI', 'AVM', 'Market Intelligence'],
    dashboardWidgets: [
      { id: 'zoning_opportunities', title: 'Zoning Opportunities', priority: 1 },
      { id: 'compliance_status', title: 'Compliance Status', priority: 2 },
      { id: 'satellite_analysis', title: 'Satellite Analysis Queue', priority: 3 },
      { id: 'regulatory_alerts', title: 'Regulatory Alerts', priority: 4 },
    ],
    quickActions: [
      // '/vision-ai' quick action removed 2026-08-01 — subsystem deleted.
      { label: 'Compliance Check', path: '/compliance', icon: 'shield-check' },
      { label: 'Tax Research', path: '/tax-researcher', icon: 'gavel' },
    ],
  },
  new_investor: {
    primaryFocus: ['Learning', 'First Deal', 'Guided Workflow'],
    suggestedModules: ['Academy', 'Leads', 'Deals', 'Negotiation Copilot'],
    dashboardWidgets: [
      { id: 'learning_progress', title: 'Academy Progress', priority: 1 },
      { id: 'starter_checklist', title: 'Getting Started Checklist', priority: 2 },
      { id: 'market_basics', title: 'Market Overview', priority: 3 },
      { id: 'first_lead', title: 'Find Your First Lead', priority: 4 },
    ],
    quickActions: [
      { label: 'Start Learning', path: '/academy', icon: 'graduation-cap' },
      { label: 'Add Your First Lead', path: '/leads?new=true', icon: 'user-plus' },
      { label: 'Get AI Help', path: '/command-center', icon: 'bot' },
    ],
  },
};

class ContextProfileService {
  private profileCache = new Map<number, ContextProfile>();

  /**
   * Analyze the organization's data to infer investor type and build context profile.
   */
  async buildProfile(organizationId: number): Promise<ContextProfile> {
    const signals = await this.gatherSignals(organizationId);
    // If the user told us at onboarding what they are, respect that
    // until their actual data strongly contradicts. Signal-based
    // inference only overrides the onboarding self-report once
    // total activity crosses a threshold (50+ combined entities) —
    // below that the user's stated intent is the best signal we have.
    const declared = await this.getDeclaredBusinessType(organizationId);
    const total = signals.leadCount + signals.propertyCount + signals.dealCount;
    const declaredInvestorType = declared ? mapBusinessTypeToInvestorType(declared) : null;
    const investorType = declaredInvestorType && total < 50
      ? declaredInvestorType
      : this.inferInvestorType(signals);
    const experienceLevel = this.inferExperienceLevel(signals);
    const config = INVESTOR_CONFIGS[investorType];

    const profile: ContextProfile = {
      organizationId,
      investorType,
      experienceLevel,
      primaryFocus: config.primaryFocus,
      suggestedModules: config.suggestedModules,
      dashboardWidgets: config.dashboardWidgets.map(w => ({
        ...w,
        reason: this.buildWidgetReason(w.id, signals, investorType),
      })),
      quickActions: config.quickActions.map(a => ({
        ...a,
        reason: `Recommended for ${investorType.replace('_', ' ')} investors`,
      })),
      detectedAt: clock.now().toISOString(),
    };

    this.profileCache.set(organizationId, profile);
    return profile;
  }

  /**
   * Get the context profile (from cache or build fresh).
   */
  async getProfile(organizationId: number): Promise<ContextProfile> {
    const cached = this.profileCache.get(organizationId);
    if (cached) {
      const age = clock.nowMs() - new Date(cached.detectedAt).getTime();
      if (age < 6 * 60 * 60 * 1000) return cached; // 6-hour cache
    }
    return this.buildProfile(organizationId);
  }

  /**
   * Force invalidate and rebuild profile.
   */
  invalidate(organizationId: number): void {
    this.profileCache.delete(organizationId);
  }

  /**
   * Pull the onboarding-declared business type from the org record.
   * Schema stores it on organizations.onboardingData.businessType.
   * Returns null if onboarding was skipped or field is unset.
   */
  private async getDeclaredBusinessType(organizationId: number): Promise<string | null> {
    try {
      const [row] = await db
        .select({ onboardingData: organizations.onboardingData })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);
      const bt = (row?.onboardingData as any)?.businessType;
      return typeof bt === "string" && bt.length > 0 ? bt : null;
    } catch {
      return null;
    }
  }

  private async gatherSignals(organizationId: number): Promise<Record<string, number>> {
    const signals: Record<string, number> = {
      leadCount: 0,
      propertyCount: 0,
      dealCount: 0,
      campaignCount: 0,
      financeNoteCount: 0,
      auctionDealCount: 0,
    };

    try {
      const [leadResult] = await db
        .select({ count: count() })
        .from(leads)
        .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt)));
      signals.leadCount = Number(leadResult?.count || 0);
    } catch (_) {}

    try {
      const [propResult] = await db
        .select({ count: count() })
        .from(properties)
        .where(and(eq(properties.organizationId, organizationId), liveProperty()));
      signals.propertyCount = Number(propResult?.count || 0);
    } catch (_) {}

    try {
      const [dealResult] = await db
        .select({ count: count() })
        .from(deals)
        .where(and(eq(deals.organizationId, organizationId), liveDeal()));
      signals.dealCount = Number(dealResult?.count || 0);
    } catch (_) {}

    try {
      const [campResult] = await db
        .select({ count: count() })
        .from(campaigns)
        .where(eq(campaigns.organizationId, organizationId));
      signals.campaignCount = Number(campResult?.count || 0);
    } catch (_) {}

    // Seller-financed notes → note investor signal
    try {
      const [noteResult] = await db
        .select({ count: count() })
        .from(financeNotes)
        .where(and(eq(financeNotes.organizationId, organizationId), liveNote()));
      signals.financeNoteCount = Number(noteResult?.count || 0);
    } catch (_) {}

    // Auction deals — properties acquired at auction suggest an
    // auction-hunter profile. Count deals whose related property has
    // an auction source tag.
    try {
      const [auctionResult] = await db
        .select({ count: count() })
        .from(taxSaleAuctions)
        .where(eq(taxSaleAuctions.organizationId, organizationId));
      signals.auctionDealCount = Number(auctionResult?.count || 0);
    } catch (_) {}

    return signals;
  }

  private inferInvestorType(signals: Record<string, number>): InvestorType {
    const total = signals.leadCount + signals.propertyCount + signals.dealCount;

    // New investor — very little data
    if (total < 5) return 'new_investor';

    // Heavy campaign usage → wholesaler
    if (signals.campaignCount >= 3 && signals.leadCount > 20) return 'wholesaler';

    // Many leads but few properties → wholesaler or auction hunter
    if (signals.leadCount > 50 && signals.propertyCount < 5) {
      return signals.auctionDealCount > 5 ? 'auction_hunter' : 'wholesaler';
    }

    // Balanced leads + properties + deals → portfolio builder
    if (signals.propertyCount > 10 && signals.dealCount > 5) return 'portfolio_builder';

    // Finance notes suggest note investor
    if (signals.financeNoteCount > 3) return 'note_investor';

    // Default for moderate data
    if (signals.dealCount > 3) return 'fix_and_flip';

    return 'wholesaler';
  }

  private inferExperienceLevel(signals: Record<string, number>): 'beginner' | 'intermediate' | 'advanced' {
    const total = signals.leadCount + signals.propertyCount + signals.dealCount;
    if (total < 10) return 'beginner';
    if (total < 50) return 'intermediate';
    return 'advanced';
  }

  private buildWidgetReason(widgetId: string, signals: Record<string, number>, type: InvestorType): string {
    const typeLabel = type.replace(/_/g, ' ');
    const reasons: Record<string, string> = {
      leads_pipeline: `You have ${signals.leadCount} leads — track them here`,
      campaign_response_rate: `Optimize your ${signals.campaignCount} campaigns`,
      deal_hunter_today: 'Fresh distressed properties found overnight',
      active_negotiations: 'Monitor all active seller conversations',
      active_notes: 'Track your seller finance portfolio',
      monthly_cash_flow: 'Monitor note payments and cash position',
      portfolio_performance: `Your ${signals.propertyCount} properties at a glance`,
      monte_carlo_projection: 'AI-projected 5-year portfolio growth',
      todays_auctions: 'New auction opportunities from overnight scraping',
      learning_progress: 'Complete courses to unlock deals faster',
    };
    return reasons[widgetId] || `Key metric for ${typeLabel} investors`;
  }
}

export const contextProfileService = new ContextProfileService();
