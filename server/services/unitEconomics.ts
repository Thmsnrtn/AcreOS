/**
 * Customer Unit Economics — Lavender Week 12 (profit-margin dashboard).
 *
 * Two public entry points:
 *
 *   • `computeUnitEconomicsForOrg(orgId)` — recomputes a single org's
 *     trailing-30-day rollup and upserts the row keyed on
 *     (organizationId, computedDate). Used by both the nightly job and the
 *     "recompute now" affordance on /founder/unit-economics.
 *
 *   • `computeAllOrgs()` — iterates every org and writes a fresh snapshot
 *     for each. Wired into the self-rescheduling framework via
 *     server/index.ts → startCustomerUnitEconomicsJob.
 *
 * Cost sources (trailing 30 days) — Tier 2B "one money spine":
 *
 *   ALL variable costs are summed from `financial_ledger` (the system of
 *   record — see financial-ledger.ts; every postOpexSpent call site lands
 *   there with real provider-billed cents). One grouped query per org:
 *
 *   - AI:           category 'ai_tokens' (OpenRouter, actual billed cents)
 *                   + category 'voice' (ElevenLabs) folded into aiCostUsd.
 *   - Direct mail:  category 'mail' (Lob / PostGrid actual postage cents).
 *   - SMS:          category 'sms' (Twilio actual cents — replaces the old
 *                   hardcoded $0.0079 × outbound-message-count estimate).
 *   - Email:        category 'email'.
 *   - Skip trace:   category 'skip_trace'.
 *
 *   Counts (aiCallCount, smsCount, …) are ledger row counts per category —
 *   one posting per billed provider event. Two deliberate semantic shifts vs
 *   the pre-2B parallel-table reads: BYOK orgs post nothing to the ledger
 *   (the customer pays the provider directly), so their variable COGS is
 *   correctly $0 now; and $0-cost events (cached AI calls, mock sends)
 *   no longer inflate counts. category 'stripe_fee' is EXCLUDED from these
 *   six COGS columns, and it is NOT netted anywhere else: mrrUsd is list
 *   price, gross of processing fees. The margin is overstated by the fee,
 *   and the snapshot's breakdown notes say so (DEFECT-0133).
 *
 * Fixed-cost share:
 *   Sum of FIXED_COST_INPUTS_USD_MONTHLY (Fly + Postgres + Clerk + Sentry) is
 *   divided across the count of *paying* active orgs. Free-tier orgs are
 *   excluded from the divisor and assigned a zero share so they don't
 *   "subsidise" themselves into a negative margin we can't act on.
 *
 * Math invariant — `totalCogsUsd` is always recomputed as the sum of the six
 * cost columns; we never accept a caller-supplied total. Profit margin is
 * `mrr - cogs` and `marginPct` is `100 * margin / mrr` (with mrr=0 ⇒ 0% so
 * free-tier orgs render cleanly even when costs are positive).
 *
 * Alignment with `account_ledger_entries` (Wave 9 double-entry):
 * Revenue accounts (4xxx) credited for MRR, COGS accounts (5xxx) debited for
 * variable costs. We don't *post* into the ledger here — the existing
 * recognition / Stripe webhook paths already do that — but the rollup uses
 * the same booking-date semantics so a reconciliation pass can compare them.
 */

import { sql, eq, gte, lt, and, desc, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  organizations,
  financialLedger,
  customerUnitEconomics,
  systemAlerts,
  FIXED_COST_INPUTS_USD_MONTHLY,
  UNPROFITABLE_ALERT_DAYS,
  type InsertCustomerUnitEconomics,
  type CustomerUnitEconomicsRow,
  type InsertSystemAlert,
  type Organization,
} from "@shared/schema";
import {
  monthlyRevenueCentsFor,
  tierForSubscriptionTier,
} from "@shared/billing/tier-pricing";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { logger } from "../utils/logger";
import { storage } from "../storage";
import { clock } from "../utils/clock";

const DEFAULT_WINDOW_DAYS = 30;

/**
 * financial_ledger categories that constitute variable COGS, and which of
 * the six output columns each one feeds. 'stripe_fee' is absent (not a
 * per-feature COGS column, and not netted from revenue either — see header).
 */
const LEDGER_COST_CATEGORIES = [
  "ai_tokens",
  "voice",
  "mail",
  "sms",
  "email",
  "skip_trace",
] as const;

export interface UnitEconomicsResult {
  organizationId: number;
  organizationName: string;
  subscriptionTier: string;
  windowDays: number;
  mrrUsd: number;
  aiCostUsd: number;
  directMailCostUsd: number;
  smsCostUsd: number;
  emailCostUsd: number;
  skipTraceCostUsd: number;
  fixedCostShareUsd: number;
  totalCogsUsd: number;
  profitMarginUsd: number;
  profitMarginPct: number;
  aiCallCount: number;
  smsCount: number;
  emailCount: number;
  directMailPieces: number;
  skipTraceCount: number;
  consecutiveUnprofitableDays: number;
  breakdown: {
    aiByFeature?: Record<string, { usd: number; calls: number }>;
    notes?: string[];
    /** Cost to serve vs plan price — see costToServeOf(). */
    costToServe?: CostToServe;
    fixedCostInputs?: {
      flyMonthlyUsd: number;
      postgresMonthlyUsd: number;
      clerkMonthlyUsd: number;
      sentryMonthlyUsd: number;
      activeCustomers: number;
    };
  };
}

// ─── Cost to serve vs plan price (2026-10 cost efficiency) ──────────────────
//
// "What does this customer cost the PLATFORM to serve, against what their plan
// pays?" — the per-org number the founder needs before scale makes it
// expensive to find out. Monthly (trailing-window) platform cost =
//
//   AI actually billed      ai_tokens + voice ledger rows (what the gateway
//                           and Pax post — real provider cents, BYOK = $0)
// + pool-funded provider    opex_spent rows the plan's INCLUDED credit pool
//   cost                    paid (sms / email / postcard / skip trace / paid
//                           data lookups), in pool credits (1 credit ≈ $0.01
//                           of provider cost, at p90 weights). Rows funded by
//                           PURCHASED credits are excluded (the customer paid),
//                           and the pool's own ai_tokens estimate is excluded
//                           (the actual AI rows above already count it).
//
// It deliberately excludes the fixed-cost share (that is overhead, not this
// customer's usage) and direct-mail ledger cost the customer funds per piece.
//
// ALERT (read-only): when cost to serve exceeds COST_TO_SERVE_ALERT_SHARE of
// the plan price, a `customer_cost_to_serve_high` system alert is filed for
// the founder. Nothing is throttled, re-priced or changed — the alert is a
// prompt to look, and pricing stays a founder decision.
const COST_TO_SERVE_ALERT_SHARE = 0.5;

export interface CostToServe {
  /** Platform cost to serve this org over the window, USD. */
  usd: number;
  aiUsd: number;
  poolProviderUsd: number;
  /** usd / plan price; null when the org pays nothing (no price to compare). */
  shareOfPrice: number | null;
  /** shareOfPrice > COST_TO_SERVE_ALERT_SHARE. */
  overAlertShare: boolean;
  alertShare: number;
}

/** THE cost-to-serve rule — the compute path and the read API both use it. */
export function costToServeOf(input: { mrrUsd: number; aiUsd: number; poolProviderUsd: number }): CostToServe {
  const usd = round6(Math.max(0, input.aiUsd) + Math.max(0, input.poolProviderUsd));
  const shareOfPrice = input.mrrUsd > 0 ? Math.round((usd / input.mrrUsd) * 10000) / 10000 : null;
  return {
    usd,
    aiUsd: round6(Math.max(0, input.aiUsd)),
    poolProviderUsd: round6(Math.max(0, input.poolProviderUsd)),
    shareOfPrice,
    overAlertShare: shareOfPrice !== null && shareOfPrice > COST_TO_SERVE_ALERT_SHARE,
    alertShare: COST_TO_SERVE_ALERT_SHARE,
  };
}

/**
 * Pool-funded provider cost for one org over the window, USD: opex_spent
 * rows the credit pool paid, excluding the purchased-credit overflow lane and
 * the pool's estimated ai_tokens draw. One grouped scan.
 */
export async function poolProviderCostFor(orgId: number, since: Date): Promise<{ usd: number; byFeature: Record<string, number> }> {
  const rows = await db
    .select({
      category: financialLedger.category,
      feature: financialLedger.feature,
      postedBy: financialLedger.postedBy,
      totalCents: sql<number>`COALESCE(SUM(${financialLedger.amountCents}), 0)::bigint`,
    })
    .from(financialLedger)
    .where(
      and(eq(financialLedger.book, "platform"), 
        eq(financialLedger.organizationId, orgId),
        eq(financialLedger.category, "opex_spent"),
        gte(financialLedger.postedAt, since),
      ),
    )
    .groupBy(financialLedger.category, financialLedger.feature, financialLedger.postedBy);
  const byFeature: Record<string, number> = {};
  let cents = 0;
  for (const r of rows) {
    // Re-check in code: a grouped row from any other category is not pool cost.
    if (r.category !== "opex_spent") continue;
    if (r.feature === "ai_tokens") continue;
    if (typeof r.postedBy === "string" && r.postedBy.includes("purchased-overflow")) continue;
    if (typeof r.postedBy === "string" && r.postedBy.includes(":refund")) {
      cents -= Math.abs(toNumber(r.totalCents));
      continue;
    }
    const c = Math.abs(toNumber(r.totalCents));
    cents += c;
    const key = r.feature ?? "unknown";
    byFeature[key] = round6((byFeature[key] ?? 0) + c / 100);
  }
  return { usd: round6(Math.max(0, cents) / 100), byFeature };
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function toNumber(value: string | number | null | undefined): number {
  if (value == null) return 0;
  if (typeof value === "number") return value;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function totalFixedMonthlyUsd(): number {
  return (
    FIXED_COST_INPUTS_USD_MONTHLY.fly +
    FIXED_COST_INPUTS_USD_MONTHLY.postgres +
    FIXED_COST_INPUTS_USD_MONTHLY.clerk +
    FIXED_COST_INPUTS_USD_MONTHLY.sentry
  );
}

/**
 * Count of orgs over which fixed costs should be amortised. We split across
 * paying customers (any non-free tier with an active subscription) so the
 * free tier doesn't dilute the per-customer load. If there are zero paying
 * customers we fall back to 1 to avoid a divide-by-zero — the math is
 * meaningless on a zero-customer cluster anyway, but the table renders
 * cleanly.
 */
async function countPayingActiveOrgs(): Promise<number> {
  const all = await db.select({ tier: organizations.subscriptionTier, status: organizations.subscriptionStatus }).from(organizations);
  const paying = all.filter((o) => o.status === "active" && tierForSubscriptionTier(o.tier) !== null);
  return Math.max(1, paying.length);
}

// ─── Per-org cost query (Tier 2B — financial_ledger is the ONE source) ──────

export interface LedgerCostRollup {
  aiCostUsd: number;
  directMailCostUsd: number;
  smsCostUsd: number;
  emailCostUsd: number;
  skipTraceCostUsd: number;
  aiCallCount: number;
  smsCount: number;
  emailCount: number;
  directMailPieces: number;
  skipTraceCount: number;
  aiByFeature: Record<string, { usd: number; calls: number }>;
}

/**
 * One grouped scan of financial_ledger per org. opex rows are stored as
 * NEGATIVE signed cents (postOpexSpent negates), so costs are `-sum`.
 * Grouped by (category, feature) so the AI per-feature breakdown comes from
 * the same query. Exported for the unit-economics-from-ledger tests.
 */
export async function ledgerCostsFor(orgId: number, since: Date): Promise<LedgerCostRollup> {
  const rows = await db
    .select({
      category: financialLedger.category,
      feature: financialLedger.feature,
      totalCents: sql<number>`COALESCE(SUM(${financialLedger.amountCents}), 0)::bigint`,
      rowCount: sql<number>`COUNT(*)::int`,
    })
    .from(financialLedger)
    .where(
      and(eq(financialLedger.book, "platform"), 
        eq(financialLedger.organizationId, orgId),
        inArray(financialLedger.category, [...LEDGER_COST_CATEGORIES]),
        gte(financialLedger.postedAt, since),
      ),
    )
    .groupBy(financialLedger.category, financialLedger.feature);

  const rollup: LedgerCostRollup = {
    aiCostUsd: 0,
    directMailCostUsd: 0,
    smsCostUsd: 0,
    emailCostUsd: 0,
    skipTraceCostUsd: 0,
    aiCallCount: 0,
    smsCount: 0,
    emailCount: 0,
    directMailPieces: 0,
    skipTraceCount: 0,
    aiByFeature: {},
  };

  for (const r of rows) {
    // Signed cents: opex rows are negative; abs-guard so a stray positive
    // correction row can't flip a cost negative.
    const usd = Math.abs(toNumber(r.totalCents)) / 100;
    const count = r.rowCount ?? 0;
    switch (r.category) {
      case "ai_tokens":
      case "voice": {
        rollup.aiCostUsd += usd;
        rollup.aiCallCount += count;
        const featureKey = r.feature ?? (r.category === "voice" ? "voice" : "unknown");
        const existing = rollup.aiByFeature[featureKey] ?? { usd: 0, calls: 0 };
        existing.usd = round6(existing.usd + usd);
        existing.calls += count;
        rollup.aiByFeature[featureKey] = existing;
        break;
      }
      case "mail":
        rollup.directMailCostUsd += usd;
        rollup.directMailPieces += count;
        break;
      case "sms":
        rollup.smsCostUsd += usd;
        rollup.smsCount += count;
        break;
      case "email":
        rollup.emailCostUsd += usd;
        rollup.emailCount += count;
        break;
      case "skip_trace":
        rollup.skipTraceCostUsd += usd;
        rollup.skipTraceCount += count;
        break;
    }
  }

  rollup.aiCostUsd = round6(rollup.aiCostUsd);
  rollup.directMailCostUsd = round6(rollup.directMailCostUsd);
  rollup.smsCostUsd = round6(rollup.smsCostUsd);
  rollup.emailCostUsd = round6(rollup.emailCostUsd);
  rollup.skipTraceCostUsd = round6(rollup.skipTraceCostUsd);
  return rollup;
}

// ─── Last snapshot lookup (for consecutive-unprofitable streak) ─────────────

// The streak is DAYS. Snapshots upsert on (org, computedDate), so the day
// before today is the only row that can extend it: reading the latest row by
// computedAt counted today's own earlier run, so every recompute added a
// "day" (DEFECT-0133). A gap in the days restarts the count at 1.
async function previousDaySnapshot(orgId: number, today: string): Promise<CustomerUnitEconomicsRow | null> {
  const rows = await db
    .select()
    .from(customerUnitEconomics)
    .where(and(eq(customerUnitEconomics.organizationId, orgId), lt(customerUnitEconomics.computedDate, today)))
    .orderBy(desc(customerUnitEconomics.computedDate))
    .limit(1);
  return rows[0] ?? null;
}

function unprofitableStreak(
  marginUsd: number,
  prev: Pick<CustomerUnitEconomicsRow, "computedDate" | "consecutiveUnprofitableDays"> | null,
  today: string,
): number {
  if (marginUsd >= 0) return 0;
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const prevDate = prev ? String(prev.computedDate).slice(0, 10) : null;
  return prevDate === yesterday ? (prev!.consecutiveUnprofitableDays ?? 0) + 1 : 1;
}

// ─── Public API ─────────────────────────────────────────────────────────────

export async function computeUnitEconomicsForOrg(
  orgId: number,
  opts: { windowDays?: number; activeCustomerCount?: number } = {},
): Promise<UnitEconomicsResult> {
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;

  const orgRows = await db.select().from(organizations).where(eq(organizations.id, orgId)).limit(1);
  const org = orgRows[0];
  if (!org) {
    throw new Error(`Organization ${orgId} not found`);
  }

  const since = new Date(clock.nowMs() - windowDays * 86_400_000);

  // Tier 2B — all variable costs from the ONE money spine (financial_ledger).
  const costs = await ledgerCostsFor(orgId, since);

  // Fixed-cost share — only paid active customers shoulder this.
  const activeCustomers = opts.activeCustomerCount ?? (await countPayingActiveOrgs());
  const tier = tierForSubscriptionTier(org.subscriptionTier);
  const isPaying = tier !== null && org.subscriptionStatus === "active";
  const fixedCostShareUsd = isPaying ? round6(totalFixedMonthlyUsd() / activeCustomers) : 0;

  // MRR (normalised to monthly USD). Only a paying org has any: a trialing,
  // past-due or cancelled org on a paid tier brings in nothing this month,
  // and its list price was being counted as revenue (DEFECT-0133).
  const billingInterval = (org.billingInterval === "yearly" ? "yearly" : "monthly") as "monthly" | "yearly";
  const mrrUsd = isPaying ? round6(monthlyRevenueCentsFor(org.subscriptionTier, billingInterval) / 100) : 0;

  const totalCogsUsd = round6(
    costs.aiCostUsd +
      costs.directMailCostUsd +
      costs.smsCostUsd +
      costs.emailCostUsd +
      costs.skipTraceCostUsd +
      fixedCostShareUsd,
  );
  const profitMarginUsd = round6(mrrUsd - totalCogsUsd);
  const profitMarginPct = mrrUsd > 0 ? Math.round((profitMarginUsd / mrrUsd) * 10000) / 100 : 0;

  // Cost to serve vs plan price. A pool read failure must not sink the whole
  // snapshot — the cost-to-serve figure is then reported as unknown (absent),
  // never as a fabricated $0.
  let costToServe: CostToServe | undefined;
  try {
    const pool = await poolProviderCostFor(orgId, since);
    costToServe = costToServeOf({ mrrUsd, aiUsd: costs.aiCostUsd, poolProviderUsd: pool.usd });
  } catch (err) {
    logger.warn("[unitEconomics] pool cost read failed — cost to serve unknown for this snapshot", {
      metadata: { orgId, error: (err as Error).message },
    });
  }

  const today = clock.now().toISOString().slice(0, 10);
  const prev = await previousDaySnapshot(orgId, today);
  const consecutiveUnprofitableDays = unprofitableStreak(profitMarginUsd, prev, today);

  return {
    organizationId: orgId,
    organizationName: org.name,
    subscriptionTier: org.subscriptionTier,
    windowDays,
    mrrUsd,
    aiCostUsd: costs.aiCostUsd,
    directMailCostUsd: costs.directMailCostUsd,
    smsCostUsd: costs.smsCostUsd,
    emailCostUsd: costs.emailCostUsd,
    skipTraceCostUsd: costs.skipTraceCostUsd,
    fixedCostShareUsd,
    totalCogsUsd,
    profitMarginUsd,
    profitMarginPct,
    aiCallCount: costs.aiCallCount,
    smsCount: costs.smsCount,
    emailCount: costs.emailCount,
    directMailPieces: costs.directMailPieces,
    skipTraceCount: costs.skipTraceCount,
    consecutiveUnprofitableDays,
    breakdown: {
      aiByFeature: costs.aiByFeature,
      ...(costToServe ? { costToServe } : {}),
      notes: [
        "costs sourced from financial_ledger (Tier 2B one money spine); BYOK spend is not ours and is excluded",
        "revenue is list-price MRR, GROSS of Stripe processing fees; stripe_fee is not deducted anywhere in this margin, so the margin is overstated by the fee",
      ],
      fixedCostInputs: {
        flyMonthlyUsd: FIXED_COST_INPUTS_USD_MONTHLY.fly,
        postgresMonthlyUsd: FIXED_COST_INPUTS_USD_MONTHLY.postgres,
        clerkMonthlyUsd: FIXED_COST_INPUTS_USD_MONTHLY.clerk,
        sentryMonthlyUsd: FIXED_COST_INPUTS_USD_MONTHLY.sentry,
        activeCustomers,
      },
    },
  };
}

/**
 * Persist a snapshot. Upserts on (organizationId, computedDate) so re-runs
 * within the same UTC day overwrite in place.
 */
export async function persistSnapshot(result: UnitEconomicsResult): Promise<void> {
  const today = clock.now().toISOString().slice(0, 10);
  const insert: InsertCustomerUnitEconomics = {
    organizationId: result.organizationId,
    computedDate: today,
    windowDays: result.windowDays,
    mrrUsd: result.mrrUsd.toFixed(6),
    aiCostUsd: result.aiCostUsd.toFixed(6),
    directMailCostUsd: result.directMailCostUsd.toFixed(6),
    smsCostUsd: result.smsCostUsd.toFixed(6),
    emailCostUsd: result.emailCostUsd.toFixed(6),
    skipTraceCostUsd: result.skipTraceCostUsd.toFixed(6),
    fixedCostShareUsd: result.fixedCostShareUsd.toFixed(6),
    totalCogsUsd: result.totalCogsUsd.toFixed(6),
    profitMarginUsd: result.profitMarginUsd.toFixed(6),
    profitMarginPct: result.profitMarginPct.toFixed(2),
    aiCallCount: result.aiCallCount,
    smsCount: result.smsCount,
    emailCount: result.emailCount,
    directMailPieces: result.directMailPieces,
    skipTraceCount: result.skipTraceCount,
    consecutiveUnprofitableDays: result.consecutiveUnprofitableDays,
    breakdown: result.breakdown,
  };

  await db
    .insert(customerUnitEconomics)
    .values(insert)
    .onConflictDoUpdate({
      target: [customerUnitEconomics.organizationId, customerUnitEconomics.computedDate],
      set: {
        computedAt: clock.now(),
        windowDays: insert.windowDays,
        mrrUsd: insert.mrrUsd,
        aiCostUsd: insert.aiCostUsd,
        directMailCostUsd: insert.directMailCostUsd,
        smsCostUsd: insert.smsCostUsd,
        emailCostUsd: insert.emailCostUsd,
        skipTraceCostUsd: insert.skipTraceCostUsd,
        fixedCostShareUsd: insert.fixedCostShareUsd,
        totalCogsUsd: insert.totalCogsUsd,
        profitMarginUsd: insert.profitMarginUsd,
        profitMarginPct: insert.profitMarginPct,
        aiCallCount: insert.aiCallCount,
        smsCount: insert.smsCount,
        emailCount: insert.emailCount,
        directMailPieces: insert.directMailPieces,
        skipTraceCount: insert.skipTraceCount,
        consecutiveUnprofitableDays: insert.consecutiveUnprofitableDays,
        breakdown: insert.breakdown,
      },
    });
}

/**
 * If the org has been unprofitable for >= UNPROFITABLE_ALERT_DAYS days
 * and we haven't already filed an alert, file one. We dedupe by
 * (alertType, organizationId, status='new'|'acknowledged') so the founder
 * doesn't get spammed every night.
 */
export async function maybeEmitUnprofitableAlert(result: UnitEconomicsResult): Promise<boolean> {
  if (result.consecutiveUnprofitableDays < UNPROFITABLE_ALERT_DAYS) return false;
  // Only a paying customer can be an unprofitable CUSTOMER. A trialing or
  // lapsed org has no MRR by definition (DEFECT-0133), so any cost reads as a
  // loss; "review pricing" for someone who pays nothing is noise.
  if (!(result.mrrUsd > 0)) return false;

  // Dedupe — skip if an open alert already exists for this org.
  const existing = await db
    .select({ id: systemAlerts.id })
    .from(systemAlerts)
    .where(
      and(
        eq(systemAlerts.alertType, "customer_unprofitable"),
        eq(systemAlerts.organizationId, result.organizationId),
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
      ),
    )
    .limit(1);
  if (existing.length > 0) return false;

  const alert: InsertSystemAlert = {
    type: "customer_unprofitable",
    alertType: "customer_unprofitable",
    severity: "warning",
    title: `${result.organizationName} unprofitable for ${result.consecutiveUnprofitableDays}d`,
    message:
      `Customer ${result.organizationName} (tier=${result.subscriptionTier}) has had a ` +
      `negative profit margin for ${result.consecutiveUnprofitableDays} consecutive days — ` +
      `MRR $${result.mrrUsd.toFixed(2)} vs COGS $${result.totalCogsUsd.toFixed(2)} ` +
      `(margin -$${Math.abs(result.profitMarginUsd).toFixed(2)}). Review pricing or usage.`,
    organizationId: result.organizationId,
    relatedEntityType: "organization",
    relatedEntityId: result.organizationId,
    status: "new",
    autoResolvable: false,
    metadata: {
      mrrUsd: result.mrrUsd,
      totalCogsUsd: result.totalCogsUsd,
      profitMarginUsd: result.profitMarginUsd,
      profitMarginPct: result.profitMarginPct,
      consecutiveUnprofitableDays: result.consecutiveUnprofitableDays,
      breakdown: {
        ai: result.aiCostUsd,
        directMail: result.directMailCostUsd,
        sms: result.smsCostUsd,
        email: result.emailCostUsd,
        skipTrace: result.skipTraceCostUsd,
        fixedShare: result.fixedCostShareUsd,
      },
    },
  };

  try {
    await storage.createSystemAlert(alert);
    return true;
  } catch (err) {
    logger.warn("[unitEconomics] failed to file unprofitable alert", {
      metadata: { orgId: result.organizationId, error: (err as Error).message },
    });
    return false;
  }
}

/**
 * Read-only founder alert: an org whose platform cost to serve exceeds
 * COST_TO_SERVE_ALERT_SHARE of its plan price. Deduped on an open alert, like
 * the unprofitable alert. Files an alert and does nothing else.
 */
export async function maybeEmitCostToServeAlert(result: UnitEconomicsResult): Promise<boolean> {
  const cts = result.breakdown.costToServe;
  if (!cts || !cts.overAlertShare || cts.shareOfPrice === null) return false;
  const existing = await db
    .select({ id: systemAlerts.id })
    .from(systemAlerts)
    .where(
      and(
        eq(systemAlerts.alertType, "customer_cost_to_serve_high"),
        eq(systemAlerts.organizationId, result.organizationId),
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
      ),
    )
    .limit(1);
  if (existing.length > 0) return false;
  const pct = Math.round(cts.shareOfPrice * 100);
  const alert: InsertSystemAlert = {
    type: "customer_cost_to_serve_high",
    alertType: "customer_cost_to_serve_high",
    severity: "warning",
    title: `${result.organizationName} costs ${pct}% of its plan price to serve`,
    message:
      `Customer ${result.organizationName} (tier=${result.subscriptionTier}) cost $${cts.usd.toFixed(2)} ` +
      `to serve over the last ${result.windowDays} days (AI $${cts.aiUsd.toFixed(2)}, pool-funded provider ` +
      `cost $${cts.poolProviderUsd.toFixed(2)}) against a $${result.mrrUsd.toFixed(2)}/mo plan — ` +
      `${pct}%, above the ${Math.round(cts.alertShare * 100)}% alert line. Read-only: nothing was throttled ` +
      `or changed.`,
    organizationId: result.organizationId,
    relatedEntityType: "organization",
    relatedEntityId: result.organizationId,
    status: "new",
    autoResolvable: false,
    metadata: { costToServe: cts, mrrUsd: result.mrrUsd, windowDays: result.windowDays },
  };
  try {
    await storage.createSystemAlert(alert);
    return true;
  } catch (err) {
    logger.warn("[unitEconomics] failed to file cost-to-serve alert", {
      metadata: { orgId: result.organizationId, error: (err as Error).message },
    });
    return false;
  }
}

/**
 * Nightly job entry point — recomputes and persists every org's snapshot
 * and emits unprofitable alerts. Returns the number of orgs processed.
 */
export async function computeAllOrgs(): Promise<number> {
  const allOrgs: Pick<Organization, "id" | "name" | "subscriptionStatus" | "subscriptionTier">[] =
    await db
      .select({
        id: organizations.id,
        name: organizations.name,
        subscriptionStatus: organizations.subscriptionStatus,
        subscriptionTier: organizations.subscriptionTier,
      })
      .from(organizations)
      .limit(50000);

  // Pre-compute the active-customer divisor once so every org sees the same
  // denominator within a run. Without this, computing fixed-share inside the
  // loop would re-query the orgs table N times.
  const activeCustomerCount = Math.max(
    1,
    allOrgs.filter(
      (o) => o.subscriptionStatus === "active" && tierForSubscriptionTier(o.subscriptionTier) !== null,
    ).length,
  );

  let processed = 0;
  let alertsFired = 0;

  for (const org of allOrgs) {
    try {
      const result = await computeUnitEconomicsForOrg(org.id, { activeCustomerCount });
      await persistSnapshot(result);
      const fired = await maybeEmitUnprofitableAlert(result);
      if (fired) alertsFired += 1;
      if (await maybeEmitCostToServeAlert(result)) alertsFired += 1;
      processed += 1;
    } catch (err) {
      logger.warn("[unitEconomics] per-org compute failed", {
        metadata: { orgId: org.id, error: (err as Error).message },
      });
    }
  }

  logger.info("[unitEconomics] nightly run complete", {
    metadata: { processed, totalOrgs: allOrgs.length, alertsFired, activeCustomerCount },
  });

  return processed;
}

/**
 * Read API helper used by GET /api/founder/unit-economics. Returns the
 * latest snapshot per org plus a 90-day daily aggregate for the trend chart.
 */
export interface UnitEconomicsApiResponse {
  totals: {
    customerCount: number;
    payingCustomerCount: number;
    totalMrrUsd: number;
    totalCogsUsd: number;
    grossMarginUsd: number;
    grossMarginPct: number;
  };
  rows: Array<{
    organizationId: number;
    organizationName: string;
    subscriptionTier: string;
    subscriptionStatus: string | null;
    mrrUsd: number;
    aiCostUsd: number;
    directMailCostUsd: number;
    smsCostUsd: number;
    emailCostUsd: number;
    skipTraceCostUsd: number;
    fixedCostShareUsd: number;
    totalCogsUsd: number;
    profitMarginUsd: number;
    profitMarginPct: number;
    consecutiveUnprofitableDays: number;
    /** Platform cost to serve vs plan price; null when the snapshot predates it. */
    costToServe: CostToServe | null;
    computedAt: string;
  }>;
  trend: Array<{
    date: string;
    totalMrrUsd: number;
    totalCogsUsd: number;
    grossMarginUsd: number;
  }>;
}

export async function readUnitEconomicsRollup(): Promise<UnitEconomicsApiResponse> {
  // Latest snapshot per org via DISTINCT ON.
  const latestRows = await db.execute(sql`
    SELECT DISTINCT ON (cue.organization_id)
      cue.organization_id,
      cue.computed_at,
      cue.mrr_usd,
      cue.ai_cost_usd,
      cue.direct_mail_cost_usd,
      cue.sms_cost_usd,
      cue.email_cost_usd,
      cue.skip_trace_cost_usd,
      cue.fixed_cost_share_usd,
      cue.total_cogs_usd,
      cue.profit_margin_usd,
      cue.profit_margin_pct,
      cue.consecutive_unprofitable_days,
      cue.breakdown,
      o.name AS organization_name,
      o.subscription_tier,
      o.subscription_status
    FROM customer_unit_economics cue
    JOIN organizations o ON o.id = cue.organization_id
    ORDER BY cue.organization_id, cue.computed_at DESC
  `);

  const rows = (latestRows.rows ?? []).map((r: any) => ({
    organizationId: r.organization_id as number,
    organizationName: (r.organization_name ?? "Unknown") as string,
    subscriptionTier: (r.subscription_tier ?? "free") as string,
    subscriptionStatus: (r.subscription_status ?? null) as string | null,
    mrrUsd: toNumber(r.mrr_usd),
    aiCostUsd: toNumber(r.ai_cost_usd),
    directMailCostUsd: toNumber(r.direct_mail_cost_usd),
    smsCostUsd: toNumber(r.sms_cost_usd),
    emailCostUsd: toNumber(r.email_cost_usd),
    skipTraceCostUsd: toNumber(r.skip_trace_cost_usd),
    fixedCostShareUsd: toNumber(r.fixed_cost_share_usd),
    totalCogsUsd: toNumber(r.total_cogs_usd),
    profitMarginUsd: toNumber(r.profit_margin_usd),
    profitMarginPct: toNumber(r.profit_margin_pct),
    consecutiveUnprofitableDays: r.consecutive_unprofitable_days as number,
    // Re-projected through the canonical rule from the snapshot's persisted
    // components, so the read API and the alert can never disagree.
    costToServe: (() => {
      const c = (r.breakdown as { costToServe?: CostToServe } | null)?.costToServe;
      return c ? costToServeOf({ mrrUsd: toNumber(r.mrr_usd), aiUsd: c.aiUsd, poolProviderUsd: c.poolProviderUsd }) : null;
    })(),
    computedAt: new Date(r.computed_at).toISOString(),
  }));

  // Sort by margin ASC so red customers are at the top of the list when the
  // founder dashboard reads the array; the page splits into top-10
  // profitable / top-10 unprofitable.
  rows.sort((a, b) => a.profitMarginUsd - b.profitMarginUsd);

  const totalMrrUsd = round6(rows.reduce((sum, r) => sum + r.mrrUsd, 0));
  const totalCogsUsd = round6(rows.reduce((sum, r) => sum + r.totalCogsUsd, 0));
  const grossMarginUsd = round6(totalMrrUsd - totalCogsUsd);
  const grossMarginPct =
    totalMrrUsd > 0 ? Math.round((grossMarginUsd / totalMrrUsd) * 10000) / 100 : 0;
  // Paying = a priced tier AND an active subscription — the same rule the
  // per-org MRR uses (DEFECT-0133).
  const payingCustomerCount = rows.filter(
    (r) => tierForSubscriptionTier(r.subscriptionTier) !== null && r.subscriptionStatus === "active",
  ).length;

  // 90-day trend — sum across orgs per computed_date.
  const ninetyDaysAgo = new Date(clock.nowMs() - 90 * 86_400_000).toISOString().slice(0, 10);
  const trendRows = await db.execute(sql`
    SELECT
      computed_date AS date,
      SUM(mrr_usd) AS total_mrr_usd,
      SUM(total_cogs_usd) AS total_cogs_usd,
      SUM(profit_margin_usd) AS gross_margin_usd
    FROM customer_unit_economics
    WHERE computed_date >= ${ninetyDaysAgo}
    GROUP BY computed_date
    ORDER BY computed_date ASC
  `);

  const trend = (trendRows.rows ?? []).map((r: any) => ({
    date: typeof r.date === "string" ? r.date : new Date(r.date).toISOString().slice(0, 10),
    totalMrrUsd: toNumber(r.total_mrr_usd),
    totalCogsUsd: toNumber(r.total_cogs_usd),
    grossMarginUsd: toNumber(r.gross_margin_usd),
  }));

  return {
    totals: {
      customerCount: rows.length,
      payingCustomerCount,
      totalMrrUsd,
      totalCogsUsd,
      grossMarginUsd,
      grossMarginPct,
    },
    rows,
    trend,
  };
}
