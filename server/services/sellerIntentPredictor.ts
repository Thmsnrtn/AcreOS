import { db } from "../db";
import {
  sellerIntentPredictions,
  leads,
  leadActivities,
  properties,
  conversations,
  messages,
  agentEvents,
  organizations,
  type SellerIntentPrediction,
  type InsertSellerIntentPrediction,
  type Property,
} from "@shared/schema";
import { eq, and, desc, sql, inArray } from "drizzle-orm";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
import { HARD_SPOT_ADVICE, HONEST_SCRIPT_RULES, landValueOnFile, workOutLandOffer } from "./fairLandOffer";
/**
 * Thrown when a lead has no intent prediction in the calling organization —
 * which is also the answer for a lead that is not the caller's at all. Rendered
 * 404 by the route.
 */
export class SellerIntentNotInOrgError extends Error {
  constructor(leadId: number) {
    super(`No seller-intent prediction for lead ${leadId} in this organization`);
    this.name = "SellerIntentNotInOrgError";
  }
}

/**
 * Thrown by predictIntent when the lead is not in the calling organization —
 * which is also the answer for a lead that does not exist. Rendered 404 by the
 * routes; the message stays in the log.
 */
export class SellerIntentLeadNotFoundError extends Error {
  constructor(readonly leadId: number) {
    super(`Lead ${leadId} not found`);
    this.name = "SellerIntentLeadNotFoundError";
  }
}


interface SignalScore {
  score: number;
  indicators: string[];
}

interface UrgencySignals extends SignalScore {
  mentions?: string[];
}

interface FinancialSignals extends SignalScore {
  taxDelinquent?: boolean;
  estimatedEquity?: number;
}

interface EmotionalSignals extends SignalScore {
  lifeEvent?: string;
}

interface EngagementSignals extends SignalScore {
  responseRate?: number;
  responseSpeed?: number;
  questionTypes?: string[];
}

interface PriceFlexibilitySignals extends SignalScore {
  hasCountered?: boolean;
  counterPattern?: string;
  anchorAcceptance?: number;
}

interface CompetitionSignals extends SignalScore {
  otherOffersMentioned?: boolean;
  marketingProperty?: boolean;
}

interface AllSignals {
  urgency?: UrgencySignals;
  financial?: FinancialSignals;
  emotional?: EmotionalSignals;
  engagement?: EngagementSignals;
  priceFlexibility?: PriceFlexibilitySignals;
  competition?: CompetitionSignals;
}

type IntentLevel = "very_high" | "high" | "moderate" | "low" | "very_low";
// "aggressive" (push for a fast close) was a fourth until 2026-12-23. Rows
// written before then can still hold it; the page does not repeat it.
const RECOMMENDED_APPROACHES = ["standard", "patient", "walk_away"] as const;
type RecommendedApproach = (typeof RECOMMENDED_APPROACHES)[number];
export const PREDICTION_OUTCOMES = ["accepted", "rejected", "countered", "no_response", "withdrew"] as const;
export type PredictionOutcome = (typeof PREDICTION_OUTCOMES)[number];

const URGENCY_KEYWORDS = [
  "asap", "urgent", "quickly", "fast", "need to sell", "relocating",
  "moving", "deadline", "time sensitive", "hurry", "immediately",
  "this week", "as soon as possible", "right away"
];

// No health or age-proxy life events (founder ruling 2026-09-29 #4): a
// seller's illness is a disability proxy and "retiring/downsizing" an age
// proxy — neither may raise a motivation score or a "move fast" prompt.
// "divorce" is held pending counsel's read on seller-side marital status.
const LIFE_EVENT_KEYWORDS: Record<string, string[]> = {
  divorce: ["divorce", "divorcing", "separated", "ex-wife", "ex-husband", "split"],
  inheritance: ["inherited", "inheritance", "estate", "deceased", "passed away", "probate"],
  relocation: ["relocating", "moving out of state", "job transfer", "new job"],
  financial_distress: ["foreclosure", "behind on taxes", "can't afford", "debt", "bankruptcy"],
};

const QUESTION_TYPE_KEYWORDS: Record<string, string[]> = {
  timeline: ["when", "how soon", "closing date", "timeline"],
  price: ["price", "offer", "how much", "value", "worth"],
  process: ["how does this work", "what happens next", "process", "steps"],
  terms: ["terms", "conditions", "contingencies", "cash"],
};

const SIGNAL_WEIGHTS = {
  urgency: 0.20,
  financial: 0.20,
  emotional: 0.15,
  engagement: 0.25,
  priceFlexibility: 0.10,
  competition: 0.10,
};

/** The most cards the Seller intent page lists; its tiles count the whole book. */
const HOT_LEADS_LIST_CAP = 100;

export interface SellerIntentBook {
  minScore: number;
  /** Live leads with at least one prediction. */
  trackedLeads: number;
  /** Of those, how many have a latest level of very_high / high. */
  veryHigh: number;
  high: number;
  /** Mean of each tracked lead's latest score, or null with none tracked. */
  averageScore: number | null;
  /** Tracked leads whose latest score is at least minScore. */
  aboveMinScore: number;
  /** The highest of those, at most HOT_LEADS_LIST_CAP, latest prediction each. */
  predictions: SellerIntentPrediction[];
}

export class SellerIntentPredictorService {

  async predictIntent(
    organizationId: number,
    leadId: number,
    propertyId?: number
  ): Promise<SellerIntentPrediction> {
    const [lead] = await db.select().from(leads)
      .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

    if (!lead) {
      throw new SellerIntentLeadNotFoundError(leadId);
    }

    let property: Property | undefined;
    if (propertyId) {
      const [prop] = await db.select().from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)));
      property = prop;
    }

    const [
      urgencySignals,
      financialSignals,
      emotionalSignals,
      engagementSignals,
      priceFlexibilitySignals,
      competitionSignals
    ] = await Promise.all([
      this.analyzeUrgencySignals(organizationId, leadId),
      this.analyzeFinancialSignals(organizationId, leadId, propertyId),
      this.analyzeEmotionalSignals(organizationId, leadId),
      this.analyzeEngagementSignals(organizationId, leadId),
      this.analyzePriceFlexibility(organizationId, leadId),
      this.analyzeCompetitionSignals(organizationId, leadId)
    ]);

    const signals: AllSignals = {
      urgency: urgencySignals,
      financial: financialSignals,
      emotional: emotionalSignals,
      engagement: engagementSignals,
      priceFlexibility: priceFlexibilitySignals,
      competition: competitionSignals,
    };

    const intentScore = this.calculateIntentScore(signals);
    const intentLevel = this.determineIntentLevel(intentScore);
    const confidence = this.calculateConfidence(signals);

    const [recommendedApproach, approachReasoning] = await this.generateApproachRecommendation(signals, intentLevel, organizationId);
    const suggestedOfferRange = propertyId 
      ? await this.suggestOfferRange(organizationId, propertyId)
      : undefined;

    const prediction: InsertSellerIntentPrediction = {
      organizationId,
      leadId,
      propertyId: propertyId ?? null,
      intentScore,
      intentLevel,
      confidence: confidence.toString(),
      signals: {
        urgency: urgencySignals,
        financial: financialSignals,
        emotional: emotionalSignals,
        engagement: engagementSignals,
        priceFlexibility: priceFlexibilitySignals,
        competition: competitionSignals,
      },
      recommendedApproach,
      approachReasoning,
      suggestedOfferRange,
    };

    const [inserted] = await db.insert(sellerIntentPredictions)
      .values(prediction)
      .returning();

    await db.insert(agentEvents).values({
      organizationId,
      eventType: "seller_intent_predicted",
      eventSource: "system",
      payload: {
        predictionId: inserted.id,
        leadId,
        propertyId,
        intentScore,
        intentLevel,
      },
      relatedEntityType: "lead",
      relatedEntityId: leadId,
    });

    return inserted;
  }

  /**
   * The four signal analysers and `getLeadMessageContent` take an
   * `organizationId` and use it in the WHERE.
   *
   * Until 2026-08-18 each resolved `leads`, `properties` or `conversations` by
   * primary key alone, and every one is reached from an authenticated route
   * whose id is a URL parameter (`GET /:leadId/urgency`, `/financial`,
   * `/engagement`, `POST /:leadId/offer-range`). All three tables carry a NOT
   * NULL organization_id, so any authenticated user could read another tenant's
   * lead signals, conversation content and property valuations.
   *
   * The correct call was already in the same file's route module three lines
   * above the first offender: `predictIntent(org.id, leadId)`.
   */
  async analyzeUrgencySignals(organizationId: number, leadId: number): Promise<UrgencySignals> {
    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const indicators: string[] = [];
    const mentions: string[] = [];

    let score = 50;

    const lowerContent = messageContent.toLowerCase();
    for (const keyword of URGENCY_KEYWORDS) {
      if (lowerContent.includes(keyword)) {
        mentions.push(keyword);
        score += 10;
      }
    }

    if (mentions.length > 0) {
      indicators.push(`Found ${mentions.length} urgency keywords in messages`);
    }

    const activities = await db.select().from(leadActivities)
      .where(and(
        eq(leadActivities.leadId, leadId),
        eq(leadActivities.organizationId, organizationId),
      ))
      .orderBy(desc(leadActivities.createdAt))
      .limit(20);

    const recentActivities = activities.filter(a => {
      const activityDate = new Date(a.createdAt!);
      const daysSince = (clock.nowMs() - activityDate.getTime()) / (1000 * 60 * 60 * 24);
      return daysSince <= 7;
    });

    if (recentActivities.length >= 3) {
      indicators.push("High recent activity (3+ in last week)");
      score += 15;
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, mentions };
  }

  async analyzeFinancialSignals(organizationId: number, leadId: number, propertyId?: number): Promise<FinancialSignals> {
    const indicators: string[] = [];
    let score = 50;
    let taxDelinquent = false;
    let estimatedEquity: number | undefined;

    if (propertyId) {
      const [property] = await db.select().from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)));

      if (property) {
        const dueDiligence = property.dueDiligenceData as { taxDelinquent?: boolean; taxOwed?: number } | null;
        if (dueDiligence?.taxDelinquent) {
          taxDelinquent = true;
          indicators.push("Property is tax delinquent");
          score += 25;
        }

        const assessedValue = property.assessedValue ? parseFloat(property.assessedValue) : null;
        const marketValue = property.marketValue ? parseFloat(property.marketValue) : null;
        const taxOwed = dueDiligence?.taxOwed ?? 0;

        if (assessedValue && marketValue) {
          estimatedEquity = marketValue - taxOwed;
          const equityRatio = estimatedEquity / marketValue;

          if (equityRatio < 0.2) {
            indicators.push("Low equity position");
            score += 20;
          } else if (equityRatio > 0.8) {
            indicators.push("High equity position");
            score -= 10;
          }
        }
      }
    }

    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const lowerContent = messageContent.toLowerCase();

    const financialKeywords = ["behind on taxes", "foreclosure", "debt", "can't afford", "need cash", "financial"];
    for (const keyword of financialKeywords) {
      if (lowerContent.includes(keyword)) {
        indicators.push(`Mentioned: "${keyword}"`);
        score += 10;
        break;
      }
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, taxDelinquent, estimatedEquity };
  }

  async analyzeEmotionalSignals(organizationId: number, leadId: number): Promise<EmotionalSignals> {
    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const indicators: string[] = [];
    let score = 50;
    let lifeEvent: string | undefined;

    const lowerContent = messageContent.toLowerCase();

    for (const [event, keywords] of Object.entries(LIFE_EVENT_KEYWORDS)) {
      for (const keyword of keywords) {
        if (lowerContent.includes(keyword)) {
          lifeEvent = event;
          indicators.push(`Life event detected: ${event}`);
          score += 20;
          break;
        }
      }
      if (lifeEvent) break;
    }

    const emotionalPhrases = [
      "don't want to deal with", "burden", "stress", "tired of",
      "just want it gone", "not using it", "forgot about it"
    ];

    for (const phrase of emotionalPhrases) {
      if (lowerContent.includes(phrase)) {
        indicators.push(`Emotional detachment: "${phrase}"`);
        score += 10;
        break;
      }
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, lifeEvent };
  }

  async analyzeEngagementSignals(organizationId: number, leadId: number): Promise<EngagementSignals> {
    const indicators: string[] = [];
    let score = 50;
    const questionTypes: string[] = [];

    const [lead] = await db.select().from(leads)
      .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));

    if (!lead) {
      return { score: 50, indicators: [], responseRate: 0, questionTypes: [] };
    }

    const activities = await db.select().from(leadActivities)
      .where(and(
        eq(leadActivities.leadId, leadId),
        eq(leadActivities.organizationId, organizationId),
      ))
      .orderBy(desc(leadActivities.createdAt));

    const outboundCount = activities.filter(a => 
      a.type === "email_sent" || a.type === "sms_sent" || a.type === "call_made"
    ).length;

    const responses = lead.responses || 0;
    const responseRate = outboundCount > 0 ? responses / outboundCount : 0;

    if (responseRate >= 0.5) {
      indicators.push("High response rate (50%+)");
      score += 25;
    } else if (responseRate >= 0.25) {
      indicators.push("Moderate response rate (25%+)");
      score += 10;
    } else if (responseRate === 0) {
      indicators.push("No responses yet");
      score -= 15;
    }

    let responseSpeed: number | undefined;
    const inboundActivities = activities.filter(a => 
      a.type === "email_received" || a.type === "sms_received" || a.type === "call_received"
    );

    if (inboundActivities.length >= 2) {
      const responseTimes: number[] = [];
      for (let i = 0; i < inboundActivities.length - 1; i++) {
        const timeDiff = new Date(inboundActivities[i].createdAt!).getTime() - 
                         new Date(inboundActivities[i + 1].createdAt!).getTime();
        responseTimes.push(timeDiff / (1000 * 60 * 60));
      }
      responseSpeed = responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length;

      if (responseSpeed <= 24) {
        indicators.push("Fast response time (<24 hours)");
        score += 15;
      }
    }

    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const lowerContent = messageContent.toLowerCase();

    for (const [qType, keywords] of Object.entries(QUESTION_TYPE_KEYWORDS)) {
      for (const keyword of keywords) {
        if (lowerContent.includes(keyword)) {
          questionTypes.push(qType);
          break;
        }
      }
    }

    if (questionTypes.includes("timeline")) {
      indicators.push("Asked about timeline");
      score += 10;
    }
    if (questionTypes.includes("process")) {
      indicators.push("Asked about process");
      score += 5;
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, responseRate, responseSpeed, questionTypes };
  }

  async analyzePriceFlexibility(organizationId: number, leadId: number): Promise<PriceFlexibilitySignals> {
    const indicators: string[] = [];
    let score = 50;
    let hasCountered = false;
    let counterPattern: string | undefined;
    let anchorAcceptance: number | undefined;

    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const lowerContent = messageContent.toLowerCase();

    const counterKeywords = ["counter", "what about", "could you do", "i was thinking", "my price"];
    for (const keyword of counterKeywords) {
      if (lowerContent.includes(keyword)) {
        hasCountered = true;
        indicators.push("Has counter-offered or negotiated");
        score += 10;
        break;
      }
    }

    const flexibleKeywords = ["willing to negotiate", "open to offers", "make an offer", "what can you offer"];
    for (const keyword of flexibleKeywords) {
      if (lowerContent.includes(keyword)) {
        indicators.push("Shows price flexibility");
        score += 15;
        break;
      }
    }

    const firmKeywords = ["firm on price", "won't go lower", "not negotiable", "final offer"];
    for (const keyword of firmKeywords) {
      if (lowerContent.includes(keyword)) {
        indicators.push("Price appears firm");
        score -= 20;
        counterPattern = "firm";
        break;
      }
    }

    if (!counterPattern && hasCountered) {
      counterPattern = "flexible";
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, hasCountered, counterPattern, anchorAcceptance };
  }

  async analyzeCompetitionSignals(organizationId: number, leadId: number): Promise<CompetitionSignals> {
    const indicators: string[] = [];
    let score = 50;
    let otherOffersMentioned = false;
    let marketingProperty = false;

    const messageContent = await this.getLeadMessageContent(organizationId, leadId);
    const lowerContent = messageContent.toLowerCase();

    const competitorKeywords = ["other offers", "another buyer", "someone else", "highest bidder", "multiple offers"];
    for (const keyword of competitorKeywords) {
      if (lowerContent.includes(keyword)) {
        otherOffersMentioned = true;
        indicators.push("Mentioned other offers/buyers");
        score -= 15;
        break;
      }
    }

    const listingKeywords = ["listed", "realtor", "real estate agent", "zillow", "mls", "for sale by owner"];
    for (const keyword of listingKeywords) {
      if (lowerContent.includes(keyword)) {
        marketingProperty = true;
        indicators.push("Property may be actively marketed");
        score -= 10;
        break;
      }
    }

    const exclusiveKeywords = ["only talking to you", "not listed", "off market", "haven't listed"];
    for (const keyword of exclusiveKeywords) {
      if (lowerContent.includes(keyword)) {
        indicators.push("Exclusive opportunity");
        score += 20;
        break;
      }
    }

    score = Math.min(100, Math.max(0, score));

    return { score, indicators, otherOffersMentioned, marketingProperty };
  }

  calculateIntentScore(signals: AllSignals): number {
    let weightedSum = 0;
    let totalWeight = 0;

    if (signals.urgency) {
      weightedSum += signals.urgency.score * SIGNAL_WEIGHTS.urgency;
      totalWeight += SIGNAL_WEIGHTS.urgency;
    }

    if (signals.financial) {
      weightedSum += signals.financial.score * SIGNAL_WEIGHTS.financial;
      totalWeight += SIGNAL_WEIGHTS.financial;
    }

    if (signals.emotional) {
      weightedSum += signals.emotional.score * SIGNAL_WEIGHTS.emotional;
      totalWeight += SIGNAL_WEIGHTS.emotional;
    }

    if (signals.engagement) {
      weightedSum += signals.engagement.score * SIGNAL_WEIGHTS.engagement;
      totalWeight += SIGNAL_WEIGHTS.engagement;
    }

    if (signals.priceFlexibility) {
      weightedSum += signals.priceFlexibility.score * SIGNAL_WEIGHTS.priceFlexibility;
      totalWeight += SIGNAL_WEIGHTS.priceFlexibility;
    }

    if (signals.competition) {
      weightedSum += signals.competition.score * SIGNAL_WEIGHTS.competition;
      totalWeight += SIGNAL_WEIGHTS.competition;
    }

    if (totalWeight === 0) return 50;

    return Math.round(weightedSum / totalWeight);
  }

  determineIntentLevel(score: number): IntentLevel {
    if (score >= 80) return "very_high";
    if (score >= 65) return "high";
    if (score >= 50) return "moderate";
    if (score >= 35) return "low";
    return "very_low";
  }

  calculateConfidence(signals: AllSignals): number {
    let signalCount = 0;
    let indicatorCount = 0;

    const signalKeys = Object.keys(signals) as (keyof AllSignals)[];
    for (const key of signalKeys) {
      const signal = signals[key];
      if (signal) {
        signalCount++;
        indicatorCount += signal.indicators.length;
      }
    }

    const baseConfidence = signalCount / 6;
    const indicatorBonus = Math.min(0.3, indicatorCount * 0.03);

    return Math.min(0.95, baseConfidence * 0.7 + indicatorBonus + 0.2);
  }

  async generateApproachRecommendation(
    signals: AllSignals,
    intentLevel: IntentLevel,
    organizationId: number | null = null,
  ): Promise<[RecommendedApproach, string]> {
    // Decided here, not by the model: a seller who may be in a hard spot gets
    // patience, whatever the score says.
    if (this.mayBeInAHardSpot(signals)) return ["patient", HARD_SPOT_ADVICE];

    const openai = getOpenAIClient();

    if (!openai) {
      return this.generateFallbackRecommendation(signals, intentLevel);
    }

    try {
      const signalsSummary = this.formatSignalsForAI(signals);

      const response = await meteredChatCompletion(openai, {
        model: "openai/gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You advise a land buyer on how to approach a seller. You never advise on price.

Approaches:
- standard: Reply promptly, explain how the offer was worked out, and answer questions
- patient: Take time, listen, and don't press for an answer
- walk_away: Signals suggest this seller doesn't want to sell now

${HONEST_SCRIPT_RULES}

Respond with JSON: {"approach": "<approach>", "reasoning": "<2-3 sentence explanation>"}`
          },
          {
            role: "user",
            content: `Intent Level: ${intentLevel}

Signals Analysis:
${signalsSummary}

What negotiation approach do you recommend?`
          }
        ],
        temperature: 0.3,
        max_tokens: 200,
        response_format: { type: "json_object" },
      }, { taskType: "seller_intent", orgId: organizationId, origin: "customer" });

      const content = response.choices[0].message.content;
      if (content) {
        const parsed = JSON.parse(content);
        const approach = RECOMMENDED_APPROACHES.find((a) => a === parsed.approach);
        if (approach && typeof parsed.reasoning === "string") return [approach, parsed.reasoning];
      }
    } catch (error) {
      logger.error("[SellerIntentPredictor] AI recommendation failed", error);
    }

    return this.generateFallbackRecommendation(signals, intentLevel);
  }

  private generateFallbackRecommendation(
    signals: AllSignals,
    intentLevel: IntentLevel
  ): [RecommendedApproach, string] {
    switch (intentLevel) {
      case "very_high":
        return ["standard", "They seem ready to sell. Reply promptly and explain how you worked out your offer."];
      case "high":
        return ["standard", "They seem open to selling. Explain how you worked out your offer and answer their questions."];
      case "moderate":
        return ["patient", "Mixed signals. Take your time and find out what matters to them."];
      case "low":
        return ["patient", "Few signs they want to sell now. Stay in touch and don't press."];
      case "very_low":
        return ["walk_away", "They don't seem to want to sell. Leave it for now."];
    }
  }

  /** Trouble the seller or the records mention. It only ever asks for patience. */
  private mayBeInAHardSpot(signals: AllSignals): boolean {
    return Boolean(
      signals.financial?.taxDelinquent ||
      signals.financial?.indicators.some((i) => i.startsWith("Mentioned:")) ||
      (signals.emotional?.lifeEvent && signals.emotional.lifeEvent !== "relocation"),
    );
  }

  private formatSignalsForAI(signals: AllSignals): string {
    const parts: string[] = [];

    if (signals.urgency) {
      parts.push(`Urgency (${signals.urgency.score}/100): ${signals.urgency.indicators.join(", ") || "No indicators"}`);
    }
    if (signals.financial) {
      parts.push(`Financial (${signals.financial.score}/100): ${signals.financial.indicators.join(", ") || "No indicators"}`);
    }
    if (signals.emotional) {
      parts.push(`Emotional (${signals.emotional.score}/100): ${signals.emotional.indicators.join(", ") || "No indicators"}`);
    }
    if (signals.engagement) {
      parts.push(`Engagement (${signals.engagement.score}/100): ${signals.engagement.indicators.join(", ") || "No indicators"}`);
    }
    if (signals.priceFlexibility) {
      parts.push(`Price Flexibility (${signals.priceFlexibility.score}/100): ${signals.priceFlexibility.indicators.join(", ") || "No indicators"}`);
    }
    if (signals.competition) {
      parts.push(`Competition (${signals.competition.score}/100): ${signals.competition.indicators.join(", ") || "No indicators"}`);
    }

    return parts.join("\n");
  }

  /**
   * The most the customer could offer for this land and still reach their target
   * profit, worked out from the land alone. It takes no signals: a seller who
   * scored high on urgency used to be shown a range around 50% of value, and one
   * who scored low a range around 80% (founder decision, 2026-12-23).
   *
   * `basis: "land"` marks a figure made this way. The page shows no other kind,
   * so ranges saved before the change are not repeated.
   */
  async suggestOfferRange(
    organizationId: number,
    propertyId: number
  ): Promise<{ min: number; optimal: number; max: number; basis: "land"; howItWasWorkedOut: string } | undefined> {
    const [property] = await db.select().from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId)));

    const value = property ? landValueOnFile(property) : null;
    if (!value) return undefined;

    const [org] = await db.select({ underwritingDefaults: organizations.underwritingDefaults })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    const worked = workOutLandOffer({ ...value, rules: org?.underwritingDefaults?.landDeal });
    if (!worked.ok) return undefined;

    const { amount, howItWasWorkedOut } = worked.offer;
    return { min: amount, optimal: amount, max: amount, basis: "land", howItWasWorkedOut };
  }

  /**
   * Record the real-world outcome for a LEAD's latest intent prediction.
   *
   * It used to take a `predictionId` and its only route passed a **leadId** —
   * `POST /api/seller-intent/:leadId/outcome`, under a comment that correctly
   * read "recordOutcome(predictionId, outcome)". So the outcome of lead #42 was
   * written onto prediction #42, whichever lead that prediction belonged to.
   * Two ids of different entities happened to share a numeric space, and
   * nothing objected.
   *
   * Taking the leadId honestly — and resolving the prediction from it, within
   * the caller's organization — fixes the mismatch and the tenancy in one move.
   * The previous signature could not be scoped without also deciding which of
   * the two entities the caller actually meant.
   */
  /**
   * ORG FIRST, matching `negotiationOrchestrator.recordOutcome(organizationId,
   * threadId, …)` and the house convention. Two same-named methods whose first
   * two parameters are both `number` in opposite orders is a swap the compiler
   * cannot see.
   */
  async recordOutcome(
    organizationId: number,
    leadId: number,
    outcome: PredictionOutcome
  ): Promise<void> {
    const [prediction] = await db.select().from(sellerIntentPredictions)
      .where(and(
        eq(sellerIntentPredictions.leadId, leadId),
        eq(sellerIntentPredictions.organizationId, organizationId),
      ))
      .orderBy(desc(sellerIntentPredictions.createdAt))
      .limit(1);

    if (!prediction) {
      throw new SellerIntentNotInOrgError(leadId);
    }

    const predictionAccurate = this.evaluatePredictionAccuracy(prediction, outcome);

    await db.update(sellerIntentPredictions)
      .set({
        actualOutcome: outcome,
        outcomeRecordedAt: clock.now(),
        predictionAccurate,
        updatedAt: clock.now(),
      })
      .where(and(
        eq(sellerIntentPredictions.id, prediction.id),
        eq(sellerIntentPredictions.organizationId, organizationId),
      ));

    await db.insert(agentEvents).values({
      organizationId: prediction.organizationId,
      eventType: "seller_intent_outcome_recorded",
      eventSource: "system",
      payload: {
        predictionId: prediction.id,
        leadId,
        intentLevel: prediction.intentLevel,
        intentScore: prediction.intentScore,
        outcome,
        accurate: predictionAccurate,
      },
      relatedEntityType: "lead",
      relatedEntityId: prediction.leadId,
    });
  }

  private evaluatePredictionAccuracy(
    prediction: SellerIntentPrediction,
    outcome: PredictionOutcome
  ): boolean {
    const positiveOutcomes: PredictionOutcome[] = ["accepted", "countered"];
    const isPositiveOutcome = positiveOutcomes.includes(outcome);

    const highIntentLevels: IntentLevel[] = ["very_high", "high"];
    const predictedHighIntent = highIntentLevels.includes(prediction.intentLevel as IntentLevel);

    return isPositiveOutcome === predictedHighIntent;
  }

  async analyzeAccuracy(organizationId: number): Promise<{
    totalPredictions: number;
    verifiedPredictions: number;
    overallAccuracy: number;
    accuracyByLevel: Record<IntentLevel, { total: number; accurate: number; accuracy: number }>;
    recentAccuracy: number;
  }> {
    const allPredictions = await db.select().from(sellerIntentPredictions)
      .where(eq(sellerIntentPredictions.organizationId, organizationId));

    const verifiedPredictions = allPredictions.filter(p => p.actualOutcome !== null);
    const accuratePredictions = verifiedPredictions.filter(p => p.predictionAccurate === true);

    const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 24 * 60 * 60 * 1000);
    const recentPredictions = verifiedPredictions.filter(p => 
      p.outcomeRecordedAt && new Date(p.outcomeRecordedAt) >= thirtyDaysAgo
    );
    const recentAccurate = recentPredictions.filter(p => p.predictionAccurate === true);

    const levels: IntentLevel[] = ["very_high", "high", "moderate", "low", "very_low"];
    const accuracyByLevel: Record<IntentLevel, { total: number; accurate: number; accuracy: number }> = {} as any;

    for (const level of levels) {
      const levelPredictions = verifiedPredictions.filter(p => p.intentLevel === level);
      const levelAccurate = levelPredictions.filter(p => p.predictionAccurate === true);

      accuracyByLevel[level] = {
        total: levelPredictions.length,
        accurate: levelAccurate.length,
        accuracy: levelPredictions.length > 0 
          ? Math.round((levelAccurate.length / levelPredictions.length) * 100) 
          : 0,
      };
    }

    return {
      totalPredictions: allPredictions.length,
      verifiedPredictions: verifiedPredictions.length,
      overallAccuracy: verifiedPredictions.length > 0 
        ? Math.round((accuratePredictions.length / verifiedPredictions.length) * 100)
        : 0,
      accuracyByLevel,
      recentAccuracy: recentPredictions.length > 0
        ? Math.round((recentAccurate.length / recentPredictions.length) * 100)
        : 0,
    };
  }

  /**
   * The Seller intent page's whole book: each live lead's LATEST prediction.
   *
   * Until 2026-12-21 `/api/seller-intent/hot-leads` called
   * `getLeadPredictions(orgId, minScore)`, so `minScore` (60) was read as a
   * lead id and the page showed lead #60's prediction history as the org's
   * hot leads. The tiles are counted here, in SQL, over every live lead
   * with a prediction. Only the card list is capped, and the response says
   * how many it holds of how many qualify.
   */
  async getHotLeads(organizationId: number, minScore: number): Promise<SellerIntentBook> {
    // Each live lead's latest prediction: `q` picks the newest row per lead,
    // `l` drops deleted leads. Table names are written literally (no CTE) so
    // rawSqlColumnsExist can resolve and check every column.
    const summary = await db.execute(sql`
      select
        count(*)::int as tracked,
        (count(*) filter (where p.intent_level = 'very_high'))::int as very_high,
        (count(*) filter (where p.intent_level = 'high'))::int as high,
        round(avg(p.intent_score))::int as average_score,
        (count(*) filter (where p.intent_score >= ${minScore}))::int as above
      from seller_intent_predictions p
      join leads l on l.id = p.lead_id and l.organization_id = p.organization_id
      where p.organization_id = ${organizationId} and l.deleted_at is null
        and p.id in (
          select distinct on (q.lead_id) q.id from seller_intent_predictions q
          where q.organization_id = ${organizationId}
          order by q.lead_id, q.created_at desc, q.id desc
        )`);
    const row = (summary.rows[0] ?? {}) as Record<string, unknown>;

    const top = await db.execute(sql`
      select p.id from seller_intent_predictions p
      join leads l on l.id = p.lead_id and l.organization_id = p.organization_id
      where p.organization_id = ${organizationId} and l.deleted_at is null
        and p.intent_score >= ${minScore}
        and p.id in (
          select distinct on (q.lead_id) q.id from seller_intent_predictions q
          where q.organization_id = ${organizationId}
          order by q.lead_id, q.created_at desc, q.id desc
        )
      order by p.intent_score desc, p.id desc
      limit ${HOT_LEADS_LIST_CAP}`);
    const ids = (top.rows as Array<{ id: number }>).map((r) => Number(r.id));

    const rows = ids.length === 0 ? [] : await db.select().from(sellerIntentPredictions)
      .where(and(
        eq(sellerIntentPredictions.organizationId, organizationId),
        inArray(sellerIntentPredictions.id, ids),
      ));
    const byId = new Map(rows.map((r) => [r.id, r]));

    return {
      minScore,
      trackedLeads: Number(row.tracked ?? 0),
      veryHigh: Number(row.very_high ?? 0),
      high: Number(row.high ?? 0),
      averageScore: row.average_score == null ? null : Number(row.average_score),
      aboveMinScore: Number(row.above ?? 0),
      predictions: ids.flatMap((id) => {
        const r = byId.get(id);
        return r ? [r] : [];
      }),
    };
  }

  async getLeadPredictions(
    organizationId: number,
    leadId: number
  ): Promise<SellerIntentPrediction[]> {
    return db.select().from(sellerIntentPredictions)
      .where(and(
        eq(sellerIntentPredictions.organizationId, organizationId),
        eq(sellerIntentPredictions.leadId, leadId)
      ))
      .orderBy(desc(sellerIntentPredictions.createdAt));
  }

  /**
   * Calibrate signal weights based on predictions with known outcomes.
   * Uses EMA (0.9 * old + 0.1 * empirical) to smooth adjustments.
   * Requires 15+ outcome records.
   */
  async calibrateWeights(organizationId: number): Promise<void> {
    const MIN_OUTCOMES = 15;
    const EMA_ALPHA = 0.1;

    try {
      // Get predictions with known outcomes
      const predictions = await db.select().from(sellerIntentPredictions)
        .where(and(
          eq(sellerIntentPredictions.organizationId, organizationId),
          sql`${sellerIntentPredictions.actualOutcome} IS NOT NULL`,
        ))
        .orderBy(desc(sellerIntentPredictions.createdAt))
        .limit(500);

      if (predictions.length < MIN_OUTCOMES) {
        logger.info("Seller intent calibration skipped — insufficient outcomes", {
          organizationId,
          count: predictions.length,
          required: MIN_OUTCOMES,
        });
        return;
      }

      // Group by outcome category: positive (accepted, countered) vs negative (rejected, no_response, withdrew)
      const positiveOutcomes = new Set(["accepted", "countered"]);

      // For each signal type, compute correlation with positive outcomes
      const signalKeys = Object.keys(SIGNAL_WEIGHTS) as (keyof typeof SIGNAL_WEIGHTS)[];
      const empiricalWeights: Record<string, number> = {};

      for (const signalKey of signalKeys) {
        const scores: number[] = [];
        const outcomes: number[] = [];

        for (const pred of predictions) {
          const signals = (pred.signals as any) || {};
          const signalScore = signals[signalKey]?.score;
          if (signalScore == null) continue;

          scores.push(signalScore);
          outcomes.push(positiveOutcomes.has(pred.actualOutcome || "") ? 1 : 0);
        }

        if (scores.length < MIN_OUTCOMES) {
          empiricalWeights[signalKey] = SIGNAL_WEIGHTS[signalKey];
          continue;
        }

        // Compute average score for positive vs negative outcomes
        let posSum = 0, posCount = 0, negSum = 0, negCount = 0;
        for (let i = 0; i < scores.length; i++) {
          if (outcomes[i] === 1) { posSum += scores[i]; posCount++; }
          else { negSum += scores[i]; negCount++; }
        }

        const posAvg = posCount > 0 ? posSum / posCount : 50;
        const negAvg = negCount > 0 ? negSum / negCount : 50;
        const separation = Math.abs(posAvg - negAvg) / 100; // 0..1

        // Higher separation = this signal is more predictive, weight it more
        empiricalWeights[signalKey] = separation;
      }

      // Normalize empirical weights to sum to 1
      const empTotal = Object.values(empiricalWeights).reduce((s, v) => s + v, 0);
      if (empTotal > 0) {
        for (const key of signalKeys) {
          empiricalWeights[key] = empiricalWeights[key] / empTotal;
        }
      }

      // Apply EMA: new = 0.9 * old + 0.1 * empirical
      for (const key of signalKeys) {
        const oldWeight = SIGNAL_WEIGHTS[key];
        const empWeight = empiricalWeights[key] ?? oldWeight;
        (SIGNAL_WEIGHTS as any)[key] = parseFloat(
          ((1 - EMA_ALPHA) * oldWeight + EMA_ALPHA * empWeight).toFixed(4)
        );
      }

      // Normalize to sum to 1
      const total = signalKeys.reduce((s, k) => s + SIGNAL_WEIGHTS[k], 0);
      if (total > 0) {
        for (const key of signalKeys) {
          (SIGNAL_WEIGHTS as any)[key] = parseFloat((SIGNAL_WEIGHTS[key] / total).toFixed(4));
        }
      }

      logger.info("Seller intent weights calibrated", {
        organizationId,
        sampleSize: predictions.length,
        newWeights: { ...SIGNAL_WEIGHTS },
      });
    } catch (err) {
      logger.error("Seller intent calibration failed", err instanceof Error ? err : undefined);
    }
  }

  private async getLeadMessageContent(organizationId: number, leadId: number): Promise<string> {
    const leadConversations = await db.select().from(conversations)
      .where(and(
        eq(conversations.leadId, leadId),
        eq(conversations.organizationId, organizationId),
      ));

    if (leadConversations.length === 0) {
      return "";
    }

    const conversationIds = leadConversations.map(c => c.id);

    const leadMessages = await db.select().from(messages)
      .where(sql`${messages.conversationId} IN (${sql.join(conversationIds, sql`, `)})`)
      .orderBy(desc(messages.createdAt))
      .limit(50);

    return leadMessages.map(m => m.content).join(" ");
  }
}

export const sellerIntentPredictorService = new SellerIntentPredictorService();
