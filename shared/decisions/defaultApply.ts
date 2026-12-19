/**
 * Decisions with defaults — "apply the recommendation automatically after N
 * days if I haven't acted" (self-operation program, 2026-12-18).
 *
 * The founder asked for decisions to be presented with a recommendation they can
 * let stand. This module is the PURE half of that: which decision classes may
 * ever be applied by default (structural eligibility), how a card's own
 * recommendation is recognised, and the state the "If you do nothing" sentence
 * renders from. It is imported by BOTH the server (the decision_default_apply
 * job, the decisions inbox, the founder routes) and the client (the Decisions
 * door), so the eligibility the founder sees is the eligibility the job uses.
 *
 * ELIGIBILITY IS STRUCTURAL, NOT A SETTING. A class is eligible only when:
 *   1. its card resolution has no founder-only semantics (FOUNDER_TAP_ONLY:
 *      promotions widen the machine's own authority, letter replies need a
 *      witnessed confirm, outcome check-ins ARE the founder's judgment, video
 *      bundles have their own review surface);
 *   2. it is not a hard-stop class — pricing, legal signing, spend over $500,
 *      customer-data deletion — by the SAME substring list the "If you do
 *      nothing" sentence and the executor's guardrail lists share
 *      (isHardStopItemType), applied to the class name, its recommended action
 *      and the executor that action runs; the server adds the executor's
 *      token-intent classifier, the never-promote list and the hands-lane
 *      patterns on top (server/services/decisionDefaults.ts);
 *   3. it has a CONCRETE recommendation the existing approve path executes:
 *      its creator writes `actionPayload.action` = CLASS_RECOMMENDED_ACTION,
 *      and that action maps (RECOMMENDATION_EXECUTORS — the very map
 *      decisionsInboxService.approve dispatches through) to a registered
 *      executor (the server checks registration with hasExecutor).
 *
 * A setting row can only ever switch an ELIGIBLE class on. The job re-derives
 * eligibility on every pass, so a hand-written `enabled = true` row for a
 * hard-stop class is refused at run time, not merely at the write route.
 *
 * Pure, dependency-free except for the sibling doNothing module.
 */
import { isHardStopItemType } from "./doNothing";

/** resolvedBy stamped on a card the default applied — the provenance key. */
export const DEFAULT_APPLY_RESOLVER = "default_after_days";

/** The founder-tunable wait, bounded. */
export const DEFAULT_APPLY_MIN_DAYS = 1;
export const DEFAULT_APPLY_MAX_DAYS = 90;
export const DEFAULT_APPLY_DEFAULT_DAYS = 7;

/**
 * The policies live in the existing founder settings registry
 * (platform_settings, seeded in server/services/settingsSeeder.ts) — no new
 * table. The policy object maps decision class → { enabled, afterDays,
 * okWhileAway }; its seeded default is {} = every class OFF.
 */
export const DECISION_DEFAULT_POLICIES_KEY = "decisions.default_apply_policies";

/**
 * payload.action → registered executor. The ONE dispatch map the generic
 * approve path uses (decisionsInboxService.approve imports it from here), so a
 * default-applied card runs exactly what the founder's approve tap would run.
 */
export const RECOMMENDATION_EXECUTORS: Readonly<Record<string, { agent: string; action: string }>> = {
  send_retention_email: { agent: "sophie_csm", action: "send_retention_email" },
  // A support card's approval posts the card's own drafted reply (never the
  // canned stale-ticket follow-up this used to map to).
  resolve: { agent: "sophie_csm", action: "post_drafted_reply" },
  acknowledge: { agent: "atlas_cto", action: "acknowledge_incident" },
  add_to_roadmap: { agent: "atlas_research", action: "store_learning" },
};

/**
 * The recommended action each class's creator writes into actionPayload.action
 * (server/services/decisionsInbox.ts: createFromEscalation, createFromAlert,
 * createFromChurnRisk, createFromFeatureRequest). A class absent here has no
 * concrete recommendation the system can execute, so it can never be applied
 * by default. The test pins each entry to its creator's literal.
 */
export const CLASS_RECOMMENDED_ACTION: Readonly<Record<string, string>> = {
  support_escalation: "resolve",
  critical_alert: "acknowledge",
  churn_risk_intervention: "send_retention_email",
  feature_request_flagged: "add_to_roadmap",
};

/**
 * Classes whose resolution is the founder's own act by construction — never
 * defaultable regardless of payload. These are exactly the classes the
 * approve route special-cases (routes-founder-intelligence.ts) plus the video
 * queue the generic approve refuses.
 */
export const FOUNDER_TAP_ONLY_CLASSES: readonly string[] = [
  "shadow_promotion_request",
  "letter_reply_confirm",
  "outcome_check_in",
  "cmo_ad_review",
];

export type DefaultApplyIneligibleReason =
  | "founder_tap_only"
  | "hard_stop"
  | "no_executable_recommendation";

export interface StructuralVerdict {
  itemType: string;
  eligible: boolean;
  reason: DefaultApplyIneligibleReason | "eligible";
  /** Plain-language reason for the founder. */
  explanation: string;
  recommendedAction: string | null;
  executor: { agent: string; action: string } | null;
}

/**
 * The tables the derivation reads. Production always uses the module's own;
 * the parameter exists so a test can hand it a table in which someone has
 * mapped a hard-stop class to an executable action and prove the hard-stop
 * rule — not the absence of a mapping — is what refuses it.
 */
export interface DefaultApplyTables {
  recommended: Readonly<Record<string, string>>;
  executors: Readonly<Record<string, { agent: string; action: string }>>;
  tapOnly: readonly string[];
}

const PRODUCTION_TABLES: DefaultApplyTables = {
  recommended: CLASS_RECOMMENDED_ACTION,
  executors: RECOMMENDATION_EXECUTORS,
  tapOnly: FOUNDER_TAP_ONLY_CLASSES,
};

/**
 * The pure eligibility derivation. Every ineligible reason is final; the
 * hard-stop test runs on the class name BEFORE any mapping is consulted, and
 * again on the mapped action and executor.
 */
export function structuralDefaultApplyVerdict(
  itemType: string,
  tables: DefaultApplyTables = PRODUCTION_TABLES,
): StructuralVerdict {
  const base = { itemType, recommendedAction: null, executor: null };
  if (tables.tapOnly.includes(itemType)) {
    return {
      ...base,
      eligible: false,
      reason: "founder_tap_only",
      explanation: "Only your own answer can resolve this kind of card.",
    };
  }
  if (isHardStopItemType(itemType)) {
    return {
      ...base,
      eligible: false,
      reason: "hard_stop",
      explanation:
        "A hard stop — pricing, legal signing, spends over $500 and customer-data deletion are yours alone.",
    };
  }
  const recommendedAction = Object.prototype.hasOwnProperty.call(tables.recommended, itemType)
    ? tables.recommended[itemType]
    : null;
  const executor =
    recommendedAction && Object.prototype.hasOwnProperty.call(tables.executors, recommendedAction)
      ? tables.executors[recommendedAction]
      : null;
  if (!recommendedAction || !executor) {
    return {
      ...base,
      eligible: false,
      reason: "no_executable_recommendation",
      explanation: "This kind of card has no recommendation the system can carry out on its own.",
    };
  }
  if (
    isHardStopItemType(recommendedAction) ||
    isHardStopItemType(executor.action) ||
    isHardStopItemType(`${executor.agent}_${executor.action}`)
  ) {
    return {
      ...base,
      recommendedAction,
      executor,
      eligible: false,
      reason: "hard_stop",
      explanation:
        "Its recommended action is a hard stop — pricing, legal signing, spends over $500 and customer-data deletion are yours alone.",
    };
  }
  return {
    itemType,
    recommendedAction,
    executor,
    eligible: true,
    reason: "eligible",
    explanation: "Has a concrete recommendation the system can carry out through your approve path.",
  };
}

/**
 * Does THIS card carry its class's recommendation? A card of an eligible class
 * can still have no executable payload (founder product-decision cards are
 * created with actionPayload null) or a caller-supplied payload naming a
 * different action — neither is ever applied by default.
 */
function cardCarriesRecommendation(
  itemType: string,
  actionPayload: Record<string, unknown> | null | undefined,
): boolean {
  const verdict = structuralDefaultApplyVerdict(itemType);
  if (!verdict.eligible || !actionPayload || typeof actionPayload !== "object") return false;
  return actionPayload.action === verdict.recommendedAction;
}

export interface DefaultApplyPolicy {
  enabled: boolean;
  afterDays: number;
  okWhileAway: boolean;
}

/** Clamp a founder-entered day count into the allowed band. */
export function clampAfterDays(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return DEFAULT_APPLY_DEFAULT_DAYS;
  return Math.min(DEFAULT_APPLY_MAX_DAYS, Math.max(DEFAULT_APPLY_MIN_DAYS, Math.floor(v)));
}

/**
 * When the default comes due for a card: N days after it was raised, or after
 * the founder last deferred it (a deferral is the founder acting — the clock
 * restarts from it).
 */
function defaultApplyDueAtMs(
  createdAt: Date | string | null | undefined,
  founderDeferredAt: Date | string | null | undefined,
  afterDays: number,
): number | null {
  const created = createdAt ? new Date(createdAt).getTime() : NaN;
  if (!Number.isFinite(created)) return null;
  const deferred = founderDeferredAt ? new Date(founderDeferredAt).getTime() : NaN;
  const start = Number.isFinite(deferred) ? Math.max(created, deferred) : created;
  return start + clampAfterDays(afterDays) * 24 * 60 * 60 * 1000;
}

/** What the "If you do nothing" sentence needs to state the default truthfully. */
export interface DefaultApplyCardState {
  afterDays: number;
  okWhileAway: boolean;
}

/**
 * The card's default-apply state, or null when the default does not apply to
 * this card (class off, class ineligible, or the card lacks its class's
 * recommendation). The sentence renders from this — never from the bare
 * policy — so it can only promise what the job will actually do.
 */
export function defaultApplyStateForCard(
  itemType: string,
  actionPayload: Record<string, unknown> | null | undefined,
  policy: DefaultApplyPolicy | null | undefined,
): DefaultApplyCardState | null {
  if (!policy || !policy.enabled) return null;
  if (!cardCarriesRecommendation(itemType, actionPayload)) return null;
  return { afterDays: clampAfterDays(policy.afterDays), okWhileAway: policy.okWhileAway === true };
}

/**
 * contextBundle key a card's creator sets to keep THAT card out of default
 * apply while the founder's own tap still runs it — the value is the reason,
 * shown on the skip. Support cards on billing, legal or account-standing
 * tickets carry it (founder ruling 2026-12-19, recorded with the auto-send
 * confirmation: those classes stay excluded from auto-send).
 */
export const DEFAULT_APPLY_EXCLUDED_KEY = "defaultApplyExcluded";

/** contextBundle key carrying a default-apply attempt's provenance. */
export const DEFAULT_APPLY_BUNDLE_KEY = "defaultApply";
/** contextBundle key carrying an away-posture hold stamp. */
export const HELD_FOR_FOUNDER_BUNDLE_KEY = "heldForFounder";

export interface DefaultApplyProvenance {
  outcome: "applied" | "not_executed";
  appliedAt: string;
  afterDays: number;
  /** The recommendation that was applied — the card's own label + action. */
  recommendationLabel: string;
  recommendedAction: string;
  executor: { agent: string; action: string };
  /** What the executor reported. */
  detail: string;
  /** Applied while the founder was away (only for classes marked OK while away). */
  whileAway: boolean;
}

/** Read a card's default-apply provenance, defensively. */
export function readDefaultApplyProvenance(
  bundle: Record<string, unknown> | null | undefined,
): DefaultApplyProvenance | null {
  const raw = bundle?.[DEFAULT_APPLY_BUNDLE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Partial<DefaultApplyProvenance>;
  if (p.outcome !== "applied" && p.outcome !== "not_executed") return null;
  if (typeof p.appliedAt !== "string" || typeof p.afterDays !== "number") return null;
  return p as DefaultApplyProvenance;
}

// ── the full verdict and the job's plan (pure; lanes injected) ─────────────

/**
 * The server-only hard-stop lanes, injected so this module stays pure:
 * checkHardGuardrails (the executor lane), isNeverPromote (agent authority),
 * matchHardStopHand (the hands lane) and hasExecutor (the executor registry).
 */
export interface ServerGates {
  checkHardGuardrails: (a: { itemType?: string; actionPayload?: Record<string, any> }) => { blocked: boolean; reason: string };
  isNeverPromote: (action: string) => boolean;
  matchHardStopHand: (name: string, description: string) => string | null;
  hasExecutor: (agent: string, action: string) => boolean;
}

/** The full verdict: structural rules first, then every server lane. */
export function deriveDefaultApplyVerdict(
  itemType: string,
  gates: ServerGates,
  structural: StructuralVerdict,
): StructuralVerdict {
  const v = structural;
  if (!v.eligible || !v.recommendedAction || !v.executor) return v;
  const hardStop = (explanation: string): StructuralVerdict => ({
    ...v,
    eligible: false,
    reason: "hard_stop",
    explanation,
  });
  const guard = gates.checkHardGuardrails({
    itemType,
    actionPayload: { action: v.recommendedAction, actionType: v.executor.action },
  });
  if (guard.blocked) return hardStop(`A hard stop (${guard.reason}).`);
  if (gates.isNeverPromote(v.recommendedAction) || gates.isNeverPromote(v.executor.action)) {
    return hardStop("Its recommended action is on the never-promote list — it is yours alone.");
  }
  const hand = gates.matchHardStopHand(v.executor.action, `${itemType} ${v.recommendedAction}`);
  if (hand) return hardStop(`Its recommended action implements the "${hand}" hard stop — it is yours alone.`);
  if (!gates.hasExecutor(v.executor.agent, v.executor.action)) {
    return {
      ...v,
      eligible: false,
      reason: "no_executable_recommendation",
      explanation: "Approving this kind of card runs nothing yet — no executor is registered for its recommendation.",
    };
  }
  return v;
}

export interface PendingCard {
  id: number;
  itemType: string;
  actionPayload: Record<string, any> | null;
  createdAt: Date | null;
  estimatedImpactCents: number | null;
  recommendedActionLabel: string;
  contextBundle: Record<string, any> | null;
}

export type PlanStep =
  | { itemId: number; kind: "apply"; afterDays: number; whileAway: boolean; verdict: StructuralVerdict }
  | { itemId: number; kind: "hold_away"; reason: string }
  | { itemId: number; kind: "skip"; reason: string };

/**
 * Pure: what the decision_default_apply job (server/services/decisionDefaults.ts)
 * does with each pending card. The unit test drives it with the REAL verdict
 * and hand-written rows.
 */
export function planDefaultApply(args: {
  cards: PendingCard[];
  policies: Map<string, DefaultApplyPolicy>;
  verdict: (itemType: string) => StructuralVerdict;
  checkCard: (card: PendingCard) => { blocked: boolean; reason: string };
  away: { away: boolean };
  nowMs: number;
}): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const card of args.cards) {
    const policy = args.policies.get(card.itemType);
    if (!policy?.enabled) {
      steps.push({ itemId: card.id, kind: "skip", reason: "class default is off" });
      continue;
    }
    // Re-derived every pass: a stored policy can never make an ineligible class apply.
    const v = args.verdict(card.itemType);
    if (!v.eligible) {
      steps.push({ itemId: card.id, kind: "skip", reason: `class not eligible (${v.reason}): ${v.explanation}` });
      continue;
    }
    if (!cardCarriesRecommendation(card.itemType, card.actionPayload)) {
      steps.push({ itemId: card.id, kind: "skip", reason: "card carries no executable recommendation" });
      continue;
    }
    const excluded = card.contextBundle?.[DEFAULT_APPLY_EXCLUDED_KEY];
    if (typeof excluded === "string" && excluded.trim().length > 0) {
      steps.push({ itemId: card.id, kind: "skip", reason: `kept for the founder: ${excluded}` });
      continue;
    }
    const prior = card.contextBundle?.[DEFAULT_APPLY_BUNDLE_KEY] as { outcome?: string } | undefined;
    if (prior?.outcome === "not_executed") {
      steps.push({ itemId: card.id, kind: "skip", reason: "an earlier default attempt did not run — waits for the founder" });
      continue;
    }
    const impact = card.estimatedImpactCents ?? 0;
    const guard = args.checkCard(card);
    if (guard.blocked) {
      steps.push({ itemId: card.id, kind: "skip", reason: `hard guardrail: ${guard.reason}` });
      continue;
    }
    if (impact > 0) {
      // Any card that moves money stays the founder's: the >$500 hard stop
      // is checked by the guardrail above, and defaults never spend.
      steps.push({ itemId: card.id, kind: "skip", reason: "card carries a financial impact — defaults never spend" });
      continue;
    }
    const dueAt = defaultApplyDueAtMs(card.createdAt, card.contextBundle?.founderDeferredAt ?? null, policy.afterDays);
    if (dueAt == null || args.nowMs < dueAt) {
      steps.push({ itemId: card.id, kind: "skip", reason: "not yet due" });
      continue;
    }
    if (args.away.away && !policy.okWhileAway) {
      steps.push({ itemId: card.id, kind: "hold_away", reason: "founder away — held, not applied by default" });
      continue;
    }
    steps.push({ itemId: card.id, kind: "apply", afterDays: policy.afterDays, whileAway: args.away.away, verdict: v });
  }
  return steps;
}
