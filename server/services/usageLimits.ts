import { db } from "../storage";
import { organizations, leads, properties, notes, campaigns, usageEvents, aiTelemetryEvents } from "@shared/schema";
import { eq, and, gte, count, sum, ne, sql, inArray, isNull } from "drizzle-orm";
import { realLead, realNote, realProperty } from "./onboarding/sampleFilters";
import { isAiAllowanceSpent, ALLOWANCE_COUNTED_ORIGINS } from "./aiAllowanceRule";
import { effectiveSeatAllowance, planAdmitsSeats, seatRuleFor } from "@shared/billing/seats";
// Lens 3 (Pricing Coherence): tier limits live in shared/billing so the
// pricing page, upgrade modal, and server gate can never drift. Re-exported
// from this module for back-compat with existing imports.
import {
  TIER_LIMITS,
  FOUNDER_TIER_LIMITS,
  limitsTierFor,
  PRICING_FEATURE_FLAGS,
  AI_TURNS_BYOK_WARN_RATIO,
  isTierVisible,
  getVisibleTiers,
  type SubscriptionTier,
  type ResourceType,
  type TierLimits,
} from "@shared/billing/tier-limits";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { liveNote } from "../storage/liveNotes";
import { effectiveTierFor, isOnTrial } from "./effectiveTier";
import {
  TRIAL_AI_ALLOWANCE_CENTS,
  aiSpentCentsSince,
  includedAiCountedFrom,
  trialStartOf,
} from "./trialAiAllowance";

export {
  TIER_LIMITS,
  FOUNDER_TIER_LIMITS,
  PRICING_FEATURE_FLAGS,
  isTierVisible,
  getVisibleTiers,
};
export type { SubscriptionTier, ResourceType, TierLimits };

export interface UsageLimitResult {
  allowed: boolean;
  current: number;
  limit: number | null;
  resourceType: ResourceType;
  /** The tier whose limit applied: Pro during an open trial (effectiveTier.ts). */
  tier: SubscriptionTier;
  /** True when `tier` comes from a trial, not from a plan the org is on. */
  onTrial?: boolean;
}

/**
 * `tier` is the EFFECTIVE tier (features and limits: Pro during an open
 * trial, founder ruling 16). `storedTier` is the plan the org is on, whose
 * monthly AI allowance applies outside a trial; an open trial has its own
 * (`trialStart` set, ruling 20).
 */
async function getOrganizationTierAndFounderStatus(organizationId: number): Promise<{
  tier: SubscriptionTier;
  storedTier: SubscriptionTier;
  isFounder: boolean;
  onTrial: boolean;
  trialStart: Date | null;
}> {
  const [org] = await db
    .select({
      subscriptionTier: organizations.subscriptionTier,
      isFounder: organizations.isFounder,
      trialStartedAt: organizations.trialStartedAt,
      trialEndsAt: organizations.trialEndsAt,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));

  if (!org) return { tier: "free", storedTier: "free", isFounder: false, onTrial: false, trialStart: null };

  return {
    tier: effectiveTierFor(org),
    storedTier: limitsTierFor(org.subscriptionTier),
    isFounder: org.isFounder || false,
    onTrial: isOnTrial(org),
    trialStart: isOnTrial(org) ? trialStartOf(org) : null,
  };
}

/**
 * The included AI an org has right now, in cents of real AI cost: the trial's
 * $20 over the whole trial (founder ruling 20), else the plan's monthly
 * allowance. Free has none (null).
 */
async function includedAi(
  organizationId: number,
  org: { storedTier: SubscriptionTier; trialStart: Date | null },
): Promise<{ threshold: number | null; current: number }> {
  if (org.trialStart) {
    return { threshold: TRIAL_AI_ALLOWANCE_CENTS, current: await aiSpentCentsSince(organizationId, org.trialStart) };
  }
  return {
    threshold: TIER_LIMITS[org.storedTier].aiAllowanceCents,
    current: await getMonthlyCustomerAiSpendCents(organizationId),
  };
}

// Plan limits count the CUSTOMER's records, not the sample book "Try with
// sample data" seeds (on by default at onboarding): the free tier allows 3
// properties and 2 notes, and the sample book alone reached both, so a new
// free org was at its limit before adding anything (DEFECT-0147).
async function getLeadCount(organizationId: number): Promise<number> {
  const [result] = await db
    .select({ count: count() })
    .from(leads)
    // Nor a lead the customer deleted (DEFECT-0273).
    .where(and(eq(leads.organizationId, organizationId), realLead(), sql`${leads.deletedAt} IS NULL`));
  return result?.count ?? 0;
}

async function getPropertyCount(organizationId: number): Promise<number> {
  const [result] = await db
    .select({ count: count() })
    .from(properties)
    // A deleted property no longer counts toward the plan (DEFECT-0183
    // audit): bulk delete now soft-deletes like the single delete, and a
    // soft-deleted row counted, so deleting never freed the limit.
    .where(and(eq(properties.organizationId, organizationId), realProperty(), ne(properties.status, "deleted")));
  return result?.count ?? 0;
}

async function getNoteCount(organizationId: number): Promise<number> {
  const [result] = await db
    .select({ count: count() })
    .from(notes)
    // Nor a note the customer deleted (DEFECT-0183/0273 family: a
    // soft-deleted row counted, so deleting never freed the limit).
    .where(and(eq(notes.organizationId, organizationId), realNote(), liveNote()));
  return result?.count ?? 0;
}

async function getCampaignCount(organizationId: number): Promise<number> {
  const [result] = await db
    .select({ count: count() })
    .from(campaigns)
    .where(eq(campaigns.organizationId, organizationId));
  return result?.count ?? 0;
}

/**
 * Sum of Pax message turns ("ai_request" usage events) inside the current
 * calendar-month window.
 *
 * Window correction (2026-06-06): this used to be a daily window
 * (`getMonthlyAiRequestCount`) which combined with a 500/day Starter cap
 * produced a -980% gross margin (~$225/mo COGS at full utilization vs
 * $16.67/mo billed revenue). The window is now monthly to match the cap
 * semantics in `TIER_LIMITS[*].ai_requests` and the customer's mental
 * model of "messages per billing cycle". Rolling 30 days would be more
 * forgiving but billing cycles are anchored to calendar months on Stripe
 * subscriptions, so the calendar-month window keeps the two in sync.
 * In the month an org buys, the count starts at the purchase: the trial's
 * messages are not the plan's (founder ruling 20).
 */
export async function getMonthlyAiRequestCount(
  organizationId: number,
  executor: Pick<typeof db, "select"> = db,
): Promise<number> {
  const now = clock.now();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const countedFrom = await includedAiCountedFrom(organizationId, monthStart, executor);

  const [result] = await executor
    .select({ total: sum(usageEvents.quantity) })
    .from(usageEvents)
    .where(
      and(
        eq(usageEvents.organizationId, organizationId),
        eq(usageEvents.eventType, "ai_request"),
        gte(usageEvents.createdAt, countedFrom)
      )
    );

  return Number(result?.total ?? 0);
}

/**
 * The org's CUSTOMER-TRIGGERED platform AI spend this calendar month, in
 * cents — what the shared monthly AI allowance is measured against (founder
 * decision 2026-10-08). Counts ai_telemetry_events rows with origin
 * 'customer' only: background work the org did not trigger, platform AI, and
 * BYOK calls ($0) never draw it down. Same window as the turn count.
 */
async function getMonthlyCustomerAiSpendCents(organizationId: number): Promise<number> {
  const now = clock.now();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const countedFrom = await includedAiCountedFrom(organizationId, monthStart);
  const [result] = await db
    .select({ cents: sql<string>`COALESCE(SUM(${aiTelemetryEvents.estimatedCostCents}), 0)` })
    .from(aiTelemetryEvents)
    .where(
      and(
        eq(aiTelemetryEvents.organizationId, organizationId),
        // Customer-triggered spend, plus background work the org pays for in
        // credits past its allowance (founder decision 2026-10-17).
        inArray(aiTelemetryEvents.origin, [...ALLOWANCE_COUNTED_ORIGINS]),
        gte(aiTelemetryEvents.createdAt, countedFrom),
      ),
    );
  const cents = Number(result?.cents ?? 0);
  return Number.isFinite(cents) && cents > 0 ? cents : 0;
}

export interface UsageLimitOptions {
  isFounder?: boolean;
}

export async function checkUsageLimit(
  organizationId: number,
  resourceType: ResourceType,
  options: UsageLimitOptions = {}
): Promise<UsageLimitResult> {
  const { tier, isFounder: orgIsFounder, onTrial } = await getOrganizationTierAndFounderStatus(organizationId);
  const isFounder = options.isFounder ?? orgIsFounder;
  
  // Founders have unlimited access
  const limits = isFounder ? FOUNDER_TIER_LIMITS : TIER_LIMITS[tier];
  const limit = limits[resourceType];
  
  let current: number;
  
  switch (resourceType) {
    case "leads":
      current = await getLeadCount(organizationId);
      break;
    case "properties":
      current = await getPropertyCount(organizationId);
      break;
    case "notes":
      current = await getNoteCount(organizationId);
      break;
    case "ai_requests":
      current = await getMonthlyAiRequestCount(organizationId);
      break;
    case "campaigns":
      // Without this counter `current` fell through to 0, so a campaigns
      // gate could never trip a paid tier's cap (WS1, 2026-07-07 — the same
      // pass that added the missing usageLimitGate to POST /api/campaigns).
      current = await getCampaignCount(organizationId);
      break;
    default:
      current = 0;
  }
  
  // Founders are always allowed
  let allowed = isFounder || limit === null || current < limit;

  // Tier 1I (Economics guardrail): an active AI BYOK credential lifts the
  // platform `ai_requests` cap entirely — those turns route through the
  // customer's own key (zero platform COGS), so capping them would punish
  // exactly the orgs that took the BYOK path. Checked lazily (only when the
  // cap would otherwise block) to keep the hot path one query lighter.
  if (!allowed && resourceType === "ai_requests") {
    try {
      const { getActiveAiByokChannel } = await import("./byok/aiByok");
      if (await getActiveAiByokChannel(organizationId)) {
        allowed = true;
      }
    } catch {
      // BYOK lookup failed — keep the cap (safe default).
    }
  }

  return {
    allowed,
    current,
    limit,
    resourceType,
    tier: isFounder ? "enterprise" : tier, // Show enterprise tier for founders
    ...(onTrial && !isFounder ? { onTrial: true } : {}),
  };
}

export async function getAllUsageLimits(
  organizationId: number,
  options: UsageLimitOptions = {}
): Promise<{
  /** The tier whose limits apply now: Pro during an open trial. */
  tier: SubscriptionTier;
  /** The plan the org is on (and billed for): "free" during a trial. */
  plan: SubscriptionTier;
  /** True while a free org's trial window is open. */
  onTrial: boolean;
  usage: Record<ResourceType, { current: number; limit: number | null; percentage: number | null }>;
  isFounder?: boolean;
  /**
   * Tier 1I — monthly AI-turn BYOK threshold snapshot for the client
   * (Pax banner at ≥80%, blocked state with a CTA to /settings/byok).
   */
  aiTurns: {
    /** Cents of included AI used: this month, or this trial when `trial`. */
    current: number;
    /** The included AI in cents (null = no wall). */
    threshold: number | null;
    /** True when the two figures are the trial's, for the whole trial. */
    trial: boolean;
    unit: "cents";
    percentage: number | null;
    /** True at ≥ AI_TURNS_BYOK_WARN_RATIO of the threshold (not blocked yet). */
    warning: boolean;
    /** True at/past the threshold without an active AI key. */
    blocked: boolean;
    byokActive: boolean;
    byokAvailable: boolean;
    byokSettingsUrl: string;
  };
}> {
  const { tier, storedTier, isFounder: orgIsFounder, onTrial, trialStart } = await getOrganizationTierAndFounderStatus(organizationId);
  const isFounder = options.isFounder ?? orgIsFounder;
  const limits = isFounder ? FOUNDER_TIER_LIMITS : TIER_LIMITS[tier];

  const [leadCount, propertyCount, noteCount, aiRequestCount, campaignCount] = await Promise.all([
    getLeadCount(organizationId),
    getPropertyCount(organizationId),
    getNoteCount(organizationId),
    getMonthlyAiRequestCount(organizationId),
    getCampaignCount(organizationId),
  ]);

  // The included-AI snapshot (founder decision 2026-10-08): cents of AI spend,
  // not turns.
  const { current: aiSpendCents, threshold: aiThreshold } = isFounder
    ? { current: 0, threshold: FOUNDER_TIER_LIMITS.aiAllowanceCents }
    : await includedAi(organizationId, { storedTier, trialStart });
  let aiByokActive = false;
  if (!isFounder) {
    try {
      const { getActiveAiByokChannel } = await import("./byok/aiByok");
      aiByokActive = (await getActiveAiByokChannel(organizationId)) !== null;
    } catch {
      aiByokActive = false;
    }
  }
  const aiBlocked = !isFounder && !aiByokActive && aiThreshold !== null && aiSpendCents >= aiThreshold;
  const aiWarning = !isFounder && !aiByokActive && !aiBlocked && aiThreshold !== null
    && aiSpendCents >= aiThreshold * AI_TURNS_BYOK_WARN_RATIO;

  const calculatePercentage = (current: number, limit: number | null): number | null => {
    if (limit === null) return null;
    return Math.round((current / limit) * 100);
  };

  return {
    aiTurns: {
      // Cents of included AI used / included (unit: "cents").
      current: Math.round(aiSpendCents * 100) / 100,
      threshold: aiThreshold,
      trial: trialStart !== null && !isFounder,
      unit: "cents" as const,
      percentage: calculatePercentage(aiSpendCents, aiThreshold),
      warning: aiWarning,
      blocked: aiBlocked,
      byokActive: aiByokActive,
      byokAvailable: limits.byokSupport || tier === "starter",
      byokSettingsUrl: "/settings/byok",
    },
    tier: isFounder ? "enterprise" : tier,
    plan: isFounder ? "enterprise" : storedTier,
    onTrial: onTrial && !isFounder,
    isFounder,
    usage: {
      leads: {
        current: leadCount,
        limit: limits.leads,
        percentage: calculatePercentage(leadCount, limits.leads),
      },
      properties: {
        current: propertyCount,
        limit: limits.properties,
        percentage: calculatePercentage(propertyCount, limits.properties),
      },
      notes: {
        current: noteCount,
        limit: limits.notes,
        percentage: calculatePercentage(noteCount, limits.notes),
      },
      ai_requests: {
        current: aiRequestCount,
        limit: limits.ai_requests,
        percentage: calculatePercentage(aiRequestCount, limits.ai_requests),
      },
      campaigns: {
        current: campaignCount,
        limit: limits.campaigns,
        percentage: calculatePercentage(campaignCount, limits.campaigns),
      },
    },
  };
}

// ============================================
// TIER 1I — AI-TURN BYOK THRESHOLD GATE (2026-06-10)
// ============================================
//
// Founder decision: mandatory BYOK past a generous monthly turn threshold —
// NOT a hard ceiling, NOT metered overage. Below the per-tier threshold
// (TIER_LIMITS[*].aiTurnsByokThreshold) Pax turns ride the platform key.
// Past it, the org must add their own AI key (Settings → Your provider
// keys) — and with a key configured, usage is unlimited at zero platform
// COGS. Existing drafts/conversations stay readable either way; only NEW
// AI turns are gated.

export interface AiTurnGateResult {
  allowed: boolean;
  /** Why a refusal happened. `byok_required` is the threshold wall. */
  reason?: "byok_required";
  /** How this org's AI calls are billed/routed right now. */
  mode: "founder" | "byok" | "platform";
  /**
   * Included AI used, in CENTS of real cost, not turns (founder decision
   * 2026-10-08): the month's customer-triggered spend, or everything the trial
   * has spent when `onTrial`.
   */
  current: number;
  /** The included AI in cents: the plan's per month, or the trial's (null = no allowance wall). */
  threshold: number | null;
  /** True when the two figures are the trial's $20, for the whole trial (ruling 20). */
  onTrial?: boolean;
  /** The unit of current/threshold. */
  unit: "cents";
  /** True at ≥ AI_TURNS_BYOK_WARN_RATIO of the threshold (and not blocked). */
  warning: boolean;
  /** Whether this tier can self-serve a BYOK key for AI channels. */
  byokAvailable: boolean;
  /** Whether an active AI BYOK credential exists. */
  byokActive: boolean;
  tier: SubscriptionTier;
}

/**
 * Threshold-crossing telemetry — structured log + one system_alerts row per
 * org per calendar month (the growth machine consumes this signal). Best
 * effort: never throws into the gate.
 */
async function recordAiByokThresholdCrossing(args: {
  organizationId: number;
  tier: SubscriptionTier;
  current: number;
  threshold: number;
  onTrial: boolean;
}): Promise<void> {
  const { organizationId, tier, current, threshold, onTrial } = args;
  logger.warn("[ai-turns] org crossed monthly BYOK threshold", {
    organizationId,
    metadata: { tier, current, threshold, signal: "ai_byok_threshold_crossed" },
  });
  try {
    const { systemAlerts } = await import("@shared/schema");
    const { eq: eqOp, and: andOp, gte: gteOp } = await import("drizzle-orm");
    const now = clock.now();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    // Dedup: one alert per org per month.
    const existing = await db
      .select({ id: systemAlerts.id })
      .from(systemAlerts)
      .where(
        andOp(
          eqOp(systemAlerts.organizationId, organizationId),
          eqOp(systemAlerts.type, "ai_byok_threshold_crossed"),
          gteOp(systemAlerts.createdAt, monthStart),
        ),
      );
    if (existing.length > 0) return;
    await db.insert(systemAlerts).values({
      type: "ai_byok_threshold_crossed",
      alertType: "revenue_at_risk",
      severity: "warning",
      title: onTrial ? "Trial used its included AI" : "Org used its monthly AI allowance",
      message: onTrial
        ? `Org ${organizationId} used $${(current / 100).toFixed(2)} of the $${(threshold / 100).toFixed(2)} of AI its trial includes. ` +
          `Its AI now needs a plan, credits or its own key.`
        : `Org ${organizationId} (${tier}) used $${(current / 100).toFixed(2)} of included AI this month — ` +
        `past the plan's $${(threshold / 100).toFixed(2)} shared monthly AI allowance. Without BYOK their ` +
        `AI calls are paused; this is a prime BYOK-onboarding / expansion conversation.`,
      organizationId,
      relatedEntityType: "organization",
      relatedEntityId: organizationId,
      metadata: { tier, current, threshold },
    });
  } catch (err) {
    logger.warn(
      "[ai-turns] failed to write threshold-crossing alert (non-blocking)",
      err instanceof Error ? err : undefined,
    );
  }
}

/** Whether a Pax message is still under the plan's monthly message cap — a
 * read for paxTurnFunding's lane decision; it never refuses anything (a refusal
 * of the cap goes through refusePlanLimit). */
export async function aiMessageCapAllows(organizationId: number, options: UsageLimitOptions = {}): Promise<boolean> {
  return (await checkUsageLimit(organizationId, "ai_requests", options)).allowed;
}

/**
 * The Tier 1I gate every AI-turn route consults before spending platform
 * AI dollars. Resolution order:
 *
 *   founder            → allowed (mode "founder")
 *   active AI BYOK key → allowed, unlimited (mode "byok", their key/spend)
 *   tier threshold null→ allowed (the plain ai_requests cap governs)
 *   under threshold    → allowed; `warning` at ≥ 80%
 *   at/past threshold  → refused with reason "byok_required"
 */
export async function checkAiTurnGate(
  organizationId: number,
  options: UsageLimitOptions = {},
): Promise<AiTurnGateResult> {
  const { tier, storedTier, isFounder: orgIsFounder, trialStart } = await getOrganizationTierAndFounderStatus(organizationId);
  const isFounder = options.isFounder ?? orgIsFounder;
  const limits = isFounder ? FOUNDER_TIER_LIMITS : TIER_LIMITS[tier];
  const byokAvailable = limits.byokSupport || tier === "starter"; // AI channels open to all paid tiers

  if (isFounder) {
    return {
      allowed: true,
      mode: "founder",
      current: 0,
      threshold: null,
      warning: false,
      byokAvailable: true,
      byokActive: false,
      tier: "enterprise",
      unit: "cents",
    };
  }

  let byokActive = false;
  try {
    const { getActiveAiByokChannel } = await import("./byok/aiByok");
    byokActive = (await getActiveAiByokChannel(organizationId)) !== null;
  } catch {
    byokActive = false; // lookup hiccup → platform path (threshold applies)
  }

  // The trial's own $20, else the STORED plan's monthly allowance. Connecting
  // an own AI key is a feature, so that follows the effective tier.
  const { threshold, current } = await includedAi(organizationId, { storedTier, trialStart });
  const onTrial = trialStart !== null;

  if (byokActive) {
    return {
      allowed: true,
      mode: "byok",
      current,
      threshold,
      warning: false,
      byokAvailable,
      byokActive: true,
      tier,
      unit: "cents",
      ...(onTrial ? { onTrial: true } : {}),
    };
  }

  if (threshold === null) {
    return {
      allowed: true,
      mode: "platform",
      current,
      threshold: null,
      warning: false,
      byokAvailable,
      byokActive: false,
      tier,
      unit: "cents",
      ...(onTrial ? { onTrial: true } : {}),
    };
  }

  const blocked = isAiAllowanceSpent({ mode: "platform", threshold, current });
  const warning = !blocked && current >= threshold * AI_TURNS_BYOK_WARN_RATIO;

  if (blocked) {
    // Fire-and-forget — never let telemetry slow or fail the gate.
    void recordAiByokThresholdCrossing({ organizationId, tier, current, threshold, onTrial });
  }

  return {
    allowed: !blocked,
    ...(blocked ? { reason: "byok_required" as const } : {}),
    mode: "platform",
    current,
    threshold,
    warning,
    byokAvailable,
    byokActive: false,
    tier,
    unit: "cents",
    ...(onTrial ? { onTrial: true } : {}),
  };
}

export class UsageLimitError extends Error {
  public statusCode = 429;
  public current: number;
  public limit: number;
  public resourceType: ResourceType;
  public tier: SubscriptionTier;
  
  constructor(result: UsageLimitResult) {
    const resourceLabel = result.resourceType === "ai_requests"
      ? "monthly Pax messages"
      : result.resourceType;
    
    super(
      `You have reached your ${resourceLabel} limit (${result.current}/${result.limit}). ` +
      `Upgrade your plan to continue adding ${resourceLabel}.`
    );
    
    this.current = result.current;
    this.limit = result.limit!;
    this.resourceType = result.resourceType;
    this.tier = result.tier;
  }
}

// ============================================
// SEAT MANAGEMENT
// ============================================

export interface SeatInfo {
  tier: SubscriptionTier;
  includedSeats: number;
  additionalSeats: number;
  totalSeats: number;
  maxSeats: number | null;
  usedSeats: number;
  availableSeats: number;
  canAddSeats: boolean;
  seatPriceCents: number | null;
  hasTeamMessaging: boolean;
}

async function getOrganizationSeatData(organizationId: number): Promise<{
  tier: SubscriptionTier;
  seatCount: number | null;
  additionalSeats: number;
  isFounder: boolean;
}> {
  const [org] = await db
    .select({ 
      subscriptionTier: organizations.subscriptionTier,
      seatCount: organizations.seatCount,
      additionalSeats: organizations.additionalSeats,
      trialEndsAt: organizations.trialEndsAt,
      isFounder: organizations.isFounder 
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  
  if (!org) return { tier: "free", seatCount: null, additionalSeats: 0, isFounder: false };
  return {
    tier: effectiveTierFor(org),
    seatCount: org.seatCount,
    additionalSeats: org.additionalSeats || 0,
    isFounder: org.isFounder || false,
  };
}

async function getTeamMemberCount(organizationId: number): Promise<number> {
  const { teamMembers } = await import("@shared/schema");
  const [result] = await db
    .select({ count: count() })
    .from(teamMembers)
    .where(eq(teamMembers.organizationId, organizationId));
  return result?.count ?? 0;
}

export async function getSeatInfo(
  organizationId: number,
  options: UsageLimitOptions = {}
): Promise<SeatInfo & { isFounder?: boolean }> {
  const { tier, seatCount, additionalSeats: legacyAdditionalSeats, isFounder: orgIsFounder } =
    await getOrganizationSeatData(organizationId);
  const isFounder = options.isFounder ?? orgIsFounder;
  
  // Founders have unlimited access
  if (isFounder) {
    const usedSeats = await getTeamMemberCount(organizationId);
    return {
      tier: "enterprise",
      includedSeats: 1000,
      additionalSeats: 0,
      totalSeats: 1000,
      maxSeats: null,
      usedSeats,
      availableSeats: 1000 - usedSeats,
      canAddSeats: false, // Founders don't need to add seats
      seatPriceCents: null,
      hasTeamMessaging: true,
      isFounder: true,
    };
  }
  
  const usedSeats = await getTeamMemberCount(organizationId);
  
  // shared/billing/seats.ts is the seat rule — the same allowance the
  // invite check enforces, so this page never shows a seat it refuses.
  const rule = seatRuleFor(tier);
  const includedSeats = rule.includedSeats;
  const totalSeats = effectiveSeatAllowance(tier, seatCount, legacyAdditionalSeats);
  const additionalSeats = totalSeats - includedSeats;
  const maxSeats = rule.maxSeats;
  const availableSeats = totalSeats - usedSeats;
  const canAddSeats = planAdmitsSeats(tier, totalSeats + 1);
  
  // Team messaging is available if the org has 2+ total seats
  const hasTeamMessaging = totalSeats >= 2;
  
  return {
    tier,
    includedSeats,
    additionalSeats,
    totalSeats,
    maxSeats,
    usedSeats,
    availableSeats,
    canAddSeats,
    seatPriceCents: rule.seatPriceCents,
    hasTeamMessaging,
  };
}

export async function checkTeamMessagingAccess(
  organizationId: number,
  options: UsageLimitOptions = {}
): Promise<boolean> {
  const seatInfo = await getSeatInfo(organizationId, options);
  // Founders always have team messaging access (handled in getSeatInfo)
  return seatInfo.hasTeamMessaging;
}

export async function canAddMoreSeats(organizationId: number, seatsToAdd: number = 1): Promise<{
  allowed: boolean;
  reason?: string;
  currentTotal: number;
  maxSeats: number | null;
}> {
  const seatInfo = await getSeatInfo(organizationId);
  
  if (seatInfo.seatPriceCents === null) {
    return {
      allowed: false,
      reason: "Your plan does not support additional seats. Please upgrade.",
      currentTotal: seatInfo.totalSeats,
      maxSeats: seatInfo.maxSeats,
    };
  }
  
  if (seatInfo.maxSeats !== null && seatInfo.totalSeats + seatsToAdd > seatInfo.maxSeats) {
    return {
      allowed: false,
      reason: `Adding ${seatsToAdd} seat(s) would exceed your plan's maximum of ${seatInfo.maxSeats} seats.`,
      currentTotal: seatInfo.totalSeats,
      maxSeats: seatInfo.maxSeats,
    };
  }
  
  return {
    allowed: true,
    currentTotal: seatInfo.totalSeats,
    maxSeats: seatInfo.maxSeats,
  };
}
