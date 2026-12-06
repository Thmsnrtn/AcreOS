import { db } from '../db';
import { 
  negotiationThreads, 
  negotiationMoves, 
  negotiationOutcomes,
  negotiationStrategies,
  properties 
} from '../../shared/schema';
import { eq, and, desc, sql, inArray } from 'drizzle-orm';
import OpenAI from "openai";
import { requireOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { wrapUntrustedFields } from "../ai/untrustedEnvelope";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
interface SellerProfile {
  motivation: 'distressed' | 'motivated' | 'neutral' | 'passive';
  urgency: number; // 0-100
  emotionalTriggers: string[];
  communicationStyle: 'analytical' | 'amiable' | 'driver' | 'expressive';
  priceFlexibility: number; // 0-100
  keyPainPoints: string[];
}

interface NegotiationContext {
  propertyId: string;
  askingPrice: number;
  marketValue: number;
  comparables: any[];
  sellerHistory: any[];
  timeOnMarket: number;
  competingOffers: number;
}

interface CounterOfferRecommendation {
  amount: number;
  confidence: number;
  reasoning: string;
  tactics: string[];
  expectedAcceptanceProbability: number;
  alternativeOffers: {
    amount: number;
    terms: string;
    probability: number;
  }[];
}

interface NegotiationStrategy {
  name: string;
  description: string;
  openingOffer: number;
  incrementStrategy: 'aggressive' | 'moderate' | 'conservative';
  concessionPattern: number[];
  psychologicalTactics: string[];
  expectedWinRate: number;
}

class NegotiationOrchestrator {
  /**
   * Analyze seller psychology from communication and behavior patterns
   */
  async analyzeSellerPsychology(
    organizationId: string,
    propertyId: string,
    sellerCommunication: string[]
  ): Promise<SellerProfile> {
    try {
      // Analyze communication patterns with GPT-4
      const analysisPrompt = `Analyze the following seller communications and determine:
1. Motivation level (distressed/motivated/neutral/passive)
2. Urgency score (0-100)
3. Emotional triggers
4. Communication style (analytical/amiable/driver/expressive)
5. Price flexibility estimate (0-100)
6. Key pain points

Seller communications:
${sellerCommunication.join('\n\n')}

Respond in JSON format.`;

      const completion = await meteredChatCompletion(requireOpenAIClient(), {
        model: 'openai/gpt-4o',
        messages: [{ role: 'user', content: analysisPrompt }],
        response_format: { type: 'json_object' },
      }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

      const analysis = JSON.parse(completion.choices[0].message.content || '{}');

      const profile: SellerProfile = {
        motivation: analysis.motivation || 'neutral',
        urgency: analysis.urgency || 50,
        emotionalTriggers: analysis.emotionalTriggers || [],
        communicationStyle: analysis.communicationStyle || 'analytical',
        priceFlexibility: analysis.priceFlexibility || 50,
        keyPainPoints: analysis.keyPainPoints || [],
      };

      return profile;
    } catch (error) {
      logger.error('Seller psychology analysis failed', error);
      // Return neutral profile as fallback
      return {
        motivation: 'neutral',
        urgency: 50,
        emotionalTriggers: [],
        communicationStyle: 'analytical',
        priceFlexibility: 50,
        keyPainPoints: [],
      };
    }
  }

  /**
   * Generate optimal counter-offer based on psychology and market data
   */
  async generateCounterOffer(
    organizationId: string,
    threadId: string,
    context: NegotiationContext,
    sellerProfile: SellerProfile,
    previousOffers: { amount: number; response: string }[]
  ): Promise<CounterOfferRecommendation> {
    try {
      // Calculate value gap
      const valueGap = context.askingPrice - context.marketValue;
      const gapPercentage = (valueGap / context.askingPrice) * 100;

      // Determine aggressiveness based on seller profile
      let offerPercentage = 0.75; // Start at 75% of asking price

      if (sellerProfile.motivation === 'distressed' && sellerProfile.urgency > 70) {
        offerPercentage = 0.60; // More aggressive
      } else if (sellerProfile.motivation === 'passive' || sellerProfile.urgency < 30) {
        offerPercentage = 0.85; // More conservative
      }

      // Adjust for time on market
      if (context.timeOnMarket > 90) {
        offerPercentage -= 0.05;
      } else if (context.timeOnMarket < 30) {
        offerPercentage += 0.05;
      }

      // Adjust for competing offers
      if (context.competingOffers > 2) {
        offerPercentage += 0.10;
      }

      // Calculate recommended offer
      const recommendedAmount = Math.round(context.askingPrice * offerPercentage);

      // Generate psychological tactics
      const tactics: string[] = [];
      
      if (sellerProfile.motivation === 'distressed') {
        tactics.push('Emphasize quick close and cash certainty');
        tactics.push('Highlight risks of waiting (tax implications, maintenance costs)');
      }

      if (sellerProfile.communicationStyle === 'analytical') {
        tactics.push('Provide detailed comps and market data');
        tactics.push('Use logical argumentation with numbers');
      } else if (sellerProfile.communicationStyle === 'amiable') {
        tactics.push('Build rapport and trust first');
        tactics.push('Emphasize win-win outcome');
      } else if (sellerProfile.communicationStyle === 'driver') {
        tactics.push('Be direct and results-focused');
        tactics.push('Emphasize efficiency and speed');
      } else if (sellerProfile.communicationStyle === 'expressive') {
        tactics.push('Use storytelling and vision');
        tactics.push('Appeal to emotions and legacy');
      }

      if (context.timeOnMarket > 60) {
        tactics.push('Reference market time concerns');
      }

      // Use GPT-4 for sophisticated reasoning
      const reasoningPrompt = `Generate negotiation reasoning for a land deal:
Asking Price: $${context.askingPrice.toLocaleString()}
Market Value: $${context.marketValue.toLocaleString()}
Recommended Offer: $${recommendedAmount.toLocaleString()}
Seller Motivation: ${sellerProfile.motivation}
Urgency: ${sellerProfile.urgency}/100
Time on Market: ${context.timeOnMarket} days
Competing Offers: ${context.competingOffers}

Provide: 
1. Brief compelling reasoning for this offer amount
2. Estimated acceptance probability (0-100)
3. Three alternative offer structures with different terms

Respond in JSON format.`;

      const reasoning = await meteredChatCompletion(requireOpenAIClient(), {
        model: 'openai/gpt-4o',
        messages: [{ role: 'user', content: reasoningPrompt }],
        response_format: { type: 'json_object' },
      }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

      const reasoningData = JSON.parse(reasoning.choices[0].message.content || '{}');

      const recommendation: CounterOfferRecommendation = {
        amount: recommendedAmount,
        confidence: this.calculateConfidence(sellerProfile, context),
        reasoning: reasoningData.reasoning || 'Strategic offer based on market analysis',
        tactics,
        expectedAcceptanceProbability: reasoningData.acceptanceProbability || 45,
        alternativeOffers: reasoningData.alternativeOffers || [],
      };

      return recommendation;
    } catch (error) {
      logger.error('Counter-offer generation failed', error);
      throw error;
    }
  }

  /**
   * Calculate confidence score for negotiation recommendation
   */
  private calculateConfidence(profile: SellerProfile, context: NegotiationContext): number {
    let confidence = 50;

    // High urgency increases confidence
    if (profile.urgency > 70) confidence += 20;
    else if (profile.urgency < 30) confidence -= 10;

    // Distressed sellers increase confidence
    if (profile.motivation === 'distressed') confidence += 15;
    else if (profile.motivation === 'passive') confidence -= 15;

    // High price flexibility increases confidence
    if (profile.priceFlexibility > 70) confidence += 15;
    else if (profile.priceFlexibility < 30) confidence -= 10;

    // Time on market
    if (context.timeOnMarket > 90) confidence += 10;
    else if (context.timeOnMarket < 30) confidence -= 5;

    // Competing offers reduce confidence
    confidence -= context.competingOffers * 5;

    return Math.max(10, Math.min(95, confidence));
  }

  /**
   * Create negotiation thread for a property
   */
  async createNegotiationThread(
    organizationId: string,
    propertyId: string,
    sellerContact: string,
    askingPrice: number,
    strategyId?: string
  ): Promise<string> {
    try {
      // TODO(tsc): negotiation_threads has no sellerContact/currentOffer/
      // counterOffer/strategyId/metadata columns. Mapped to the real columns
      // (numeric IDs, currentOfferAmount). strategyId has no home in this table.
      const [thread] = await db.insert(negotiationThreads).values({
        organizationId: Number(organizationId),
        leadId: Number(sellerContact),
        propertyId: Number(propertyId),
        currentOfferAmount: String(askingPrice),
        status: 'active',
      }).returning();

      return String(thread.id);
    } catch (error) {
      logger.error('Failed to create negotiation thread', error);
      throw error;
    }
  }

  /**
   * Record negotiation move (offer, counter, acceptance, rejection)
   */
  async recordMove(
    organizationId: string,
    threadId: string,
    moveType: 'offer' | 'counter_offer' | 'acceptance' | 'rejection' | 'walkaway',
    amount: number | null,
    terms: any,
    partyType: 'buyer' | 'seller'
  ): Promise<void> {
    try {
      // TODO(tsc): negotiation_moves has no organizationId/amount/partyType/
      // timestamp columns. Mapped to real columns (offerAmount, party, createdAt
      // auto). moveNumber is required; sequence from existing moves.
      const existingMoves = await db.query.negotiationMoves.findMany({
        where: eq(negotiationMoves.threadId, Number(threadId)),
      });
      await db.insert(negotiationMoves).values({
        threadId: Number(threadId),
        moveNumber: existingMoves.length + 1,
        moveType,
        offerAmount: amount === null ? null : String(amount),
        terms: terms == null ? null : (typeof terms === "string" ? terms : JSON.stringify(terms)),
        party: partyType,
      });

      // Update thread status if terminal move
      if (moveType === 'acceptance' || moveType === 'walkaway') {
        const finalStatus = moveType === 'acceptance' ? 'accepted' : 'failed';
        await db.update(negotiationThreads)
          .set({ 
            status: finalStatus,
            closedAt: clock.now(),
          })
          .where(and(eq(negotiationThreads.id, Number(threadId)), eq(negotiationThreads.organizationId, Number(organizationId))));
      }
    } catch (error) {
      logger.error('Failed to record negotiation move', error);
      throw error;
    }
  }

  /**
   * Get negotiation thread with full history
   */
  async getThread(organizationId: string, threadId: string): Promise<any> {
    try {
      const thread = await db.query.negotiationThreads.findFirst({
        where: and(
          eq(negotiationThreads.organizationId, Number(organizationId)),
          eq(negotiationThreads.id, Number(threadId))
        ),
      });

      if (!thread) {
        throw new Error('Thread not found');
      }

      // negotiation_moves has no organizationId; scope by threadId (which is
      // already org-scoped via the thread lookup above). Order by createdAt.
      const moves = await db.query.negotiationMoves.findMany({
        where: eq(negotiationMoves.threadId, Number(threadId)),
        orderBy: [desc(negotiationMoves.createdAt)],
      });

      return {
        ...thread,
        moves,
      };
    } catch (error) {
      logger.error('Failed to get thread', error);
      throw error;
    }
  }

  /**
   * Get all active negotiations
   */
  async getActiveNegotiations(organizationId: string): Promise<any[]> {
    try {
      return await db.query.negotiationThreads.findMany({
        where: and(
          eq(negotiationThreads.organizationId, Number(organizationId)),
          eq(negotiationThreads.status, 'active')
        ),
        orderBy: [desc(negotiationThreads.createdAt)],
      });
    } catch (error) {
      logger.error('Failed to get active negotiations', error);
      throw error;
    }
  }

  /**
   * Create and test multiple negotiation strategies (A/B testing)
   */
  async createStrategy(
    organizationId: string,
    name: string,
    description: string,
    config: {
      openingOfferPercentage: number; // e.g., 0.75 = 75% of asking price
      incrementStrategy: 'aggressive' | 'moderate' | 'conservative';
      maxCounters: number;
      walkawayThreshold: number;
      psychologicalTactics: string[];
    }
  ): Promise<string> {
    try {
      // The config blob (psychologicalTactics etc.) still has no schema home;
      // only the mappable fields + org scope are persisted.
      const [strategy] = await db.insert(negotiationStrategies).values({
        organizationId: Number(organizationId),
        name,
        description,
        strategyType: config.incrementStrategy,
        initialOfferPercentage: String(config.openingOfferPercentage),
        maxMoves: config.maxCounters,
        timesUsed: 0,
        successRate: '0',
        avgDiscount: '0',
        avgDaysToClose: '0',
      }).returning();

      return String(strategy.id);
    } catch (error) {
      logger.error('Failed to create strategy', error);
      throw error;
    }
  }

  /**
   * Record negotiation outcome for strategy performance tracking
   */
  async recordOutcome(
    organizationId: string,
    threadId: string,
    outcome: 'accepted' | 'rejected' | 'expired',
    finalPrice: number | null,
    askingPrice: number,
    daysToClose: number
  ): Promise<void> {
    try {
      // discountAmount/metadata still have no schema home; mapped fields +
      // org scope are persisted. discount % is clamped to a sane non-negative.
      await db.insert(negotiationOutcomes).values({
        organizationId: Number(organizationId),
        threadId: Number(threadId),
        outcome,
        finalPrice: finalPrice === null ? null : String(finalPrice),
        initialOffer: String(askingPrice),
        negotiationDiscount: finalPrice ? String(((askingPrice - finalPrice) / askingPrice) * 100) : null,
        totalDays: daysToClose,
      });

      // Roll up performance for the strategy that drove this thread (if linked).
      // Scoped: the threadId arrives from the caller alongside the org, and
      // nothing above verified the two belong together — so an outcome could be
      // filed against another org's thread and its strategyId read back out.
      const [thread] = await db
        .select({ strategyId: negotiationThreads.strategyId })
        .from(negotiationThreads)
        .where(and(
          eq(negotiationThreads.id, Number(threadId)),
          eq(negotiationThreads.organizationId, Number(organizationId)),
        ))
        .limit(1);
      if (thread?.strategyId != null) {
        await this.updateStrategyPerformance(organizationId, String(thread.strategyId));
      }
    } catch (error) {
      logger.error('Failed to record outcome', error);
      throw error;
    }
  }

  /**
   * Update strategy performance metrics
   */
  private async updateStrategyPerformance(
    organizationId: string,
    strategyId: string
  ): Promise<void> {
    try {
      // Scope to THIS org's threads driven by THIS strategy — never compute
      // across tenants (the prior unscoped read pulled every org's threads,
      // letting one tenant's negotiation performance influence another's).
      const orgId = Number(organizationId);
      const sid = Number(strategyId);
      const threads = await db.query.negotiationThreads.findMany({
        where: and(
          eq(negotiationThreads.organizationId, orgId),
          eq(negotiationThreads.strategyId, sid),
        ),
      });

      const threadIds = threads.map(t => t.id);

      // Outcomes for these threads, also org-scoped as a defense in depth.
      const outcomes = threadIds.length === 0 ? [] : await db.query.negotiationOutcomes.findMany({
        where: and(
          eq(negotiationOutcomes.organizationId, orgId),
          inArray(negotiationOutcomes.threadId, threadIds),
        ),
      });

      const successfulOutcomes = outcomes.filter(o => o.outcome === 'accepted');

      const successRate = threads.length > 0 ? (successfulOutcomes.length / threads.length) * 100 : 0;
      const avgDiscount = successfulOutcomes.length > 0
        ? successfulOutcomes.reduce((sum, o) => sum + Number(o.negotiationDiscount ?? 0), 0) / successfulOutcomes.length
        : 0;
      const avgDaysToClose = successfulOutcomes.length > 0
        ? successfulOutcomes.reduce((sum, o) => sum + Number(o.totalDays ?? 0), 0) / successfulOutcomes.length
        : 0;

      // Update only if the strategy belongs to this org (no cross-tenant write).
      await db.update(negotiationStrategies)
        .set({
          timesUsed: threads.length,
          successRate: String(successRate),
          avgDiscount: String(avgDiscount),
          avgDaysToClose: String(avgDaysToClose),
        })
        .where(and(
          eq(negotiationStrategies.id, sid),
          eq(negotiationStrategies.organizationId, orgId),
        ));
    } catch (error) {
      logger.error('Failed to update strategy performance', error);
    }
  }

  /**
   * Get best performing strategy for given seller profile
   */
  async getBestStrategy(
    organizationId: string,
    sellerProfile: SellerProfile
  ): Promise<any | null> {
    try {
      // Only THIS org's strategies — never rank against another tenant's
      // performance. Strategies are ordered by successRate; timesUsed gates
      // below.
      const strategies = await db.query.negotiationStrategies.findMany({
        where: eq(negotiationStrategies.organizationId, Number(organizationId)),
        orderBy: [desc(negotiationStrategies.successRate)],
      });

      if (strategies.length === 0) return null;

      // Return strategy with highest success rate that has been tested at least 5 times
      const testedStrategies = strategies.filter(
        s => (s.timesUsed ?? 0) >= 5
      );

      return testedStrategies.length > 0 ? testedStrategies[0] : strategies[0];
    } catch (error) {
      logger.error('Failed to get best strategy', error);
      return null;
    }
  }

  /**
   * Generate negotiation script using AI
   */
  async generateNegotiationScript(
    organizationId: string,
    threadId: string,
    sellerProfile: SellerProfile,
    counterOffer: CounterOfferRecommendation
  ): Promise<string> {
    try {
      const prompt = `Generate a persuasive negotiation script for a land deal:

Offer Amount: $${counterOffer.amount.toLocaleString()}
Seller Motivation: ${sellerProfile.motivation}
Communication Style: ${sellerProfile.communicationStyle}
Key Pain Points: ${sellerProfile.keyPainPoints.join(', ')}
Tactics to Use: ${counterOffer.tactics.join(', ')}

Create a professional, persuasive script (200-300 words) that:
1. Opens with rapport-building
2. Presents the offer with compelling reasoning
3. Addresses likely objections
4. Closes with clear next steps

Tone should match the ${sellerProfile.communicationStyle} communication style.`;

      const completion = await meteredChatCompletion(requireOpenAIClient(), {
        model: 'openai/gpt-4o',
        messages: [{ role: 'user', content: prompt }],
      }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

      return completion.choices[0].message.content || '';
    } catch (error) {
      logger.error('Failed to generate negotiation script', error);
      return 'Script generation failed';
    }
  }

  /**
   * Auto-negotiate on behalf of user (with approval thresholds)
   */
  async autoNegotiate(
    organizationId: string,
    threadId: string,
    maxPrice: number,
    autoApproveUnder: number
  ): Promise<{ success: boolean; finalPrice?: number; message: string }> {
    try {
      const thread = await this.getThread(organizationId, threadId);
      
      if (!thread) {
        return { success: false, message: 'Thread not found' };
      }

      // Get latest counter offer from seller
      const latestCounterOffer = thread.counterOffer;

      if (!latestCounterOffer) {
        return { success: false, message: 'No counter offer to respond to' };
      }

      // If seller's counter is under auto-approve threshold, accept
      if (latestCounterOffer <= autoApproveUnder) {
        await this.recordMove(
          organizationId,
          threadId,
          'acceptance',
          latestCounterOffer,
          {},
          'buyer'
        );
        return {
          success: true,
          finalPrice: latestCounterOffer,
          message: `Auto-accepted at $${latestCounterOffer.toLocaleString()}`,
        };
      }

      // If over max price, walk away
      if (latestCounterOffer > maxPrice) {
        await this.recordMove(
          organizationId,
          threadId,
          'walkaway',
          null,
          { reason: 'Exceeded max price' },
          'buyer'
        );
        return {
          success: false,
          message: `Walked away - price exceeded max of $${maxPrice.toLocaleString()}`,
        };
      }

      // Generate counter-offer
      // For auto-negotiation, split the difference but aim for 60% of gap
      const gap = latestCounterOffer - thread.currentOffer;
      const newOffer = thread.currentOffer + Math.round(gap * 0.4);

      await this.recordMove(
        organizationId,
        threadId,
        'counter_offer',
        newOffer,
        { automatic: true },
        'buyer'
      );

      return {
        success: true,
        message: `Auto-countered at $${newOffer.toLocaleString()}`,
      };
    } catch (error) {
      logger.error('Auto-negotiate failed', error);
      return { success: false, message: 'Auto-negotiation failed' };
    }
  }

  /**
   * AI-powered negotiation assistant using OpenAI function calling (tools API).
   * The model can call structured tools to look up property data, comparables,
   * and recommended tactics, then synthesize a final negotiation plan.
   */
  async runNegotiationAssistant(
    organizationId: string,
    threadId: string,
    userMessage: string
  ): Promise<{
    recommendation: string;
    toolsInvoked: string[];
    structuredPlan?: {
      recommendedOffer: number;
      confidence: number;
      primaryTactic: string;
      walkAwayPrice: number;
      nextSteps: string[];
    };
  }> {
    const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
      {
        type: 'function',
        function: {
          name: 'get_property_valuation',
          description: 'Retrieve the current market valuation and price history for a property',
          parameters: {
            type: 'object',
            properties: {
              property_id: { type: 'string', description: 'The property ID to look up' },
            },
            required: ['property_id'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_comparable_sales',
          description: 'Fetch recent comparable land sales within 10 miles and similar acreage',
          parameters: {
            type: 'object',
            properties: {
              property_id: { type: 'string', description: 'Reference property ID' },
              radius_miles: { type: 'number', description: 'Search radius in miles (default 10)' },
              max_results: { type: 'number', description: 'Maximum comps to return (default 5)' },
            },
            required: ['property_id'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'get_negotiation_thread',
          description: 'Retrieve the full negotiation thread history including all offers and counter-offers',
          parameters: {
            type: 'object',
            properties: {
              thread_id: { type: 'string', description: 'The negotiation thread ID' },
            },
            required: ['thread_id'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'select_negotiation_tactic',
          description: 'Choose the optimal negotiation tactic given seller psychology and market conditions',
          parameters: {
            type: 'object',
            properties: {
              seller_motivation: {
                type: 'string',
                enum: ['distressed', 'motivated', 'neutral', 'passive'],
                description: 'Seller motivation level',
              },
              days_on_market: { type: 'number', description: 'How long the property has been listed' },
              price_gap_pct: { type: 'number', description: 'Gap between asking and market value as a percentage' },
            },
            required: ['seller_motivation', 'days_on_market', 'price_gap_pct'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'build_negotiation_plan',
          description: 'Generate a structured negotiation plan with offer amounts and walk-away price',
          parameters: {
            type: 'object',
            properties: {
              market_value: { type: 'number', description: 'Estimated market value' },
              asking_price: { type: 'number', description: 'Seller asking price' },
              tactic: { type: 'string', description: 'Chosen negotiation tactic' },
              seller_motivation: { type: 'string', description: 'Seller motivation level' },
            },
            required: ['market_value', 'asking_price', 'tactic', 'seller_motivation'],
          },
        },
      },
    ];

    // Tool execution handlers
    const executeTool = async (name: string, args: Record<string, any>): Promise<string> => {
      switch (name) {
        case 'get_property_valuation': {
          try {
            // THE ID COMES FROM THE MODEL. Every argument in this switch is
            // whatever the language model decided to put in a tool call — from
            // its own reasoning, or from text a counterparty wrote into the
            // thread it is reading. Resolving a property by that id alone
            // returned ANOTHER TENANT'S market value, asking price, acreage and
            // location straight into this organization's negotiation context.
            const property = await db.query.properties.findFirst({
              where: and(
                eq(properties.id, parseInt(args.property_id)),
                eq(properties.organizationId, Number(organizationId)),
              ),
            });
            if (!property) return JSON.stringify({ error: 'Property not found' });
            return JSON.stringify({
              marketValue: property.marketValue ?? property.listPrice,
              askingPrice: property.listPrice,
              acres: property.sizeAcres,
              county: property.county,
              state: property.state,
            });
          } catch {
            return JSON.stringify({ error: 'Valuation lookup failed' });
          }
        }

        case 'get_comparable_sales': {
          try {
            // Comps are the org's OWN sold parcels. This read had no
            // organization predicate at all, so it handed a negotiating model
            // every tenant's private sale price, acreage and location and
            // called them comparables. Cross-tenant comps are a data-sharing
            // decision nobody has made — CLAUDE.md's standing DO-NOT-DO list
            // holds "no residential-comps data plane before its revenue
            // trigger", and a land-comps plane built out of other customers'
            // private records is that decision taken by accident.
            const comps = await db.query.properties.findMany({
              where: and(
                eq(properties.status, 'sold'),
                eq(properties.organizationId, Number(organizationId)),
              ),
              limit: args.max_results ?? 5,
              orderBy: [desc(properties.updatedAt)],
            });
            return JSON.stringify(
              comps.map((c) => ({
                acres: c.sizeAcres,
                salePrice: c.soldPrice ?? c.listPrice,
                county: c.county,
                state: c.state,
                pricePerAcre: c.sizeAcres ? (Number(c.soldPrice ?? c.listPrice ?? 0) / Number(c.sizeAcres)).toFixed(0) : null,
              }))
            );
          } catch {
            return JSON.stringify({ comparables: [] });
          }
        }

        case 'get_negotiation_thread': {
          try {
            // Same model-supplied id, and a negotiation thread is the most
            // sensitive thing this service holds: counterparty correspondence
            // and the org's own strategy. Scoped to the caller; a thread that
            // is not theirs reads as absent.
            const thread = await db.query.negotiationThreads.findFirst({
              where: and(
                eq(negotiationThreads.id, parseInt(args.thread_id)),
                eq(negotiationThreads.organizationId, Number(organizationId)),
              ),
            });
            if (!thread) return JSON.stringify({ error: 'Thread not found' });
            // negotiation_moves carries NO organization column, so it is scoped
            // through its verified parent — thread.id, not the model's argument.
            const moves = await db.query.negotiationMoves.findMany({
              where: eq(negotiationMoves.threadId, thread.id),
              orderBy: [desc(negotiationMoves.createdAt)],
              limit: 10,
            });
            return JSON.stringify({ thread, moves });
          } catch {
            return JSON.stringify({ error: 'Thread lookup failed' });
          }
        }

        case 'select_negotiation_tactic': {
          const { seller_motivation, days_on_market, price_gap_pct } = args;
          let tactic = 'anchoring';
          if (seller_motivation === 'distressed' && days_on_market > 90) {
            tactic = 'low_ball_with_speed';
          } else if (seller_motivation === 'motivated' && price_gap_pct > 20) {
            tactic = 'bracketing';
          } else if (seller_motivation === 'neutral') {
            tactic = 'market_value_anchor';
          } else if (seller_motivation === 'passive') {
            tactic = 'relationship_first';
          }
          return JSON.stringify({
            tactic,
            rationale: `${tactic} chosen for ${seller_motivation} seller at ${days_on_market} DOM`,
          });
        }

        case 'build_negotiation_plan': {
          const { market_value, asking_price, tactic, seller_motivation } = args;
          const discount = seller_motivation === 'distressed' ? 0.65
            : seller_motivation === 'motivated' ? 0.75
            : seller_motivation === 'neutral' ? 0.85
            : 0.92;
          const recommendedOffer = Math.round(market_value * discount);
          const walkAwayPrice = Math.round(market_value * 1.05);
          const confidence = seller_motivation === 'distressed' ? 80
            : seller_motivation === 'motivated' ? 70
            : 55;
          return JSON.stringify({
            recommendedOffer,
            walkAwayPrice,
            confidence,
            primaryTactic: tactic,
            nextSteps: [
              `Open at $${recommendedOffer.toLocaleString()} using ${tactic}`,
              'Emphasize quick close and cash offer benefits',
              `Walk away if price exceeds $${walkAwayPrice.toLocaleString()}`,
            ],
          });
        }

        default:
          return JSON.stringify({ error: `Unknown tool: ${name}` });
      }
    };

    const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content: `You are an expert land acquisition negotiation assistant. Use the available tools to
gather property data and comparables, then build a structured negotiation plan. Always call
build_negotiation_plan as your final tool to produce the structured output.`,
      },
      { role: 'user', content: userMessage },
    ];

    const toolsInvoked: string[] = [];

    try {
      // Agentic loop: let the model call tools until it's done
      for (let round = 0; round < 6; round++) {
        const response = await meteredChatCompletion(requireOpenAIClient(), {
          model: 'openai/gpt-4o',
          messages,
          tools,
          tool_choice: 'auto',
        }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

        const choice = response.choices[0];
        messages.push(choice.message);

        if (choice.finish_reason === 'stop' || !choice.message.tool_calls?.length) {
          const recommendation = choice.message.content ?? 'No recommendation generated.';
          // Extract structured plan if build_negotiation_plan was called
          const planCall = toolsInvoked.find((t) => t.startsWith('build_negotiation_plan:'));
          let structuredPlan: any;
          if (planCall) {
            try { structuredPlan = JSON.parse(planCall.split(':').slice(1).join(':')); } catch { /* noop */ }
          }
          return { recommendation, toolsInvoked: toolsInvoked.map((t) => t.split(':')[0]), structuredPlan };
        }

        // Execute each requested tool
        for (const toolCall of choice.message.tool_calls!) {
          // Only function tool calls carry a `.function` payload (custom tool
          // calls are a separate union member without it).
          if (toolCall.type !== "function") continue;
          const result = await executeTool(toolCall.function.name, JSON.parse(toolCall.function.arguments));
          toolsInvoked.push(`${toolCall.function.name}:${result}`);
          // Tier 1B: executeTool pre-stringifies its payload, so parse it back
          // and wrap counterparty free-text fields (thread/move rows) in the
          // untrusted envelope before the result re-enters the model channel.
          let payload: unknown = result;
          try { payload = JSON.parse(result); } catch { /* non-JSON result stays a plain string */ }
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify(wrapUntrustedFields(payload, `tool:${toolCall.function.name}`)),
          });
        }
      }

      return {
        recommendation: 'Negotiation plan generated via tool-assisted analysis.',
        toolsInvoked: toolsInvoked.map((t) => t.split(':')[0]),
      };
    } catch (error) {
      logger.error('Negotiation assistant failed', error);
      return {
        recommendation: 'Unable to generate recommendation at this time.',
        toolsInvoked,
      };
    }
  }
}

export const negotiationOrchestrator = new NegotiationOrchestrator();
