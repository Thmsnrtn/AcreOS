import { db } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import {
  decisionsInboxItems, supportTickets, systemAlerts, featureRequests,
  organizations,
} from "@shared/schema";
import { eq, and, desc, gte, isNull, or, lt, sql, ne } from "drizzle-orm";
import { executeAction, hasExecutor } from "./agentActionExecutors";
import { customerSupportAutoResolver } from "./customerSupportAutoResolver";
import { requireOpenAIClient } from "../utils/openaiClient";
import { arbitrateFounderInterrupt } from "./founderInterruptArbiter";
import {
  attachPrediction,
  OUTCOME_CHECK_IN_OPTIONS,
  type OutcomePrediction,
} from "./outcomeLedger";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
/**
 * The per-class "If you do nothing" sentence (founder-trust audit 2026-07-28).
 * Lives in shared/decisions/doNothing.ts — a pure, dependency-free module
 * imported by BOTH this service and founder-decisions.tsx, so the server's
 * truth and the rendered sentence can never drift. Every sentence states
 * verified current behavior only (see the shared module's provenance header);
 * changing behavior for a class means updating BOTH the code and its sentence.
 */
export { doNothingContract, DO_NOTHING_CONTRACTS } from "@shared/decisions/doNothing";
import { DEFAULT_APPLY_EXCLUDED_KEY, DEFAULT_APPLY_RESOLVER, RECOMMENDATION_EXECUTORS } from "@shared/decisions/defaultApply";
import { classifyLegalIntake } from "./supportLegalIntake";

/** What a support card shows when no reply was drafted — never sent anywhere. */
const SUPPORT_NO_DRAFT_PLACEHOLDER = "Review ticket and respond to customer.";

// A ticket about the standing of the account itself — closing, cancelling,
// suspending or reactivating it.
const ACCOUNT_STANDING_RE =
  /\b(?:cancel\w*|close|closing|terminat\w*|suspend\w*|deactivat\w*|reactivat\w*|reinstat\w*)\b[^.\n]{0,40}\b(?:account|subscription|membership)\b|\b(?:account|subscription|membership)\b[^.\n]{0,40}\b(?:cancel\w*|closed|terminated|suspended|deactivated|locked|banned)\b/i;

/**
 * Why a support card must never be applied by default, or null. Founder
 * ruling 2026-12-19 (recorded with the auto-send confirmation): support
 * auto-send excludes any class touching billing, legal, or account standing.
 * The founder's own tap still sends the reply; only the unattended default is
 * withheld. The autonomous decision executor applies the same rule to cards
 * created before the mark existed (`supportCardKeptForFounder`), so this is
 * the one definition both paths read.
 */
export function supportAutoSendExclusion(t: { isBilling: boolean; subject?: string | null; description?: string | null }): string | null {
  if (t.isBilling) return "a billing ticket";
  const text = `${t.subject ?? ""}\n${t.description ?? ""}`;
  const legal = classifyLegalIntake(text);
  if (legal) return `a legal or compliance ticket (${legal.label})`;
  if (ACCOUNT_STANDING_RE.test(text)) return "a ticket about the account's standing";
  return null;
}

/** A real drafted reply, or null: blank text and the placeholder are not drafts. */
function supportDraftReply(text: string | null | undefined): string | null {
  const t = typeof text === "string" ? text.trim() : "";
  if (!t || t === SUPPORT_NO_DRAFT_PLACEHOLDER) return null;
  return t;
}

/**
 * The generic queue's refusal of an item it cannot resolve (missing, or a CMO
 * video bundle that only /founder/cmo may decide). A class with ONE authored
 * message, so the routes answer it by type with that message, never with
 * whatever text a caught error carries. The `code` stays for every caller
 * that matched on it. (2026-12-21, census sendError raw-site slice.)
 */
export const CMO_REVIEW_REQUIRED_MESSAGE =
  "Decision unavailable or requires video review in /founder/cmo; this queue cannot resolve video bundles";

export class CmoReviewRequired extends Error {
  readonly code = "CMO_REVIEW_REQUIRED" as const;
  constructor() {
    super(CMO_REVIEW_REQUIRED_MESSAGE);
    this.name = "CmoReviewRequired";
  }
}

function genericResolutionUnavailable(): CmoReviewRequired {
  return new CmoReviewRequired();
}

/**
 * Jarvis 2.2 — route a would-be founder inbox item through the interrupt
 * arbiter BEFORE it lands in the founder's pending queue. The row is always
 * written (never dropped); the arbiter only decides which status it lands in:
 *
 *   deliver         → status "pending"    (today's behavior — surfaces now)
 *   defer_*         → status "deferred"   + deferredUntil (processDeferredItems
 *                     re-opens it; the Letter batches it)
 *   suppress (C)    → status "suppressed" (kept verbatim for the audit trail
 *                     and the 2.3 defect ledger; never surfaced as pending,
 *                     never re-opened — a Class-C arrival is a defect signal)
 *
 * Never throws: arbiter unavailability fails CLOSED-quiet per the binding
 * design — B defers, C suppresses.
 */
async function arbitrateInboxInsert(
  interruptClass: "B" | "C",
  subject: string,
  metadata: Record<string, unknown>,
): Promise<{ status: "pending" | "deferred" | "suppressed"; deferredUntil: Date | null }> {
  try {
    const decision = await arbitrateFounderInterrupt({
      source: "decisions_inbox",
      interruptClass,
      channel: "inbox_pending_item",
      subject,
      metadata,
    });
    if (decision.outcome === "deliver") return { status: "pending", deferredUntil: null };
    if (decision.outcome === "suppress") return { status: "suppressed", deferredUntil: null };
    return {
      status: "deferred",
      deferredUntil: decision.deferUntil ?? new Date(clock.nowMs() + 24 * 60 * 60 * 1000),
    };
  } catch (err) {
    logger.error(
      "[decisionsInbox] interrupt arbiter threw — failing CLOSED-quiet at the wrapper",
      err instanceof Error ? err : undefined,
    );
    return interruptClass === "B"
      ? { status: "deferred", deferredUntil: new Date(clock.nowMs() + 24 * 60 * 60 * 1000) }
      : { status: "suppressed", deferredUntil: null };
  }
}

/**
 * Jarvis 2.3 — phone-answerable cards. A creator may attach up to
 * DECISION_CARD_MAX_OPTIONS tap-sized options; the founder answers by
 * tapping one instead of typing. Stored inside contextBundle.options —
 * deliberately NOT a new column (no migration).
 */
export interface DecisionCardOption {
  key: string;
  label: string;
  action?: Record<string, any>;
}

export const DECISION_CARD_MAX_OPTIONS = 4;
export const DECISION_CARD_LABEL_MAX_CHARS = 60;

/**
 * Drop malformed entries, enforce the tap-sized constraints (≤ 4 options,
 * labels ≤ 60 chars). Returns undefined when nothing survives so callers
 * can spread-omit the key entirely.
 */
export function sanitizeDecisionOptions(
  options?: DecisionCardOption[],
): DecisionCardOption[] | undefined {
  if (!Array.isArray(options)) return undefined;
  const valid = options
    .filter(
      (o): o is DecisionCardOption =>
        !!o &&
        typeof o.key === "string" &&
        o.key.trim().length > 0 &&
        typeof o.label === "string" &&
        o.label.trim().length > 0 &&
        o.label.length <= DECISION_CARD_LABEL_MAX_CHARS,
    )
    .slice(0, DECISION_CARD_MAX_OPTIONS);
  return valid.length > 0 ? valid : undefined;
}

export const decisionsInboxService = {

  /**
   * Called by Sophie's escalate_to_human tool execution.
   *
   * First delegates to customerSupportAutoResolver for automated resolution.
   * Only creates a founder inbox item if auto-resolution fails.
   *
   * This keeps customer support automation cleanly separated from
   * the founder's decision queue.
   */
  async createFromEscalation(ticketId: number, opts?: {
    sophieAnalysis?: string;
    draftResponse?: string;
    confidenceScore?: number;
    category?: string;
    actionPayload?: Record<string, any>;
    options?: DecisionCardOption[];
    prediction?: OutcomePrediction;
  }): Promise<{ autoResolved: boolean; itemId?: number }> {
    // By primary key, and deliberately not org-scoped: this is the founder's
    // escalation path and the function is handed nothing but a ticket id. The
    // caller-side chokepoint in executeSupportTool refuses a ticketId outside
    // the caller's own org before any tool case runs (founders excepted), and
    // the card created below inherits the TICKET's lane rather than inventing
    // one — so the read never widens what the caller could already reach.
    const ticket = await unscopedForPlatformOps(
      "support ticket by primary key on the founder escalation path; caller-side ownership check lives in executeSupportTool and the resulting card inherits the ticket's organizationId",
    ).query.supportTickets.findFirst({
      where: eq(supportTickets.id, ticketId),
      with: { organization: true },
    });
    if (!ticket) return { autoResolved: false };

    // Delegate to the customer support auto-resolver first
    const resolution = await customerSupportAutoResolver.attemptResolution(ticketId, ticket.organizationId, {
      sophieAnalysis: opts?.sophieAnalysis,
      draftResponse: opts?.draftResponse,
      confidenceScore: opts?.confidenceScore,
      category: opts?.category,
    });

    if (resolution.autoResolved) {
      return { autoResolved: true };
    }
    // The ticket already carries a standing Pax answer, or another pass or a
    // person settled it, so the resolver wrote nothing. There is nothing for
    // the founder to decide, and a card here would ask them to answer a
    // ticket that is answered.
    if (resolution.settledElsewhere) {
      return { autoResolved: false };
    }

    // Auto-resolution failed — create a founder inbox item
    const confidence = opts?.confidenceScore ?? 0;
    const isBilling = (opts?.category ?? ticket.category ?? "") === "billing";

    // Deduplicate: check for existing pending item for this org+ticket
    if (ticket.organizationId) {
      const existing = await db.query.decisionsInboxItems.findFirst({
        where: and(
          eq(decisionsInboxItems.organizationId, ticket.organizationId),
          eq(decisionsInboxItems.status, "pending"),
          eq(decisionsInboxItems.itemType, "support_escalation"),
          eq(decisionsInboxItems.sourceTicketId, ticketId),
        ),
      });
      if (existing) return { autoResolved: false, itemId: existing.id };
    }

    // Jarvis 2.2 explicit class mapping for THIS call site: riskLevel high
    // (billing — the customer's money) → Class B; medium → Class C (an
    // unresolved medium-risk escalation should be answerable inside earned
    // autonomy — its arrival here is a logged defect signal, and the ticket
    // itself stays open in supportTickets either way).
    const arbiter = await arbitrateInboxInsert(
      isBilling ? "B" : "C",
      `Support escalation: ticket #${ticketId}`,
      { itemType: "support_escalation", ticketId, organizationId: ticket.organizationId ?? undefined },
    );

    // Horizon A1 — every consequential decision carries a prediction at
    // creation (explicit caller prediction overrides the itemType default).
    const pred = attachPrediction({
      itemType: "support_escalation",
      organizationId: ticket.organizationId ?? null,
      prediction: opts?.prediction,
    });

    const options = sanitizeDecisionOptions(opts?.options);
    // The reply the card shows is the reply an approval posts (founder
    // decision 2026-12-19). Only a REAL draft is carried as `reply` — never
    // the placeholder — and only a card with one carries the class's
    // recommendation (`action: "resolve"`), so a draftless card can never be
    // applied by default and its tap refuses instead of sending anything.
    const draftReply = supportDraftReply(resolution.geniusResponse ?? opts?.draftResponse);
    const autoSendExclusion = supportAutoSendExclusion({
      isBilling,
      subject: ticket.subject,
      description: ticket.description,
    });
    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: "support_escalation",
      riskLevel: isBilling ? "high" : "medium",
      urgencyScore: isBilling ? 80 : 50,
      sophieAnalysis: opts?.sophieAnalysis ?? `Support ticket #${ticketId} requires founder attention.`,
      sophieConfidenceScore: confidence,
      recommendedAction: draftReply ?? SUPPORT_NO_DRAFT_PLACEHOLDER,
      recommendedActionLabel: draftReply ? "Send this reply" : "Answer in the ticket",
      actionPayload: {
        ...(opts?.actionPayload ?? {}),
        ticketId,
        ...(ticket.organizationId ? { orgId: ticket.organizationId } : {}),
        ...(draftReply ? { action: "resolve", reply: draftReply } : {}),
      },
      sourceTicketId: ticketId,
      organizationId: ticket.organizationId ?? null,
      contextBundle: {
        ticketTitle: ticket.subject ?? "",
        category: ticket.category ?? "",
        geniusConfidence: resolution.geniusConfidence,
        ...(autoSendExclusion ? { [DEFAULT_APPLY_EXCLUDED_KEY]: autoSendExclusion } : {}),
        ...(options ? { options } : {}),
        ...(pred ? { outcomePrediction: pred.outcomePrediction } : {}),
      },
      ...(pred ? { expectedOutcome: pred.expectedOutcome, checkInDate: pred.checkInDate } : {}),
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return { autoResolved: false, itemId: item.id };
  },

  /** For critical system alerts only. */
  async createFromAlert(
    alertId: number,
    opts?: { options?: DecisionCardOption[]; prediction?: OutcomePrediction },
  ): Promise<number | null> {
    const alert = await unscopedForPlatformOps(
      "system alert by primary key for the founder's inbox: systemAlerts is RangeMeridian's own infrastructure-alert table and the caller holds only the alert id",
    ).query.systemAlerts.findFirst({
      where: eq(systemAlerts.id, alertId),
    });
    if (!alert || alert.severity !== "critical") return null;

    // Dedup. The card below is inserted founder-global (no organizationId), so
    // the lane this dedupes within is the null lane — an org-tagged card that
    // happens to cite the same alert is a different row, not a duplicate.
    const existing = await db.query.decisionsInboxItems.findFirst({
      where: and(
        isNull(decisionsInboxItems.organizationId),
        eq(decisionsInboxItems.sourceAlertId, alertId),
        eq(decisionsInboxItems.status, "pending"),
      ),
    });
    if (existing) return existing.id;

    // Jarvis 2.2 explicit class mapping for THIS call site: riskLevel critical
    // → Class B. The inbox row is the batched decision surface; the PROMPT
    // channel for the same incident is the alertSpine pager, which maps to
    // Class A on its own path — so deferring this row never silences a fire.
    const arbiter = await arbitrateInboxInsert(
      "B",
      `Critical alert: ${alert.title}`,
      { itemType: "critical_alert", alertId },
    );

    // Horizon A1 — judgment-call default (no machine check): the founder
    // scores this one at the 30-day check-in.
    const pred = attachPrediction({
      itemType: "critical_alert",
      organizationId: null,
      prediction: opts?.prediction,
    });

    const options = sanitizeDecisionOptions(opts?.options);
    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: "critical_alert",
      riskLevel: "critical",
      urgencyScore: 95,
      sophieAnalysis: `Critical alert: ${alert.title}. ${alert.message}`,
      recommendedAction: "Investigate and resolve the system alert.",
      recommendedActionLabel: "Acknowledge Alert",
      actionPayload: { alertId, action: "acknowledge" },
      sourceAlertId: alertId,
      contextBundle: {
        ...(options ? { options } : {}),
        ...(pred ? { outcomePrediction: pred.outcomePrediction } : {}),
      },
      ...(pred ? { expectedOutcome: pred.expectedOutcome, checkInDate: pred.checkInDate } : {}),
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return item.id;
  },

  /** For orgs with churn risk score >= 90. Lower scores auto-handled by revenueProtection. */
  async createFromChurnRisk(
    orgId: number,
    score: number,
    opts?: { options?: DecisionCardOption[]; prediction?: OutcomePrediction },
  ): Promise<number | null> {
    if (score < 90) return null;

    // Dedup: one critical churn item per org
    const existing = await db.query.decisionsInboxItems.findFirst({
      where: and(
        eq(decisionsInboxItems.organizationId, orgId),
        eq(decisionsInboxItems.status, "pending"),
        or(
          eq(decisionsInboxItems.itemType, "churn_risk_intervention"),
          eq(decisionsInboxItems.itemType, "dunning_recovery"),
        ),
      ),
    });
    if (existing) return existing.id;

    const org = await db.query.organizations.findFirst({
      where: eq(organizations.id, orgId),
    });

    // Jarvis 2.2 explicit class mapping for THIS call site: riskLevel critical
    // (churn of a paying customer — retention risk, rank 2 in the ranking
    // function) → Class B: interrupt while budget allows, batch to the Letter
    // when consumed.
    const arbiter = await arbitrateInboxInsert(
      "B",
      `Churn risk ${score}/100 for org #${orgId}`,
      { itemType: "churn_risk_intervention", organizationId: orgId, score },
    );

    // Horizon A1 — retention is machine-checkable: churn_retained at 90 days.
    const pred = attachPrediction({
      itemType: "churn_risk_intervention",
      organizationId: orgId,
      prediction: opts?.prediction,
    });

    const options = sanitizeDecisionOptions(opts?.options);
    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: "churn_risk_intervention",
      riskLevel: "critical",
      urgencyScore: Math.min(100, score),
      estimatedImpactCents: null,
      sophieAnalysis: `Organization "${org?.name ?? `#${orgId}`}" has a churn risk score of ${score}/100 (critical band). Immediate founder intervention recommended.`,
      sophieConfidenceScore: 75,
      recommendedAction: "Send a personalized retention message or schedule a call.",
      recommendedActionLabel: "Approve Retention Outreach",
      actionPayload: { orgId, action: "send_retention_email", riskScore: score },
      organizationId: orgId,
      contextBundle: {
        ...(options ? { options } : {}),
        ...(pred ? { outcomePrediction: pred.outcomePrediction } : {}),
      },
      ...(pred ? { expectedOutcome: pred.expectedOutcome, checkInDate: pred.checkInDate } : {}),
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return item.id;
  },

  /** Analyzes a feature request with OpenAI and surfaces high-value ones. */
  async createFromFeatureRequest(
    requestId: number,
    opts?: { options?: DecisionCardOption[]; prediction?: OutcomePrediction },
  ): Promise<number | null> {
    const request = await db.query.featureRequests.findFirst({
      where: eq(featureRequests.id, requestId),
    });
    if (!request) return null;

    // Use OpenAI to evaluate impact and duplicates
    const response = await meteredChatCompletion(requireOpenAIClient(), {
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [{
        role: "system",
        content: "You are a B2B land investment tech product strategist. Evaluate feature requests for revenue impact.",
      }, {
        role: "user",
        content: JSON.stringify({
          title: request.title,
          description: request.description,
          category: request.category,
        }),
      }],
      tools: [{
        type: "function",
        function: {
          name: "evaluate_feature_request",
          description: "Evaluate a feature request for revenue impact and priority",
          parameters: {
            type: "object",
            properties: {
              estimatedRevImpactCents: { type: "number", description: "Estimated annual revenue impact in cents" },
              priorityScore: { type: "number", description: "0-100 priority score" },
              analysisReason: { type: "string" },
              shouldSurface: { type: "boolean", description: "True if this is high enough value to put in founder inbox" },
            },
            required: ["estimatedRevImpactCents", "priorityScore", "analysisReason", "shouldSurface"],
          },
        },
      }],
      tool_choice: { type: "function", function: { name: "evaluate_feature_request" } },
    }, { taskType: "decisions_inbox", origin: "background" });

    const toolCall = response.choices[0]?.message?.tool_calls?.[0];
    if (!toolCall || toolCall.type !== "function") return null;

    const analysis = JSON.parse(toolCall.function.arguments);

    // Update featureRequests.aiTriage
    await db.update(featureRequests)
      .set({
        aiTriage: {
          estimatedRevImpactCents: analysis.estimatedRevImpactCents,
          priorityScore: analysis.priorityScore,
          duplicateOfId: null,
          analysisReason: analysis.analysisReason,
          autoDisposed: !analysis.shouldSurface,
        },
        updatedAt: clock.now(),
      })
      .where(eq(featureRequests.id, requestId));

    if (!analysis.shouldSurface) return null;

    // Jarvis 2.2 explicit class mapping for THIS call site: riskLevel high
    // (priorityScore >= 80) → Class B; medium → Class C (a routine feature
    // request should be triaged inside earned autonomy, not interrupt the
    // founder — the row is kept as a suppressed defect-signal record).
    const isHigh = analysis.priorityScore >= 80;
    const arbiter = await arbitrateInboxInsert(
      isHigh ? "B" : "C",
      `Feature request flagged: ${request.title}`,
      { itemType: "feature_request_flagged", requestId, organizationId: request.organizationId ?? undefined },
    );

    // Horizon A1 — judgment-call default (no machine check): the founder
    // scores this one at the 30-day check-in.
    const pred = attachPrediction({
      itemType: "feature_request_flagged",
      organizationId: request.organizationId ?? null,
      prediction: opts?.prediction,
    });

    const options = sanitizeDecisionOptions(opts?.options);
    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: "feature_request_flagged",
      riskLevel: isHigh ? "high" : "medium",
      urgencyScore: analysis.priorityScore,
      estimatedImpactCents: analysis.estimatedRevImpactCents,
      sophieAnalysis: analysis.analysisReason,
      sophieConfidenceScore: 80,
      recommendedAction: `Review and prioritize: "${request.title}"`,
      recommendedActionLabel: "Add to Roadmap",
      actionPayload: { requestId, action: "add_to_roadmap" },
      sourceFeatureRequestId: requestId,
      organizationId: request.organizationId,
      contextBundle: {
        ...(options ? { options } : {}),
        ...(pred ? { outcomePrediction: pred.outcomePrediction } : {}),
      },
      ...(pred ? { expectedOutcome: pred.expectedOutcome, checkInDate: pred.checkInDate } : {}),
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return item.id;
  },

  /**
   * Horizon A1 — the outcome ledger's founder check-in card for judgment
   * calls (predictions without a machineCheck). One card per original item
   * while a card is OPEN; a resolved card does not block ("too soon to
   * tell" pushes the original's checkInDate forward and legitimately
   * produces a later card). Class B: a check-in is a real founder decision
   * (calibration ground truth) and rides the same interrupt budget as every
   * other founder ask.
   */
  /**
   * 2026-07 cost audit — generic founder decision card, created directly
   * (no source-domain row). For machine-raised PRODUCT decisions that must
   * not auto-execute: actionPayload is always null; the founder's tap
   * records the ruling (founderOverrideAction via chosenOption) for a
   * human-reviewed follow-up. Class B through the arbiter like every
   * machine-initiated insert. Dedupes on an open card with the same
   * contextBundle.directCardSubject.
   */
  async createDirectDecisionCard(card: {
    itemType: string;
    riskLevel: string;
    urgencyScore: number;
    sophieAnalysis: string;
    recommendedAction: string;
    recommendedActionLabel: string;
    subject: string;
    options: DecisionCardOption[];
    /**
     * Extra, inert context stored on the card (evidence, links). Spread FIRST,
     * so it can never override the dedupe key or the options below.
     */
    context?: Record<string, unknown>;
  }): Promise<{ itemId: number | null; created: boolean }> {
    // Founder-global card (the insert below pins organizationId: null), so the
    // dedupe lane is the null lane. `null` matches only `null` — an org-tagged
    // card carrying the same subject is not a duplicate of this one.
    const existing = await db.query.decisionsInboxItems.findFirst({
      where: and(
        isNull(decisionsInboxItems.organizationId),
        or(
          eq(decisionsInboxItems.status, "pending"),
          eq(decisionsInboxItems.status, "deferred"),
        ),
        sql`${decisionsInboxItems.contextBundle}->>'directCardSubject' = ${card.subject}`,
      ),
    });
    if (existing) return { itemId: existing.id, created: false };

    const arbiter = await arbitrateInboxInsert("B", card.subject, {
      itemType: card.itemType,
      directCardSubject: card.subject,
    });

    const [item] = await db
      .insert(decisionsInboxItems)
      .values({
        itemType: card.itemType,
        riskLevel: card.riskLevel,
        urgencyScore: card.urgencyScore,
        sophieAnalysis: card.sophieAnalysis,
        recommendedAction: card.recommendedAction,
        recommendedActionLabel: card.recommendedActionLabel,
        actionPayload: null,
        organizationId: null,
        ownerAgentCodename: this.inferAgent(card.itemType),
        contextBundle: {
          ...(card.context ?? {}),
          directCardSubject: card.subject,
          options: sanitizeDecisionOptions(card.options),
        },
        status: arbiter.status,
        deferredUntil: arbiter.deferredUntil,
      })
      .returning();
    return { itemId: item?.id ?? null, created: true };
  },

  /**
   * S5 defect intake — refresh an OPEN founder-global direct card in place
   * (new count, last-seen time) instead of filing a duplicate. Only the
   * analysis text and the named context keys change; status, options, the
   * dedupe subject and actionPayload (null) are untouched. A card that is no
   * longer open, or that is org-tagged, is left alone and `false` is returned.
   */
  async refreshOpenDirectCard(
    itemId: number,
    update: { sophieAnalysis: string; context: Record<string, unknown> },
  ): Promise<boolean> {
    // The dedupe key and the tap options are the card's identity; a refresh
    // may not rewrite them.
    const { directCardSubject: _subject, options: _options, ...context } = update.context;
    const changed = await db
      .update(decisionsInboxItems)
      .set({
        sophieAnalysis: update.sophieAnalysis,
        contextBundle: sql`coalesce(${decisionsInboxItems.contextBundle}, '{}'::jsonb) || ${JSON.stringify(context)}::jsonb`,
        updatedAt: clock.now(),
      })
      .where(and(
        eq(decisionsInboxItems.id, itemId),
        isNull(decisionsInboxItems.organizationId),
        or(
          eq(decisionsInboxItems.status, "pending"),
          eq(decisionsInboxItems.status, "deferred"),
        ),
      ))
      .returning({ id: decisionsInboxItems.id });
    return changed.length > 0;
  },

  async createOutcomeCheckIn(original: {
    id: number;
    itemType: string;
    organizationId: number | null;
    ownerAgentCodename: string | null;
    recommendedActionLabel: string;
    expectedOutcome: string | null;
    resolvedAt: Date | null;
  }): Promise<{ itemId: number | null; created: boolean }> {
    // The check-in inherits the original card's lane (the insert below copies
    // original.organizationId), so it dedupes within that lane. Note the shape:
    // a plain eq() would compile to `organization_id = NULL` for a
    // founder-global original — matching nothing, so every run would create
    // another check-in. `null` matches only `null`.
    const existing = await db.query.decisionsInboxItems.findFirst({
      where: and(
        original.organizationId == null
          ? isNull(decisionsInboxItems.organizationId)
          : eq(decisionsInboxItems.organizationId, original.organizationId),
        eq(decisionsInboxItems.itemType, "outcome_check_in"),
        or(
          eq(decisionsInboxItems.status, "pending"),
          eq(decisionsInboxItems.status, "deferred"),
        ),
        sql`${decisionsInboxItems.contextBundle}->>'outcomeCheckInFor' = ${String(original.id)}`,
      ),
    });
    // Dedupe predicate re-applied in process so unit tests pin the
    // open-card-only semantics independent of the SQL layer.
    if (
      existing &&
      existing.itemType === "outcome_check_in" &&
      (existing.status === "pending" || existing.status === "deferred") &&
      Number(existing.contextBundle?.outcomeCheckInFor) === original.id
    ) {
      return { itemId: existing.id, created: false };
    }

    const arbiter = await arbitrateInboxInsert(
      "B",
      `Outcome check-in: decision #${original.id}`,
      {
        itemType: "outcome_check_in",
        originalItemId: original.id,
        organizationId: original.organizationId ?? undefined,
      },
    );

    const resolvedOn = original.resolvedAt
      ? original.resolvedAt.toISOString().slice(0, 10)
      : "an unrecorded date";
    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: "outcome_check_in",
      riskLevel: "low",
      urgencyScore: 30,
      sophieAnalysis: `Outcome check-in for decision #${original.id} ("${original.recommendedActionLabel}"), resolved ${resolvedOn}. Prediction at creation: ${original.expectedOutcome ?? "none recorded"}`,
      recommendedAction: 'Score this decision against what actually happened. "Too soon to tell" re-asks in 30 days.',
      recommendedActionLabel: "Score Outcome",
      actionPayload: null,
      organizationId: original.organizationId,
      ownerAgentCodename: original.ownerAgentCodename ?? this.inferAgent(original.itemType),
      // The 5-point scale is the ledger's fixed instrument — deliberately
      // NOT run through sanitizeDecisionOptions, whose 4-option cap governs
      // free-form creator options, not this constant.
      contextBundle: {
        options: OUTCOME_CHECK_IN_OPTIONS.map(({ key, label }) => ({ key, label })),
        outcomeCheckInFor: original.id,
      },
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return { itemId: item.id, created: true };
  },

  /**
   * Horizon A2 — the shadow-promotion request card (Sovereign Principle 10:
   * "No agent may unilaterally expand its own authority"; promotions/demotions
   * are Class B decisions). Raised by the autopilot when a domain reaches the
   * clean-cycle threshold WITH sufficient shadow-agreement evidence — the card
   * is the ONLY way the request reaches the founder, and the founder's tap
   * (promotionRequest.applyPromotionAnswer, intercepted in the resolve routes)
   * is the ONLY way the level changes. itemType is a value in the existing
   * text column — deliberately no migration.
   *
   * Dedupe: never a second OPEN (pending/deferred) card for the same
   * domain+targetLevel. Routed through arbitrateInboxInsert as Class B — a
   * machine-initiated interrupt (unlike letter replies, these DO go through
   * the arbiter).
   */
  async createShadowPromotionRequest(input: {
    domain: string;
    fromLevel: string;
    toLevel: string;
    cleanCycleCount: number;
    threshold: number;
    agreement: {
      matched: number;
      total: number;
      pendingPairs: number;
      windowWeeks: number;
      misses: Array<{ when: string | null; moveKind: string; shadowCall: string; actualRuling: string }>;
      sufficient: boolean;
      capabilities: string[];
      caveat: string;
    };
  }): Promise<{ itemId: number | null; created: boolean }> {
    const { SHADOW_PROMOTION_ITEM_TYPE, PROMOTION_OPTION_GRANT, PROMOTION_OPTION_HOLD, buildPromotionCardBody } =
      await import("./autopilot/promotionRequest");

    // Founder-global card (the insert below pins organizationId: null) — the
    // autopilot's authority level is platform-wide, not per-tenant.
    const existing = await db.query.decisionsInboxItems.findFirst({
      where: and(
        isNull(decisionsInboxItems.organizationId),
        eq(decisionsInboxItems.itemType, SHADOW_PROMOTION_ITEM_TYPE),
        or(
          eq(decisionsInboxItems.status, "pending"),
          eq(decisionsInboxItems.status, "deferred"),
        ),
        sql`${decisionsInboxItems.contextBundle}->'shadowPromotion'->>'domain' = ${input.domain}`,
        sql`${decisionsInboxItems.contextBundle}->'shadowPromotion'->>'toLevel' = ${input.toLevel}`,
      ),
    });
    // Dedupe predicate re-applied in process so unit tests pin the
    // open-card-only semantics independent of the SQL layer (A1 pattern).
    if (
      existing &&
      existing.itemType === SHADOW_PROMOTION_ITEM_TYPE &&
      (existing.status === "pending" || existing.status === "deferred") &&
      existing.contextBundle?.shadowPromotion?.domain === input.domain &&
      existing.contextBundle?.shadowPromotion?.toLevel === input.toLevel
    ) {
      return { itemId: existing.id, created: false };
    }

    const arbiter = await arbitrateInboxInsert(
      "B",
      `Autonomy promotion request: ${input.domain} → ${input.toLevel}`,
      { itemType: SHADOW_PROMOTION_ITEM_TYPE, domain: input.domain, toLevel: input.toLevel },
    );

    const [item] = await db.insert(decisionsInboxItems).values({
      itemType: SHADOW_PROMOTION_ITEM_TYPE,
      // Widening the machine's authority is a real (if reversible) decision.
      riskLevel: "high",
      urgencyScore: 55,
      sophieAnalysis: buildPromotionCardBody({
        domain: input.domain,
        fromLevel: input.fromLevel,
        toLevel: input.toLevel,
        cleanCycleCount: input.cleanCycleCount,
        threshold: input.threshold,
        agreement: input.agreement,
      }),
      recommendedAction:
        "Grant to apply the new autonomy level, or hold to keep earning. Only your tap changes the level; you can pause any domain at any time from the Control Center.",
      recommendedActionLabel: "Review Promotion",
      // Nothing executes on resolve — the level write happens exclusively in
      // the applyPromotionAnswer interception (never via an action executor).
      actionPayload: null,
      organizationId: null,
      ownerAgentCodename: "solene",
      contextBundle: {
        options: [
          { key: PROMOTION_OPTION_GRANT, label: `Promote to ${input.toLevel.replace(/_/g, " ")}` },
          { key: PROMOTION_OPTION_HOLD, label: "Not yet — keep earning" },
        ],
        shadowPromotion: {
          domain: input.domain,
          fromLevel: input.fromLevel,
          toLevel: input.toLevel,
          cleanCycleCount: input.cleanCycleCount,
          threshold: input.threshold,
          agreement: input.agreement,
        },
      },
      status: arbiter.status,
      deferredUntil: arbiter.deferredUntil,
    }).returning();

    return { itemId: item.id, created: true };
  },

  /** Returns pending items sorted by urgencyScore descending. */
  async getPendingItems() {
    // CROSS-ORG BY DESIGN, through the explicit hatch rather than by omission.
    // This is the FOUNDER's decisions inbox — routes-founder-intelligence is
    // its only reader, and `resolvedBy: "founder"` is stamped on every
    // resolution — so a per-org predicate would empty it. What was wrong was
    // that the cross-org read was indistinguishable from a forgotten one: the
    // org-scope lint could not see it at all (Drizzle's relational API had no
    // `.from(` for it to key on), and a reader could not tell design from
    // oversight. unscopedForPlatformOps logs the reason and makes it greppable.
    return unscopedForPlatformOps(
      "founder decisions inbox: the queue is platform-wide by definition; every reader is founder-gated",
    ).query.decisionsInboxItems.findMany({
      where: eq(decisionsInboxItems.status, "pending"),
      orderBy: desc(decisionsInboxItems.urgencyScore),
    });
  },

  /**
   * Approve: mark approved, then EXECUTE the action payload. v3 closes the
   * loop. Jarvis 2.3: `chosenOptionText` records the tapped card option
   * (`option:<key> — <label>`) into founderOverrideAction so the log shows
   * WHICH option answered the card.
   */
  async approve(
    itemId: number,
    chosenOptionText?: string,
    byDefault?: { afterDays: number },
  ): Promise<{ executed: boolean; detail?: string; succeeded?: boolean; noLongerPending?: boolean }> {
    // Reuse the existing executor lookup before any write. Video bundles have
    // one canonical writer, which also commits the assets and publication jobs.
    const item = await db.query.decisionsInboxItems.findFirst({
      where: eq(decisionsInboxItems.id, itemId),
    });
    if (!item || item.itemType === "cmo_ad_review") throw genericResolutionUnavailable();
    // A support card's approval sends the reply the card shows. A card with no
    // drafted reply has nothing to send: refuse BEFORE the approved write, so
    // the card stays open rather than leaving the queue while the customer
    // gets nothing (founder decision 2026-12-19).
    if (
      item.itemType === "support_escalation" &&
      !supportDraftReply((item.actionPayload as Record<string, unknown> | null)?.reply as string | undefined)
    ) {
      return {
        executed: false,
        succeeded: false,
        detail:
          "This card has no drafted reply, so nothing was sent and the card stays open. Open the ticket and answer it there.",
      };
    }
    // Mark as approved. `byDefault` is the decision_default_apply job applying
    // the card's recommendation after the founder's N days (decisionDefaults.ts):
    // the SAME write and the SAME execution below, stamped with the default
    // resolver instead of "founder", and guarded on the card still being
    // pending so a founder answer that lands first always wins.
    const changed = await db.update(decisionsInboxItems)
      .set({
        status: "approved",
        resolvedAt: clock.now(),
        resolvedBy: byDefault ? DEFAULT_APPLY_RESOLVER : "founder",
        updatedAt: clock.now(),
        ...(chosenOptionText ? { founderOverrideAction: chosenOptionText } : {}),
        ...(byDefault ? { founderOverrideAction: `[DEFAULT after ${byDefault.afterDays}d] ${item.recommendedActionLabel}`.slice(0, 500) } : {}),
      })
      .where(and(
        eq(decisionsInboxItems.id, itemId),
        ne(decisionsInboxItems.itemType, "cmo_ad_review"),
        ...(byDefault ? [eq(decisionsInboxItems.status, "pending")] : []),
      ))
      .returning({ id: decisionsInboxItems.id });
    if (!changed.length) {
      if (byDefault) return { executed: false, noLongerPending: true, detail: "The card was no longer pending — nothing was applied." };
      throw genericResolutionUnavailable();
    }

    // v3: Execute the approved action only after the guarded write succeeds.

    if (!item?.actionPayload) {
      return { executed: false, detail: "No action payload to execute" };
    }

    const payload = item.actionPayload as Record<string, any>;
    const agentCodename = item.ownerAgentCodename || this.inferAgent(item.itemType);
    const actionName = payload.action || item.itemType;

    // Map common action payloads to registered executors — the one shared map
    // (shared/decisions/defaultApply.ts), so a default-applied card runs
    // exactly what this tap would.
    const mapping = Object.prototype.hasOwnProperty.call(RECOMMENDATION_EXECUTORS, actionName)
      ? RECOMMENDATION_EXECUTORS[actionName]
      : undefined;
    const finalAgent = mapping?.agent || agentCodename;
    const finalAction = mapping?.action || actionName;

    if (hasExecutor(finalAgent, finalAction)) {
      const result = await executeAction({
        agentCodename: finalAgent,
        actionName: finalAction,
        input: payload,
        triggeredBy: byDefault ? "approval_by_default" : "approval",
      });
      return { executed: true, detail: result.detail, succeeded: result.success };
    }

    return { executed: false, detail: `No executor registered for ${finalAgent}:${finalAction}` };
  },

  /** Infer agent codename from item type when not explicitly set */
  inferAgent(itemType: string): string {
    const typeToAgent: Record<string, string> = {
      support_escalation: "sophie_csm",
      churn_risk_intervention: "forge_revenue",
      dunning_recovery: "forge_revenue",
      critical_alert: "sentinel_devops",
      // S5 — a recurring production failure filed by the defect-intake job.
      defect_intake: "sentinel_devops",
      feature_request_flagged: "compass_pm",
      outcome_check_in: "sophie_csm",
      // Horizon A3 — the shown-back parse of a founder's letter reply.
      // Solene owns it: the reply is addressed to her and confirms resolve
      // exclusively through letterReply.confirmLetterReply.
      letter_reply_confirm: "solene",
      // Horizon A2 — the autopilot's request to widen its own authority;
      // Solene owns it (Sovereign Principle 10: only the founder's tap grants).
      shadow_promotion_request: "solene",
    };
    return typeToAgent[itemType] || "sophie_csm";
  },

  async reject(itemId: number, reason?: string): Promise<void> {
    const changed = await db.update(decisionsInboxItems)
      .set({
        status: "rejected",
        resolvedAt: clock.now(),
        resolvedBy: "founder",
        founderOverrideAction: reason,
        updatedAt: clock.now(),
      })
      .where(and(eq(decisionsInboxItems.id, itemId), ne(decisionsInboxItems.itemType, "cmo_ad_review")))
      .returning({ id: decisionsInboxItems.id });
    if (!changed.length) throw genericResolutionUnavailable();
  },

  async defer(itemId: number, hours = 24): Promise<void> {
    const deferredUntil = new Date(clock.nowMs() + hours * 60 * 60 * 1000);
    // founderDeferredAt: the founder acted on this card, so a class default
    // ("apply after N days") restarts its clock from here
    // (defaultApplyDueAtMs). Every caller of defer() is a founder route.
    const changed = await db.update(decisionsInboxItems)
      .set({
        status: "deferred",
        deferredUntil,
        updatedAt: clock.now(),
        contextBundle: sql`coalesce(${decisionsInboxItems.contextBundle}, '{}'::jsonb) || jsonb_build_object('founderDeferredAt', ${clock.now().toISOString()}::text)`,
      })
      .where(and(eq(decisionsInboxItems.id, itemId), ne(decisionsInboxItems.itemType, "cmo_ad_review")))
      .returning({ id: decisionsInboxItems.id });
    if (!changed.length) throw genericResolutionUnavailable();
  },

  async override(itemId: number, customAction: string): Promise<void> {
    const changed = await db.update(decisionsInboxItems)
      .set({
        status: "approved",
        resolvedAt: clock.now(),
        resolvedBy: "founder",
        founderOverrideAction: customAction,
        updatedAt: clock.now(),
      })
      .where(and(eq(decisionsInboxItems.id, itemId), ne(decisionsInboxItems.itemType, "cmo_ad_review")))
      .returning({ id: decisionsInboxItems.id });
    if (!changed.length) throw genericResolutionUnavailable();
  },

  /**
   * Jarvis 2.3 defect ledger — Class-C arrivals in the trailing window. A
   * suppressed row means something escalated that policy says should have
   * been handled silently: each one is a DEFECT signal, kept verbatim by the
   * arbiter wrapper for exactly this surface. Window/order re-applied in
   * process so unit tests pin the arithmetic independent of the SQL layer;
   * the WHERE clause keeps the scan cheap in production.
   */
  async getSuppressedDefects(days = 30): Promise<{
    items: Array<typeof decisionsInboxItems.$inferSelect>;
    byType: Record<string, number>;
    total: number;
  }> {
    const cutoff = new Date(clock.nowMs() - days * 24 * 60 * 60 * 1000);
    // Cross-org for the same reason getPendingItems is, and through the same
    // hatch: this is the founder's own view of what the inbox SUPPRESSED, and
    // a per-org predicate would empty it.
    const rows = await unscopedForPlatformOps(
      "founder decisions inbox: suppressed-defect review is platform-wide by definition; the only reader is founder-gated",
    ).query.decisionsInboxItems.findMany({
      where: and(
        eq(decisionsInboxItems.status, "suppressed"),
        gte(decisionsInboxItems.createdAt, cutoff),
      ),
      orderBy: desc(decisionsInboxItems.createdAt),
    });
    const items = rows
      .filter(
        (r) =>
          r.status === "suppressed" &&
          r.createdAt != null &&
          r.createdAt.getTime() >= cutoff.getTime(),
      )
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
    const byType: Record<string, number> = {};
    for (const item of items) {
      byType[item.itemType] = (byType[item.itemType] ?? 0) + 1;
    }
    return { items, byType, total: items.length };
  },

  /** Re-open deferred items whose deferral window has passed. */
  async processDeferredItems(): Promise<void> {
    await db.update(decisionsInboxItems)
      .set({ status: "pending", deferredUntil: null, updatedAt: clock.now() })
      .where(and(
        eq(decisionsInboxItems.status, "deferred"),
        lt(decisionsInboxItems.deferredUntil, clock.now()),
      ));
  },
};
