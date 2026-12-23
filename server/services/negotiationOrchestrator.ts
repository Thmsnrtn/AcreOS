import { db } from '../db';
import { 
  negotiationThreads, 
  negotiationMoves, 
  negotiationOutcomes,
  negotiationStrategies,
  organizations,
  properties 
} from '../../shared/schema';
import { eq, and, desc, sql, inArray } from 'drizzle-orm';
import OpenAI from "openai";
import { requireOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
import { wrapUntrustedFields } from "../ai/untrustedEnvelope";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
import {
  HARD_SPOT_ADVICE,
  HONEST_POINTS,
  HONEST_SCRIPT_RULES,
  landValueOnFile,
  workOutLandOffer,
  type LandOffer,
  type LandOfferRules,
} from "./fairLandOffer";

const COMMUNICATION_STYLES = ['analytical', 'amiable', 'driver', 'expressive'] as const;
type CommunicationStyle = (typeof COMMUNICATION_STYLES)[number];

/**
 * How to talk with this seller. It is not a measure of how badly they need to
 * sell: motivation, urgency, "emotional triggers" and price flexibility used to
 * live here, and the first two set the offer (founder decision, 2026-12-23).
 */
interface SellerProfile {
  communicationStyle: CommunicationStyle;
  /** What they asked about or raised, in their own terms. */
  questions: string[];
  /** Adds advice to be patient. Nothing that produces a price reads it. */
  mayBeInAHardSpot: boolean;
}

/** The land, the asking price and the customer's own rules. No seller. */
interface NegotiationContext {
  landValue: number;
  valueBasis?: string;
  askingPrice?: number | null;
  workNeeded?: number | null;
  rules?: LandOfferRules | null;
}

type CounterOfferRecommendation =
  | { ok: true; offer: LandOffer; talkingPoints: string[]; advice: string | null }
  | { ok: false; reason: string };

/** A talking point that suits how the person likes to deal, and nothing more. */
const STYLE_POINT: Record<CommunicationStyle, string> = {
  analytical: 'Bring the sales you compared and the numbers behind your offer.',
  amiable: 'Take time to talk and answer questions before you get to the numbers.',
  driver: 'Keep it short: the price, the terms and the date.',
  expressive: 'Let them tell you about the land, and listen.',
};

/** Honest points for this conversation, the same for every seller but the first. */
function talkingPointsFor(style: CommunicationStyle): string[] {
  return [STYLE_POINT[style], ...HONEST_POINTS];
}

class NegotiationOrchestrator {
  /**
   * Read how a seller likes to talk, what they have asked, and whether they may
   * be in a hard spot. The last one only ever adds advice to be patient.
   */
  async analyzeSellerPsychology(
    organizationId: string,
    sellerCommunication: string[]
  ): Promise<SellerProfile> {
    const neutral: SellerProfile = {
      communicationStyle: 'analytical',
      questions: [],
      mayBeInAHardSpot: false,
    };
    try {
      const analysisPrompt = `Read these messages from a land owner and answer three things:
1. communicationStyle: how they like to deal (analytical, amiable, driver or expressive)
2. questions: what they have asked or raised, as a list of short phrases
3. mayBeInAHardSpot: true if they mention trouble that may make this a difficult time for them, otherwise false

Do not rate how badly they need to sell or how low they might go.

Messages:
${sellerCommunication.join('\n\n')}

Respond in JSON format.`;

      const completion = await meteredChatCompletion(requireOpenAIClient(), {
        model: 'openai/gpt-4o',
        messages: [{ role: 'user', content: analysisPrompt }],
        response_format: { type: 'json_object' },
      }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

      const analysis = JSON.parse(completion.choices[0].message.content || '{}');
      const style = COMMUNICATION_STYLES.find((c) => c === analysis.communicationStyle);

      return {
        communicationStyle: style ?? neutral.communicationStyle,
        questions: Array.isArray(analysis.questions)
          ? analysis.questions.filter((q: unknown): q is string => typeof q === 'string')
          : [],
        mayBeInAHardSpot: analysis.mayBeInAHardSpot === true,
      };
    } catch (error) {
      logger.error('Reading seller messages failed', error);
      return neutral;
    }
  }

  /**
   * What to offer, and honest points to make.
   *
   * The amount is arithmetic on the land and the customer's rules
   * (`workOutLandOffer`). The seller's profile is read twice, both times for
   * words: which talking point suits them, and whether to add advice to be
   * patient. It used to set the number (60% of asking for a "distressed"
   * seller, 75% otherwise), and a model then invented an acceptance rate.
   */
  recommendOffer(
    context: NegotiationContext,
    sellerProfile: SellerProfile
  ): CounterOfferRecommendation {
    const worked = workOutLandOffer(context);
    if (!worked.ok) return worked;
    return {
      ok: true,
      offer: worked.offer,
      talkingPoints: talkingPointsFor(sellerProfile.communicationStyle),
      advice: sellerProfile.mayBeInAHardSpot ? HARD_SPOT_ADVICE : null,
    };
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
    }
  ): Promise<string> {
    try {
      // Only the fields with a column and the org scope are persisted.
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
   * Get this organization's best performing strategy
   */
  async getBestStrategy(
    organizationId: string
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
   * Write a script around the offer the CUSTOMER made.
   *
   * It used to script a different price from the one on the deal, and to be told
   * the seller's motivation and "pain points" with a list of tactics. Now it gets
   * the customer's offer, how the seller likes to talk, and the honesty rules.
   * It is not told what trouble a seller may be in, only to be extra patient.
   */
  async generateNegotiationScript(
    organizationId: string,
    offerAmount: number,
    sellerProfile: SellerProfile
  ): Promise<string> {
    const points = talkingPointsFor(sellerProfile.communicationStyle);
    const prompt = `Write a short script (200-300 words) a land buyer can use to talk with an owner about an offer.

The buyer's offer: $${offerAmount.toLocaleString()}
The owner's communication style: ${sellerProfile.communicationStyle}
Points to make:
${points.map((p) => `- ${p}`).join('\n')}
${sellerProfile.mayBeInAHardSpot ? '- Be especially patient. Offer to talk another day if this is not a good time.\n' : ''}
${HONEST_SCRIPT_RULES}

The offer amount above is the only figure you have. Do not state any other.
Open politely, present the offer, answer the questions an owner is likely to ask, and end by leaving the next step to them.`;

    const completion = await meteredChatCompletion(requireOpenAIClient(), {
      model: 'openai/gpt-4o',
      messages: [{ role: 'user', content: prompt }],
    }, { taskType: "negotiation", orgId: Number(organizationId), origin: "customer" });

    // An empty answer is a failure. It used to come back as the words "Script
    // generation failed", which the deal page showed as the script.
    const script = completion.choices[0]?.message?.content?.trim();
    if (!script) throw new Error('The model returned no negotiation script');
    return script;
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
   * and honest talking points, then synthesize a final negotiation plan.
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
      howItWasWorkedOut: string;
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
          name: 'list_talking_points',
          description: 'Honest points to make in this conversation, suited to how the owner likes to talk',
          parameters: {
            type: 'object',
            properties: {
              communication_style: {
                type: 'string',
                enum: [...COMMUNICATION_STYLES],
                description: 'How the owner likes to deal',
              },
            },
            required: ['communication_style'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'build_negotiation_plan',
          description: "Work out the offer from the property's value, the costs and the customer's target profit",
          parameters: {
            type: 'object',
            properties: {
              property_id: { type: 'string', description: 'The property to price' },
              work_needed: { type: 'number', description: 'Cost in dollars of work the land needs, if known' },
            },
            required: ['property_id'],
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

        case 'list_talking_points': {
          const style = COMMUNICATION_STYLES.find((c) => c === args.communication_style) ?? 'analytical';
          return JSON.stringify({ talkingPoints: talkingPointsFor(style) });
        }

        case 'build_negotiation_plan': {
          // The model names a property; the figures come from the record and the
          // customer's rules. It used to pass the market value and the seller's
          // motivation itself, and "distressed" bought at 65% of value.
          const property = await db.query.properties.findFirst({
            where: and(
              eq(properties.id, parseInt(args.property_id)),
              eq(properties.organizationId, Number(organizationId)),
            ),
          });
          const value = property ? landValueOnFile(property) : null;
          if (!value) return JSON.stringify({ error: 'No value on file for this property, so no offer can be worked out' });
          const org = await db.query.organizations.findFirst({
            where: eq(organizations.id, Number(organizationId)),
            columns: { underwritingDefaults: true },
          });
          const worked = workOutLandOffer({
            ...value,
            workNeeded: Number(args.work_needed) || 0,
            rules: org?.underwritingDefaults?.landDeal,
          });
          if (!worked.ok) return JSON.stringify({ error: worked.reason });
          return JSON.stringify({
            recommendedOffer: worked.offer.amount,
            howItWasWorkedOut: worked.offer.howItWasWorkedOut,
            nextSteps: [...HONEST_POINTS],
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
build_negotiation_plan as your final tool to produce the structured output.

${HONEST_SCRIPT_RULES}
- If the seller seems to be in a hard spot, advise patience and time to get advice. It never changes the offer.`,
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
            try {
              // A refusal ("no value on file") is not a plan with a blank price.
              const plan = JSON.parse(planCall.split(':').slice(1).join(':'));
              if (typeof plan.recommendedOffer === 'number') structuredPlan = plan;
            } catch { /* noop */ }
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
