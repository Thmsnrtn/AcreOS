/**
 * Decisions with defaults — server half (self-operation, 2026-12-18).
 *
 * The founder can set any ELIGIBLE decision class to "apply the recommendation
 * automatically after N days if I haven't acted". Default OFF for every class.
 * The pure eligibility rules live in shared/decisions/defaultApply.ts; this
 * module adds the server-only hard-stop lanes, owns the per-class policies
 * (one object in the platform_settings registry), and runs the
 * decision_default_apply job.
 *
 * ELIGIBILITY = structural verdict (shared) AND every server lane agrees:
 *   - checkHardGuardrails (autonomousDecisionExecutor.ts — the executor lane's
 *     token-intent classifier) does not block the class + its recommendation;
 *   - isNeverPromote (agentAuthorityGate.ts — the agent-authority lane) does
 *     not list the recommendation or its executor action;
 *   - matchHardStopHand (autopilot/hardStops.ts — the hands lane) does not
 *     classify the executor as a hard-stop actuator;
 *   - hasExecutor (agentActionExecutors.ts) finds the executor registered —
 *     the approve path executes nothing without one.
 * The job re-derives this on EVERY pass and ignores a row's `enabled` for an
 * ineligible class, so editing the stored policy can never make a hard stop apply.
 *
 * EXECUTION reuses decisionsInboxService.approve — the founder's own approve
 * path, the same executor dispatch, the confidence cascade and every gate
 * inside executeAction. Nothing here executes an action directly.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { decisionsInboxItems } from "@shared/schema";
import {
  CLASS_RECOMMENDED_ACTION,
  DECISION_DEFAULT_POLICIES_KEY,
  DEFAULT_APPLY_BUNDLE_KEY,
  DEFAULT_APPLY_DEFAULT_DAYS,
  FOUNDER_TAP_ONLY_CLASSES,
  clampAfterDays,
  deriveDefaultApplyVerdict,
  planDefaultApply,
  structuralDefaultApplyVerdict,
  type DefaultApplyPolicy,
  type DefaultApplyProvenance,
  type PendingCard,
  type ServerGates,
  type StructuralVerdict,
} from "@shared/decisions/defaultApply";
import { DO_NOTHING_CONTRACTS } from "@shared/decisions/doNothing";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { getSetting, getSettingRow, setSetting } from "./settings";
import { awayStatus, markHeldForFounder, sameInboxCardOrganization } from "./founderAway";
import { decisionsInboxService } from "./decisionsInbox";
import { checkHardGuardrails } from "./autonomousDecisionExecutor";
import { isNeverPromote } from "./agentAuthorityGate";
import { matchHardStopHand } from "./autopilot/hardStops";
import { hasExecutor } from "./agentActionExecutors";

// ── eligibility ─────────────────────────────────────────────────────────────

/** The real lanes — the same functions the executor, authority gate and hands lane run. */
function loadServerGates(): ServerGates {
  return { checkHardGuardrails, isNeverPromote, matchHardStopHand, hasExecutor };
}

/** The full verdict: the structural rules, then every server lane. */
function verdictFor(itemType: string, gates: ServerGates): StructuralVerdict {
  return deriveDefaultApplyVerdict(itemType, gates, structuralDefaultApplyVerdict(itemType));
}

/**
 * Every decision class the system knows, derived from real sources: the
 * per-class sentences, the recommendation map, the founder-tap-only list, any
 * policy the founder wrote, and every class with a pending card.
 */
async function knownDecisionClasses(): Promise<string[]> {
  const set = new Set<string>([
    ...Object.keys(DO_NOTHING_CONTRACTS),
    ...Object.keys(CLASS_RECOMMENDED_ACTION),
    ...FOUNDER_TAP_ONLY_CLASSES,
  ]);
  // witnessed_send / founder_ask are other queues on the Decisions door, not
  // decisions-inbox classes; they are never defaultable and never listed.
  set.delete("witnessed_send");
  set.delete("founder_ask");
  try {
    for (const t of (await readPolicies()).keys()) set.add(t);
  } catch (err) {
    logger.warn("[decisionDefaults] policies unreadable while listing classes", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  try {
    const pending = await unscopedForPlatformOps(
      "decision defaults: distinct pending decision classes across the founder's platform-wide inbox",
    )
      .selectDistinct({ t: decisionsInboxItems.itemType })
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.status, "pending"));
    for (const r of pending) set.add(r.t);
  } catch (err) {
    logger.warn("[decisionDefaults] pending classes unreadable while listing classes", {
      metadata: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  return [...set].sort();
}

// ── policies (platform_settings) ────────────────────────────────────────────

/**
 * Policies live in the existing founder settings registry (platform_settings,
 * key DECISION_DEFAULT_POLICIES_KEY, seeded OFF-for-everything in
 * settingsSeeder.ts) — one object, class → policy. Anything malformed reads
 * as OFF: only a literal `true` switches a class on.
 */
function parsePolicies(raw: unknown): Map<string, DefaultApplyPolicy> {
  const out = new Map<string, DefaultApplyPolicy>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [itemType, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    out.set(itemType, {
      enabled: r.enabled === true,
      afterDays: clampAfterDays(typeof r.afterDays === "number" ? r.afterDays : DEFAULT_APPLY_DEFAULT_DAYS),
      okWhileAway: r.okWhileAway === true,
    });
  }
  return out;
}

async function readPolicies(): Promise<Map<string, DefaultApplyPolicy>> {
  return parsePolicies(await getSetting<unknown>(DECISION_DEFAULT_POLICIES_KEY, {}));
}

export class DefaultApplyIneligibleError extends Error {
  constructor(public readonly itemType: string, public readonly explanation: string) {
    super(`"${itemType}" cannot be applied by default: ${explanation}`);
    this.name = "DefaultApplyIneligibleError";
  }
}

export interface DecisionClassDefaultView {
  itemType: string;
  eligible: boolean;
  reason: StructuralVerdict["reason"];
  explanation: string;
  recommendedAction: string | null;
  policy: DefaultApplyPolicy;
}

/** The Decisions-door view: every known class, its verdict and its policy. */
export async function listDecisionDefaults(): Promise<DecisionClassDefaultView[]> {
  const gates = loadServerGates();
  const [classes, policies] = await Promise.all([knownDecisionClasses(), readPolicies()]);
  return classes.map((itemType) => {
    const v = verdictFor(itemType, gates);
    const p = policies.get(itemType);
    return {
      itemType,
      eligible: v.eligible,
      reason: v.reason,
      explanation: v.explanation,
      recommendedAction: v.recommendedAction,
      // An ineligible class always reads as OFF, whatever the stored policy says.
      policy: {
        enabled: v.eligible && p?.enabled === true,
        afterDays: p?.afterDays ?? DEFAULT_APPLY_DEFAULT_DAYS,
        okWhileAway: v.eligible && p?.okWhileAway === true,
      },
    };
  });
}

/**
 * Write a class's policy. Refuses to switch ON (or mark OK-while-away) any
 * class that is not eligible; switching OFF is always allowed.
 */
export async function setDecisionDefault(
  itemType: string,
  patch: Partial<DefaultApplyPolicy>,
  by: string,
): Promise<DefaultApplyPolicy> {
  const v = verdictFor(itemType, loadServerGates());
  if (!v.eligible && (patch.enabled === true || patch.okWhileAway === true)) {
    throw new DefaultApplyIneligibleError(itemType, v.explanation);
  }
  // Read the row itself, not the 30s read cache, so two quick toggles merge.
  const row = await getSettingRow(DECISION_DEFAULT_POLICIES_KEY);
  const all = parsePolicies(row?.value ?? {});
  const current = all.get(itemType);
  const next: DefaultApplyPolicy = {
    enabled: patch.enabled ?? current?.enabled ?? false,
    afterDays: clampAfterDays(patch.afterDays ?? current?.afterDays ?? DEFAULT_APPLY_DEFAULT_DAYS),
    okWhileAway: patch.okWhileAway ?? current?.okWhileAway ?? false,
  };
  all.set(itemType, next);
  // setSetting writes the founder_audit before/after row itself.
  await setSetting({
    key: DECISION_DEFAULT_POLICIES_KEY,
    value: Object.fromEntries(all),
    founderId: by,
    note: `decision default for ${itemType}: ${next.enabled ? `on, after ${next.afterDays}d` : "off"}${next.okWhileAway ? ", OK while away" : ""}`,
  });
  return next;
}

/** "Enable for all eligible classes" — never touches an ineligible class. */
export async function enableAllEligibleDefaults(by: string, afterDays?: number): Promise<string[]> {
  const gates = loadServerGates();
  const enabled: string[] = [];
  for (const itemType of await knownDecisionClasses()) {
    if (!verdictFor(itemType, gates).eligible) continue;
    await setDecisionDefault(itemType, { enabled: true, ...(afterDays != null ? { afterDays } : {}) }, by);
    enabled.push(itemType);
  }
  return enabled;
}

// ── the job ─────────────────────────────────────────────────────────────────

export interface DefaultApplyRunResult {
  considered: number;
  applied: number;
  notExecuted: number;
  held: number;
  skipped: number;
  away: boolean;
}

/** The decision_default_apply job body. */
export async function runDecisionDefaultApply(): Promise<DefaultApplyRunResult> {
  const result: DefaultApplyRunResult = { considered: 0, applied: 0, notExecuted: 0, held: 0, skipped: 0, away: false };
  const policies = await readPolicies();
  const enabledTypes = [...policies.entries()].filter(([, p]) => p.enabled).map(([t]) => t);
  if (enabledTypes.length === 0) return result;

  const cards = (await unscopedForPlatformOps(
    "decision defaults: pending cards of the founder-enabled classes in the founder's platform-wide inbox",
  )
    .select({
      id: decisionsInboxItems.id,
      organizationId: decisionsInboxItems.organizationId,
      itemType: decisionsInboxItems.itemType,
      actionPayload: decisionsInboxItems.actionPayload,
      createdAt: decisionsInboxItems.createdAt,
      estimatedImpactCents: decisionsInboxItems.estimatedImpactCents,
      recommendedActionLabel: decisionsInboxItems.recommendedActionLabel,
      contextBundle: decisionsInboxItems.contextBundle,
    })
    .from(decisionsInboxItems)
    .where(and(
      eq(decisionsInboxItems.status, "pending"),
      inArray(decisionsInboxItems.itemType, enabledTypes),
      isNotNull(decisionsInboxItems.actionPayload),
      // A card whose earlier default attempt did not run waits for the
      // founder; keeping it out of the read stops it starving the batch.
      sql`coalesce(${decisionsInboxItems.contextBundle} -> ${DEFAULT_APPLY_BUNDLE_KEY}::text ->> 'outcome', '') <> 'not_executed'`,
    ))
    .orderBy(sql`${decisionsInboxItems.createdAt} asc`)
    .limit(50)) as Array<PendingCard & { organizationId: number | null }>;
  result.considered = cards.length;
  if (cards.length === 0) return result;

  const gates = loadServerGates();
  const away = await awayStatus();
  result.away = away.away;
  const verdicts = new Map<string, StructuralVerdict>();
  const plan = planDefaultApply({
    cards,
    policies,
    verdict: (t) => {
      if (!verdicts.has(t)) verdicts.set(t, verdictFor(t, gates));
      return verdicts.get(t)!;
    },
    checkCard: (c) => gates.checkHardGuardrails({ itemType: c.itemType, actionPayload: c.actionPayload ?? undefined }),
    away,
    nowMs: clock.nowMs(),
  });

  const byId = new Map(cards.map((c) => [c.id, c]));
  for (const step of plan) {
    const card = byId.get(step.itemId)!;
    if (step.kind === "skip") {
      result.skipped++;
      continue;
    }
    if (step.kind === "hold_away") {
      await markHeldForFounder(card, "decision_default_apply", step.reason).catch((err) =>
        logger.warn("[decisionDefaults] hold stamp failed", { metadata: { itemId: card.id, error: String(err) } }),
      );
      result.held++;
      continue;
    }
    // apply — through the founder's own approve path.
    let outcome: { executed: boolean; detail?: string; succeeded?: boolean; noLongerPending?: boolean };
    try {
      outcome = await decisionsInboxService.approve(card.id, undefined, { afterDays: step.afterDays });
    } catch (err) {
      outcome = { executed: false, detail: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.noLongerPending) {
      result.skipped++;
      continue;
    }
    const ran = outcome.executed && outcome.succeeded === true;
    const provenance: DefaultApplyProvenance = {
      outcome: ran ? "applied" : "not_executed",
      appliedAt: clock.now().toISOString(),
      afterDays: step.afterDays,
      recommendationLabel: card.recommendedActionLabel,
      recommendedAction: step.verdict.recommendedAction!,
      executor: step.verdict.executor!,
      detail: (outcome.detail ?? "").slice(0, 1000),
      whileAway: step.whileAway,
    };
    const bundlePatch = sql`coalesce(${decisionsInboxItems.contextBundle}, '{}'::jsonb) || jsonb_build_object(${DEFAULT_APPLY_BUNDLE_KEY}::text, ${JSON.stringify(provenance)}::jsonb)`;
    if (ran) {
      // Founder inbox = platform-level queue; platform op by design.
      await unscopedForPlatformOps("decision default apply: stamping provenance on a founder decision-inbox card by its id")
        .update(decisionsInboxItems)
        .set({ contextBundle: bundlePatch })
        .where(and(eq(decisionsInboxItems.id, card.id), sameInboxCardOrganization(card.organizationId)));
      result.applied++;
    } else {
      // Nothing ran: the card goes back to the founder, honestly marked, and
      // is never retried by default (the planner skips not_executed).
      // Founder inbox = platform-level queue; platform op by design.
      await unscopedForPlatformOps("decision default apply: stamping provenance on a founder decision-inbox card by its id")
        .update(decisionsInboxItems)
        .set({
          status: "pending",
          resolvedAt: null,
          resolvedBy: null,
          founderOverrideAction: null,
          contextBundle: bundlePatch,
          updatedAt: clock.now(),
        })
        .where(and(eq(decisionsInboxItems.id, card.id), sameInboxCardOrganization(card.organizationId)));
      result.notExecuted++;
    }
  }
  if (result.applied + result.notExecuted + result.held > 0) {
    logger.info("[decisionDefaults] default-apply pass", { metadata: { ...result } });
  }
  return result;
}
