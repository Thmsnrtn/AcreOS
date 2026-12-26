/**
 * The AI a 14-day trial includes, and when a paid plan's included AI starts
 * counting (founder ruling 20, 2026-12-22).
 *
 *   - A trial includes $20 of AI for the WHOLE trial, measured in REAL AI cost:
 *     every ai_telemetry_events row of the org since the trial began, whatever
 *     triggered it (Pax, other AI features, background work). It is not the
 *     2-credit price of a Pax turn, and it is separate from the $5 of other
 *     usage a trial may consume (credits.trialAllowanceRemaining).
 *   - A paid plan's included AI is counted from the day the org bought, so what
 *     the trial used is never taken off it.
 *
 * WHERE THE CEILING HOLDS. usageLimits.checkAiTurnGate answers "how much of it
 * is left" for the routes and the copy; aiCostCeiling.assertWithinAiCostCeiling
 * asks trialAiLeft before every metered call, so background work, tools
 * and a caller that never saw the gate stop at the same number.
 *
 * CONCURRENCY. A call's cost is known only after it ran. So in the last dollar
 * per call already running, no further call starts: each running Pax turn or
 * gateway call reserves TRIAL_AI_HOLD_CENTS until its cost row is written. The
 * total can pass $20 only by what the last admitted call cost. The counters
 * are in memory, per web machine (the same limit as aiConcurrency.ts).
 */
import { and, desc, eq, gte, sql } from "drizzle-orm";
import { db } from "../db";
import { aiTelemetryEvents, organizations, subscriptionHistory } from "@shared/schema";
import { limitsTierFor } from "@shared/billing/tier-limits";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { isOnTrial } from "./effectiveTier";
import { aiConcurrencyInFlight } from "./aiConcurrency";

/** Founder ruling 20: up to $20 of AI per trial. */
export const TRIAL_AI_ALLOWANCE_CENTS = 2_000;
/** What one running Pax turn or AI call is assumed to cost until it is recorded. */
const TRIAL_AI_HOLD_CENTS = 100;

const TRIAL_LENGTH_MS = 14 * 24 * 60 * 60 * 1000;
/** A turn that never settled stops holding after this. */
const HOLD_TTL_MS = 10 * 60 * 1000;
/** The cost row is written just after a turn settles, not before. */
const HOLD_LINGER_MS = 2_000;

/** When the org's trial began; `trialEndsAt` less 14 days for a row without a start. */
export function trialStartOf(org: {
  trialStartedAt?: Date | string | null;
  trialEndsAt: Date | string | null | undefined;
}): Date | null {
  if (org.trialStartedAt) return new Date(org.trialStartedAt);
  return org.trialEndsAt ? new Date(new Date(org.trialEndsAt).getTime() - TRIAL_LENGTH_MS) : null;
}

/** Real AI cost recorded for the org since `since`, in cents: every origin. */
export async function aiSpentCentsSince(organizationId: number, since: Date): Promise<number> {
  const [row] = await db
    .select({ cents: sql<string>`COALESCE(SUM(${aiTelemetryEvents.estimatedCostCents}), 0)` })
    .from(aiTelemetryEvents)
    .where(and(eq(aiTelemetryEvents.organizationId, organizationId), gte(aiTelemetryEvents.createdAt, since)));
  const cents = Number(row?.cents ?? 0);
  return Number.isFinite(cents) && cents > 0 ? cents : 0;
}

/** The org's open trial and what it has spent, or null when it is not on one. */
async function openTrialSpend(organizationId: number): Promise<{ spentCents: number } | null> {
  const [org] = await db
    .select({
      subscriptionTier: organizations.subscriptionTier,
      trialStartedAt: organizations.trialStartedAt,
      trialEndsAt: organizations.trialEndsAt,
      isFounder: organizations.isFounder,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!org || org.isFounder || !isOnTrial(org)) return null;
  const start = trialStartOf(org);
  return start ? { spentCents: await aiSpentCentsSince(organizationId, start) } : null;
}

// ─── Running turns ─────────────────────────────────────────────────────────

const runningTurns = new Map<number, Set<{ at: number }>>();

function runningTurnCount(organizationId: number): number {
  const turns = runningTurns.get(organizationId);
  if (!turns) return 0;
  for (const t of turns) if (clock.nowMs() - t.at > HOLD_TTL_MS) turns.delete(t);
  if (turns.size === 0) runningTurns.delete(organizationId);
  return turns.size;
}

/** Whether another call may start, given what is recorded and what is running. */
function trialAiVerdict(spentCents: number, othersRunning: number): "ok" | "spent" | "busy" {
  if (spentCents >= TRIAL_AI_ALLOWANCE_CENTS) return "spent";
  return spentCents + othersRunning * TRIAL_AI_HOLD_CENTS >= TRIAL_AI_ALLOWANCE_CENTS ? "busy" : "ok";
}

/**
 * Start one included Pax turn. For an org on trial it holds its share of the
 * $20 until `release` runs; any other org holds nothing. "busy" means the turns
 * already running may use up what is left, so this one must wait for them.
 */
export async function startTrialTurn(organizationId: number): Promise<{ busy: boolean; release: () => void }> {
  // Taken before the read, in order, so two turns arriving together are
  // counted against each other and the first of them still runs.
  const ahead = runningTurnCount(organizationId) + aiConcurrencyInFlight(organizationId);
  const ticket = { at: clock.nowMs() };
  const turns = runningTurns.get(organizationId) ?? new Set<{ at: number }>();
  turns.add(ticket);
  runningTurns.set(organizationId, turns);
  const drop = () => {
    turns.delete(ticket);
    if (turns.size === 0 && runningTurns.get(organizationId) === turns) runningTurns.delete(organizationId);
  };
  try {
    const trial = await openTrialSpend(organizationId);
    if (!trial) {
      drop();
      return { busy: false, release: () => undefined };
    }
    if (trialAiVerdict(trial.spentCents, ahead) === "busy") {
      drop();
      return { busy: true, release: () => undefined };
    }
  } catch (err) {
    // Unreadable: the turn runs (a metering hiccup never stops a customer) and
    // keeps its hold; trialAiLeft asks again before the model call.
    logger.warn("[trial-ai] trial spend unreadable at turn start", {
      metadata: { organizationId, detail: err instanceof Error ? err.message : String(err) },
    });
  }
  return { busy: false, release: () => void setTimeout(drop, HOLD_LINGER_MS).unref?.() };
}

/**
 * The ceiling itself, asked before each metered call. `insideTurn`: the call
 * belongs to a Pax turn that already holds its share. `holdsSlot`: the caller
 * is itself one of the org's aiConcurrency slots.
 */
export async function trialAiLeft(
  organizationId: number,
  call: { insideTurn: boolean; holdsSlot: boolean },
): Promise<{ verdict: "ok" | "spent" | "busy"; spentCents: number; othersRunning: number } | null> {
  const othersRunning = call.insideTurn
    ? 0
    : runningTurnCount(organizationId) +
      Math.max(0, aiConcurrencyInFlight(organizationId) - (call.holdsSlot ? 1 : 0));
  const trial = await openTrialSpend(organizationId);
  if (!trial) return null;
  return { verdict: trialAiVerdict(trial.spentCents, othersRunning), spentCents: trial.spentCents, othersRunning };
}

/** For a Free org whose trial is over: the part of its AI cost since `since` that was the trial's. */
export async function endedTrialSpentCents(organizationId: number, since: Date): Promise<number> {
  const [org] = await db
    .select({
      subscriptionTier: organizations.subscriptionTier,
      trialStartedAt: organizations.trialStartedAt,
      trialEndsAt: organizations.trialEndsAt,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!org?.trialEndsAt || limitsTierFor(org.subscriptionTier) !== "free" || isOnTrial(org)) return 0;
  const start = trialStartOf(org);
  const from = start && start > since ? start : since;
  const all = await aiSpentCentsSince(organizationId, from);
  return Math.max(0, all - (await aiSpentCentsSince(organizationId, new Date(org.trialEndsAt))));
}

// ─── When a paid plan's included AI starts counting ────────────────────────

/**
 * The start of the window a plan's included AI is counted over: the calendar
 * period, or the day the org bought if that is later. The purchase is the
 * latest `subscribed` row of subscription_history, which only a completed
 * checkout writes; a change between paid plans writes `tier_changed`, so it
 * never restarts the count. An org with no such row (a plan set by the founder
 * or by support, or bought before that table) keeps the calendar period.
 *
 * `executor`: the caller's transaction, when it is in one. A count made while
 * holding a connection must not wait for a second one.
 */
export async function includedAiCountedFrom(
  organizationId: number,
  periodStart: Date,
  executor: Pick<typeof db, "select"> = db,
): Promise<Date> {
  try {
    const [bought] = await executor
      .select({ at: subscriptionHistory.eventAt })
      .from(subscriptionHistory)
      .where(
        and(
          eq(subscriptionHistory.organizationId, organizationId),
          eq(subscriptionHistory.eventType, "subscribed"),
          gte(subscriptionHistory.eventAt, periodStart),
        ),
      )
      .orderBy(desc(subscriptionHistory.eventAt))
      .limit(1);
    return bought?.at instanceof Date && bought.at > periodStart ? bought.at : periodStart;
  } catch (err) {
    logger.warn("[included-ai] purchase date unreadable — counting from the calendar period", {
      metadata: { organizationId, detail: err instanceof Error ? err.message : String(err) },
    });
    return periodStart;
  }
}
