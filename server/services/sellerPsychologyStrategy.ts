/**
 * How to talk with a seller, from the latest seller intent prediction.
 *
 * It chooses WORDS, never a price. Until 2026-12-23 it also priced: 55% of
 * market, less 5 points when the seller was in financial distress, less 5 for
 * urgency, less 2 for an inheritance; and it answered "high urgency" with
 * "anchor at a strong position" and "highlight conditions that favor acting
 * now". The founder's rule is that hardship never lowers the number and the
 * pressure tactics go. The offer for a lead's land comes from `fairLandOffer`.
 */

import { db } from "../db";
import { sellerIntentPredictions, deals, properties } from "@shared/schema";
import { eq, desc, and } from "drizzle-orm";
import {
  HARD_SPOT_ADVICE,
  HONEST_POINTS,
  landValueOnFile,
  workOutLandOffer,
  type LandOfferResult,
  type LandOfferRules,
} from "./fairLandOffer";

// ── Types ───────────────────────────────────────────────────────────

type NegotiationStrategy = "empathy" | "logic" | "patience";

/** Life events that make this a hard time for somebody. They ask for patience. */
const HARD_TIMES = new Set(["financial_distress", "inheritance", "divorce"]);

export interface MotivationProfile {
  leadId: number;
  intentScore: number;
  intentLevel: string;
  primaryMotivation: string | null;
  lifeEvent: string | null;
  urgencyLevel: "high" | "medium" | "low";
  priceFlexibility: "high" | "medium" | "low";
  emotionalAttachment: "high" | "medium" | "low";
}

export interface StrategySelection {
  primaryStrategy: NegotiationStrategy;
  secondaryStrategy: NegotiationStrategy;
  reasoning: string;
  openingApproach: string;
  talkingPoints: string[];
}

export interface DealFeedMotivationSignal {
  leadId: number;
  dealId?: number;
  motivationLabel: string;
  motivationColor: "green" | "yellow" | "red";
  shortDescription: string;
  suggestedAction: string;
}

// ── Build Motivation Profile ────────────────────────────────────────

export async function buildMotivationProfile(
  orgId: number,
  leadId: number
): Promise<MotivationProfile | null> {
  const [prediction] = await db.select()
    .from(sellerIntentPredictions)
    .where(and(
      eq(sellerIntentPredictions.leadId, leadId),
      eq(sellerIntentPredictions.organizationId, orgId),
    ))
    .orderBy(desc(sellerIntentPredictions.createdAt))
    .limit(1);

  if (!prediction) return null;

  const signals = (prediction.signals as any) || {};
  const urgencyScore = signals.urgency?.score ?? 0;
  const emotionalScore = signals.emotional?.score ?? 0;
  const priceFlexScore = signals.priceFlexibility?.score ?? 0;
  const lifeEvent = signals.emotional?.lifeEvent || null;

  return {
    leadId,
    intentScore: prediction.intentScore,
    intentLevel: prediction.intentLevel,
    primaryMotivation: prediction.recommendedApproach || null,
    lifeEvent,
    urgencyLevel: urgencyScore >= 70 ? "high" : urgencyScore >= 40 ? "medium" : "low",
    priceFlexibility: priceFlexScore >= 60 ? "high" : priceFlexScore >= 30 ? "medium" : "low",
    emotionalAttachment: emotionalScore >= 60 ? "high" : emotionalScore >= 30 ? "medium" : "low",
  };
}

// ── Strategy Selection ──────────────────────────────────────────────

export function selectNegotiationStrategy(profile: MotivationProfile): StrategySelection {
  if (profile.lifeEvent && HARD_TIMES.has(profile.lifeEvent)) {
    return {
      primaryStrategy: "patience",
      secondaryStrategy: "empathy",
      reasoning: HARD_SPOT_ADVICE,
      openingApproach: "Ask whether now is a good time to talk, and offer another day if it isn't.",
      talkingPoints: [
        "Leave their circumstances out of the conversation unless they bring them up",
        ...HONEST_POINTS,
      ],
    };
  }
  if (profile.emotionalAttachment === "high") {
    return {
      primaryStrategy: "empathy",
      secondaryStrategy: "patience",
      reasoning: "This land seems to matter to the seller. Listen before you get to the numbers.",
      openingApproach: "Ask about the land and its history before you discuss price.",
      talkingPoints: [...HONEST_POINTS],
    };
  }
  if (profile.urgencyLevel === "high") {
    return {
      primaryStrategy: "logic",
      secondaryStrategy: "empathy",
      reasoning: "The seller has asked about timing. Answer promptly, with a date you can keep.",
      openingApproach: "Answer their question about timing first, then explain your offer.",
      talkingPoints: [...HONEST_POINTS],
    };
  }
  return {
    primaryStrategy: "logic",
    secondaryStrategy: "patience",
    reasoning: "Explain your offer clearly and give them time to think it over.",
    openingApproach: "Introduce yourself, then walk through how you worked out the offer.",
    talkingPoints: [...HONEST_POINTS],
  };
}

// ── The offer ───────────────────────────────────────────────────────

/**
 * What to offer for the land linked to a lead. It takes no profile, so nothing
 * known about the seller can reach the number.
 */
export async function offerForLeadsLand(
  orgId: number,
  leadId: number,
  rules: LandOfferRules | null | undefined,
): Promise<LandOfferResult> {
  const linked = await db.select({
    marketValue: properties.marketValue,
    assessedValue: properties.assessedValue,
  })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), eq(properties.sellerId, leadId)))
    .limit(2);
  if (linked.length !== 1) {
    return {
      ok: false,
      reason: linked.length === 0
        ? "No property is linked to this lead, so there's no land to work an offer out from."
        : "This lead has more than one property. Open one of them to work out an offer.",
    };
  }
  const value = landValueOnFile(linked[0]);
  if (!value) return { ok: false, reason: "Add what the land is worth to work out an offer." };
  return workOutLandOffer({ ...value, rules });
}

// ── Deal Feed Motivation Signals ────────────────────────────────────

export async function getDealFeedMotivationSignals(
  orgId: number,
  dealIds: number[]
): Promise<DealFeedMotivationSignal[]> {
  const signals: DealFeedMotivationSignal[] = [];

  for (const dealId of dealIds) {
    // deals has no leadId; the seller lead lives on the linked property.
    const [deal] = await db.select({ leadId: properties.sellerId, id: deals.id })
      .from(deals)
      .innerJoin(properties, eq(deals.propertyId, properties.id))
      .where(and(eq(deals.id, dealId), eq(deals.organizationId, orgId)))
      .limit(1);

    if (!deal?.leadId) continue;

    const profile = await buildMotivationProfile(orgId, deal.leadId);
    if (!profile) continue;

    let label: string;
    let color: "green" | "yellow" | "red";
    let shortDesc: string;
    let action: string;

    if (profile.intentScore >= 70) {
      label = "Ready to talk";
      color = "green";
      shortDesc = "Strong signs they want to sell";
      action = "Reply promptly and explain your offer";
    } else if (profile.intentScore >= 40) {
      label = "Open to talking";
      color = "yellow";
      shortDesc = "Some signs they may sell";
      action = "Follow up and answer their questions";
    } else {
      label = "Not ready";
      color = "red";
      shortDesc = "Few signs they want to sell now";
      action = "Check back in 30 days";
    }
    if (profile.lifeEvent && HARD_TIMES.has(profile.lifeEvent)) {
      action = "Be patient and give them time to get advice";
    }

    signals.push({
      leadId: deal.leadId,
      dealId,
      motivationLabel: label,
      motivationColor: color,
      shortDescription: shortDesc,
      suggestedAction: action,
    });
  }

  return signals;
}
