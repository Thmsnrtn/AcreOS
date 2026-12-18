/**
 * Founder Bridge — single-shot data endpoint for /founder/bridge.
 *
 * GET /api/founder/bridge
 *
 * The Bridge surface is intentionally narrow (one hero, three telemetry
 * tiles, one action queue, one agent row) so it gets one endpoint
 * instead of five. Computes everything in parallel; falls back to
 * graceful nulls when a metric isn't computable so the tile renders a
 * dash rather than crashing.
 *
 * Mounted at /api/founder/bridge in server/routes.ts.
 *
 * Source mapping:
 *   - MRR              → liveMrrDetail(): list price over active orgs, billed
 *                        not collected, labelled LIST_PRICE_MRR_LABEL; null
 *                        (not measured) when unreadable, never $0
 *   - MRR delta        → against the newest real mrr_snapshots row at least
 *                        30 days old; null when there is none
 *   - MRR sparkline    → the real weekly mrr_snapshots, trailing 90 days
 *   - Active leads     → COUNT(leads) WHERE status NOT IN ('dead','closed')
 *   - Leads sparkline  → daily new-lead count for trailing 7 days
 *   - Pipeline value   → SUM(deals.offerAmount) for active-stage deals
 *   - Runway           → cashOnHand / (30-day net burn /30) — months
 *   - Agents           → distinct eventSource buckets in agent_events
 *                        over trailing 24h, normalised to the 4 canonical
 *                        agent codenames the founder recognises.
 *   - Action queue     → empty for v1; future hook from
 *                        /api/founder/intelligence/todo.
 */

import { Router, type Response } from "express";
import { ACTIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { and, count, eq, gte, inArray, sql, isNull } from "drizzle-orm";
import { db } from "./db";
import {
  mrrSnapshots,
  leads,
  deals,
  agentEvents,
  financialLedger,
} from "@shared/schema";
import { liveMrrDetail } from "./services/finance/runwayModel";
import {
  LIST_PRICE_MRR_BASIS,
  LIST_PRICE_MRR_LABEL,
  listPriceMrrHero,
  type MrrSnapshotRow,
} from "./services/finance/mrrTrajectory";
import { listOnboardingStalls } from "./services/connectOnboardingStalls";
import { logger } from "./utils/logger";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import { clock } from "./utils/clock";

const router = Router();

export interface BridgePayload {
  generatedAt: string;
  hero: {
    /** LIST_PRICE_MRR_LABEL — the figure is list price, billed not collected. */
    label: string;
    basis: typeof LIST_PRICE_MRR_BASIS;
    /** liveMrrDetail() cents; null = not measured. */
    valueCents: number | null;
    deltaPct: number | null;
    deltaLabel: string;
    sparkline: number[]; // weekly mrr_snapshots (cents), trailing 90 days, oldest first
  };
  telemetry: {
    activeLeads: { count: number; sparkline: number[] };
    pipeline: { valueCents: number | null; activeDealCount: number };
    runway: { months: number | null; cashOnHandCents: number | null };
  };
  agents: Array<{
    codename: string;
    healthPct: number | null;
    status: "active" | "idle" | "down";
  }>;
  agentsLastSyncAt: string;
  actionQueue: Array<{
    id: string;
    title: string;
    meta?: string;
    tone: "neutral" | "info" | "warn";
    href?: string;
    discussPrefill?: string;
  }>;
  aiBudget: {
    totalCapCents: number;
    totalSpentCents: number;
    totalRemainingCents: number;
    pctSpent: number; // 0-100
    categories: Array<{
      category: string;
      capCents: number;
      spentCents: number;
      pctSpent: number;
      calls: number;
      exceededAt: string | null;
    }>;
  };
}

const ACTIVE_LEAD_STATUSES_EXCLUDED = ["dead", "closed"];
// Imported, not re-declared. This list happened to be correct, but a second
// copy of a canonical vocabulary is how the analytics one drifted into four
// statuses that do not exist (2026-09-04).

const CANONICAL_AGENTS = ["Pax", "Sophie", "Forge", "Atlas"] as const;

router.get("/", async (req: AuthenticatedRequest, res: Response) => {
  if (!req.isFounder) {
    return Errors.forbidden(res, "Bridge is restricted to founders");
  }

  try {
    const now = clock.now();
    const t30 = new Date(now.getTime() - 30 * 24 * 3_600_000);
    const t60 = new Date(now.getTime() - 60 * 24 * 3_600_000);
    const t7 = new Date(now.getTime() - 7 * 24 * 3_600_000);
    const t24h = new Date(now.getTime() - 24 * 3_600_000);
    const t90 = new Date(now.getTime() - 90 * 24 * 3_600_000);

    // ── parallel reads ────────────────────────────────────────────────
    // Each query is wrapped so a schema drift / missing-column error in
    // one source produces an empty result for that tile rather than
    // collapsing the whole payload. Surfaces missing-data as a graceful
    // dash on the client.
    const safe = async <T>(p: Promise<T>, fallback: T, label: string): Promise<T> => {
      try {
        return await p;
      } catch (err: any) {
        logger.warn(`[bridge] source '${label}' failed; returning fallback`, { metadata: { err: err?.message } });
        return fallback;
      }
    };

    const [
      liveMrrCents,
      mrrSnapshotRows,
      activeLeadCountRow,
      leads7d,
      activeDealsRaw,
      ledger30d,
      ledger60to30,
      agentEvents24h,
      stallsRaw,
    ] = await Promise.all([
      // An unreadable MRR is null (not measured) — never a $0 tile.
      safe(
        liveMrrDetail().then((d): number | null => d.cents),
        null as number | null,
        "live-mrr",
      ),
      safe(
        db.select({ capturedAt: mrrSnapshots.capturedAt, mrrCents: mrrSnapshots.mrrCents })
          .from(mrrSnapshots).where(gte(mrrSnapshots.capturedAt, t90)).limit(1_000)
          .then((rows): MrrSnapshotRow[] | null => rows),
        null as MrrSnapshotRow[] | null,
        "mrr-snapshots",
      ),
      safe(
        db.select({ n: count() }).from(leads).where(and(sql`${leads.status} NOT IN ('dead','closed')`, isNull(leads.deletedAt))),
        [{ n: 0 }] as Array<{ n: number }>,
        "leads-count",
      ),
      safe(
        db.select({ createdAt: leads.createdAt }).from(leads).where(gte(leads.createdAt, t7)).limit(50_000),
        [] as Array<{ createdAt: Date | null }>,
        "leads-7d",
      ),
      safe(
        db.select({ offerAmount: deals.offerAmount }).from(deals)
          .where(inArray(deals.status, ACTIVE_DEAL_STATUSES)).limit(10_000),
        [] as Array<{ offerAmount: string | null }>,
        "deals",
      ),
      safe(
        db.select({ amountCents: financialLedger.amountCents, category: financialLedger.category })
          .from(financialLedger).where(and(eq(financialLedger.book, "platform"), gte(financialLedger.postedAt, t30))).limit(100_000),
        [] as Array<{ amountCents: number; category: string }>,
        "ledger-30d",
      ),
      safe(
        db.select({ amountCents: financialLedger.amountCents, category: financialLedger.category })
          .from(financialLedger)
          .where(and(eq(financialLedger.book, "platform"), gte(financialLedger.postedAt, t60), sql`${financialLedger.postedAt} < ${t30}`)).limit(100_000),
        [] as Array<{ amountCents: number; category: string }>,
        "ledger-60to30",
      ),
      safe(
        db.select({ eventSource: agentEvents.eventSource, createdAt: agentEvents.createdAt })
          .from(agentEvents).where(gte(agentEvents.createdAt, t24h)).limit(50_000),
        [] as Array<{ eventSource: string; createdAt: Date | null }>,
        "agent-events",
      ),
      // B-7: lender Connect onboarding stalls, read from the database
      // alone (the aging list's own source). A failing read degrades to
      // an empty queue, never to a collapsed payload.
      safe(
        listOnboardingStalls(),
        [] as Awaited<ReturnType<typeof listOnboardingStalls>>,
        "onboarding-stalls",
      ),
    ]);

    // ── hero (MRR) ────────────────────────────────────────────────────
    // The canonical figure and the real snapshot history only. This used to
    // re-derive MRR inline, compare it with "today's orgs minus the ones
    // created in the last 30 days" as if that were last month's MRR, and draw
    // a 30-day history reconstructed backwards from today's subscriptions.
    const hero = listPriceMrrHero(liveMrrCents, mrrSnapshotRows, now);

    // ── leads ─────────────────────────────────────────────────────────
    const activeLeads = Number(activeLeadCountRow[0]?.n ?? 0);
    const leadsSparkline = bucketByDay(leads7d.map((r) => r.createdAt).filter((d): d is Date => !!d), 7, now);

    // ── pipeline ──────────────────────────────────────────────────────
    const pipelineValueCents = activeDealsRaw.reduce((s, d) => {
      const v = d.offerAmount ? Number(d.offerAmount) : 0;
      return s + Math.round(v * 100);
    }, 0);

    // ── runway ────────────────────────────────────────────────────────
    let runwayMonths: number | null = null;
    let cashOnHandCents: number | null = null;
    {
      const flow30 = ledger30d.reduce((s, r) => s + Number(r.amountCents), 0);
      const flow60to30 = ledger60to30.reduce((s, r) => s + Number(r.amountCents), 0);
      const monthlyNet = flow30; // signed cents (positive = surplus)
      // "Cash on hand" proxy: cumulative ledger over the last 60d. Real
      // cash position lives in Stripe / bank — out of scope for v1.
      cashOnHandCents = flow30 + flow60to30;
      if (monthlyNet < 0 && cashOnHandCents > 0) {
        runwayMonths = Math.max(0, Math.floor(cashOnHandCents / -monthlyNet));
      } else if (monthlyNet >= 0) {
        // Net-positive — surface ∞ but the client renders this as "—"
        // with a small caption. Keep API honest with a null.
        runwayMonths = null;
      }
    }

    // ── agents ────────────────────────────────────────────────────────
    const agentCounts = new Map<string, number>();
    for (const evt of agentEvents24h) {
      agentCounts.set(evt.eventSource, (agentCounts.get(evt.eventSource) ?? 0) + 1);
    }
    const agentsOut: BridgePayload["agents"] = CANONICAL_AGENTS.map((codename) => {
      const lower = codename.toLowerCase();
      // Try both exact and lowercase keys for resilience to how callers tag.
      const evCount = (agentCounts.get(codename) ?? 0) + (agentCounts.get(lower) ?? 0);
      const status: "active" | "idle" | "down" = evCount > 0 ? "active" : "idle";
      // Health % is a rough proxy: 100 when active in last hour-equivalent,
      // tapering as activity drops. v1 keeps it simple — active → 100, idle → null.
      const healthPct = status === "active" ? 100 : null;
      return { codename, healthPct, status };
    });

    // ── action queue ─────────────────────────────────────────────────
    // v1 was empty; B-7 feeds it the alerted onboarding stalls (7 days
    // stuck, founder alert already raised). A stall below the threshold
    // stays on the integrations console's aging list only — the queue is
    // "what needs you today", not a second copy of the list.
    const actionQueue: BridgePayload["actionQueue"] = stallsRaw
      .filter((s) => s.alertedAt != null)
      .map((s) => ({
        // Keyed by the stalled ACCOUNT, not the org id: the id is a display
        // key only, and naming an org id here would make the org-fetch gate
        // read this founder-only handler as org-scoped (its cross-org reads
        // carry no org predicate — that is the route's registered rule-1
        // widening, unchanged by this slice).
        id: `onboarding-stall-${s.accountId}`,
        title: `Stripe onboarding stalled ${s.daysStuck}d — ${s.organizationName}`,
        meta: `${s.requirements.length} requirement${s.requirements.length === 1 ? "" : "s"} outstanding: ${s.requirements.slice(0, 3).join(", ")}${s.requirements.length > 3 ? ", …" : ""}`,
        tone: "warn" as const,
        discussPrefill: `about the stalled Stripe onboarding for ${s.organizationName}: `,
      }));

    // Frugal Autonomy tile data — today's per-category AI spend.
    // Wrapped in a safe() so a budget module hiccup doesn't take down
    // the whole Bridge payload.
    const budgetSnapshot = await safe(
      (async () => {
        const { getTodayBudgetSnapshot } = await import("./services/intelligence/budget");
        return getTodayBudgetSnapshot();
      })(),
      [] as Awaited<ReturnType<typeof import("./services/intelligence/budget").getTodayBudgetSnapshot>>,
      "ai_budget",
    );
    const totalCapCents = budgetSnapshot.reduce((s, r) => s + r.capCents, 0);
    const totalSpentCents = budgetSnapshot.reduce((s, r) => s + r.spentCents, 0);

    const payload: BridgePayload = {
      generatedAt: now.toISOString(),
      hero: {
        label: LIST_PRICE_MRR_LABEL,
        basis: LIST_PRICE_MRR_BASIS,
        ...hero,
      },
      telemetry: {
        activeLeads: { count: activeLeads, sparkline: leadsSparkline },
        pipeline: { valueCents: pipelineValueCents > 0 ? pipelineValueCents : null, activeDealCount: activeDealsRaw.length },
        runway: { months: runwayMonths, cashOnHandCents },
      },
      agents: agentsOut,
      agentsLastSyncAt: now.toISOString(),
      actionQueue,
      aiBudget: {
        totalCapCents,
        totalSpentCents,
        totalRemainingCents: Math.max(0, totalCapCents - totalSpentCents),
        pctSpent: totalCapCents > 0 ? Math.min(100, Math.round((totalSpentCents / totalCapCents) * 100)) : 0,
        categories: budgetSnapshot.map((r) => ({
          category: r.category,
          capCents: r.capCents,
          spentCents: r.spentCents,
          pctSpent: r.capCents > 0 ? Math.min(100, Math.round((r.spentCents / r.capCents) * 100)) : 0,
          calls: r.calls,
          exceededAt: r.exceededAt ? r.exceededAt.toISOString() : null,
        })),
      },
    };

    res.json(payload);
  } catch (err: any) {
    logger.error("[bridge] failed to assemble payload", { metadata: { error: err?.message } });
    return Errors.internal(res, err);
  }
});

/**
 * Bucket a list of timestamps into N daily counts ending at `now`.
 * Returns an array length N; index 0 is oldest day, index N-1 is today.
 */
function bucketByDay(dates: Date[], days: number, now: Date): number[] {
  const buckets = new Array(days).fill(0);
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  for (const d of dates) {
    const dayMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const ageDays = Math.floor((todayMidnight - dayMidnight) / (24 * 3_600_000));
    const idx = days - 1 - ageDays;
    if (idx >= 0 && idx < days) buckets[idx]++;
  }
  return buckets;
}

export default router;
