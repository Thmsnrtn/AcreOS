import { db } from '../db';
import { portfolioSimulations, properties } from '../../shared/schema';
import { eq, and, desc } from 'drizzle-orm';
import { logger } from "../utils/logger";
import { orgTodayIso } from "../utils/orgToday";
import { PortfolioEmptyError, PortfolioUnvaluedError } from "./portfolioOptimizerRefusal";

/**
 * The simulation's two assumptions, in PERCENT a year. Nobody measured either
 * one, so the page states both beside the result, read from the saved run.
 * Percent everywhere; `fraction` below is the only place they are converted.
 */
const ASSUMED_GROWTH_PCT = 5;
const ASSUMED_YEARLY_SWING_PCT = 7.5;

const fraction = (percent: number) => percent / 100;

interface PropertyHolding {
  propertyId: string;
  address: string;
  county: string;
  state: string;
  zoning: string | null;
  /** Null when no acreage is recorded. */
  acres: number | null;
  /** Null when neither a market value nor a purchase price is recorded. */
  currentValue: number | null;
  /** Which recorded figure `currentValue` is. */
  valueSource: 'market_value' | 'purchase_price' | null;
}

type ValuedHolding = PropertyHolding & { currentValue: number };

interface PortfolioMetrics {
  /** Null when no property has a value: unknown, not $0. */
  totalValue: number | null;
  totalProperties: number;
  /** Owned, but left out of every figure because no value is recorded. */
  propertiesWithoutValue: number;
  /** Counted at what the customer paid, for want of a market value. */
  propertiesAtPurchasePrice: number;
  totalAcres: number;
  propertiesWithoutAcres: number;
}

type Outcome = { value: number; roi: number };

interface MonteCarloResult {
  simulationId: string;
  scenarios: { pessimistic: Outcome; base: Outcome; optimistic: Outcome };
  timeline: {
    year: number;
    values: { p10: number; p25: number; p50: number; p75: number; p90: number };
  }[];
}

interface DiversificationAnalysis {
  byState: { state: string; value: number; percentage: number }[];
  byCounty: { county: string; value: number; percentage: number }[];
  byPropertyType: { type: string; value: number; percentage: number }[];
  byAcreSize: { range: string; value: number; percentage: number }[];
  concentrationScore: number; // 0 = all in one place; higher = more spread out
  /** Dimensions some property has no record for, so the score skips them. */
  notScored: ('type' | 'size')[];
  topRisks: string[];
}

const NOT_RECORDED = 'Not recorded';

/** A recorded amount above zero, or null. A blank or zero is not a known value. */
function known(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function withValue(holdings: PropertyHolding[]): ValuedHolding[] {
  return holdings.filter((h): h is ValuedHolding => h.currentValue !== null);
}

const sumValue = (holdings: ValuedHolding[]) => holdings.reduce((sum, h) => sum + h.currentValue, 0);

/** Zoning as recorded, read into a plain category where it plainly names one. */
function propertyTypeOf(zoning: string | null): string {
  const raw = zoning?.trim();
  if (!raw) return NOT_RECORDED;
  if (/\b(?:timb|forest)/i.test(raw)) return 'Timberland';
  if (/\b(?:ag|farm|rural)/i.test(raw)) return 'Agricultural';
  if (/\bres(?:id|\b)/i.test(raw)) return 'Residential';
  if (/\bcomm(?:erc|\b)/i.test(raw)) return 'Commercial';
  if (/\bind(?:ust|\b)/i.test(raw)) return 'Industrial';
  return raw;
}

function acreRangeOf(acres: number | null): string {
  if (acres === null) return NOT_RECORDED;
  if (acres < 5) return '0-5';
  if (acres < 20) return '5-20';
  if (acres < 50) return '20-50';
  if (acres < 100) return '50-100';
  return '100+';
}
const ACRE_RANGES = ['0-5', '5-20', '20-50', '50-100', '100+', NOT_RECORDED];

/**
 * Whether a saved run may be shown. Until 2026-12-30 the growth rate was
 * applied as 5 rather than 5%, so every saved figure was wrong. Those runs
 * never recorded the rate they used; every run since does, so its absence is
 * what marks an old one. They are kept, and never shown.
 */
function recordsItsGrowthRate(run: typeof portfolioSimulations.$inferSelect): boolean {
  return Number.isFinite(run.assumptions?.appreciationRate?.likely);
}

class PortfolioOptimizer {
  /**
   * Run the simulation over the properties that have a value, and save it.
   */
  async runMonteCarloSimulation(
    organizationId: number,
    holdings: PropertyHolding[],
    yearsForward: number,
    numSimulations: number = 10000
  ): Promise<MonteCarloResult> {
    if (holdings.length === 0) throw new PortfolioEmptyError();
    const valued = withValue(holdings);
    if (valued.length === 0) throw new PortfolioUnvaluedError();

    try {
      const portfolioValue = sumValue(valued);
      const growth = fraction(ASSUMED_GROWTH_PCT);
      const swing = fraction(ASSUMED_YEARLY_SWING_PCT);

      // Run Monte Carlo simulations
      const simulations: number[][] = [];

      for (let sim = 0; sim < numSimulations; sim++) {
        const yearlyValues: number[] = [portfolioValue];
        let currentValue = portfolioValue;

        for (let year = 1; year <= yearsForward; year++) {
          // Generate random return using normal distribution (Box-Muller transform)
          const u1 = Math.random();
          const u2 = Math.random();
          const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);

          currentValue = currentValue * (1 + growth + swing * z);
          yearlyValues.push(currentValue);
        }

        simulations.push(yearlyValues);
      }

      // Calculate percentiles for each year
      const at = (sorted: number[], share: number) => sorted[Math.floor(numSimulations * share)];
      const timeline: MonteCarloResult['timeline'] = [];
      for (let year = 0; year <= yearsForward; year++) {
        const values = simulations.map(sim => sim[year]).sort((a, b) => a - b);
        timeline.push({
          year,
          values: {
            p10: at(values, 0.10),
            p25: at(values, 0.25),
            p50: at(values, 0.50),
            p75: at(values, 0.75),
            p90: at(values, 0.90),
          },
        });
      }

      const final = timeline[yearsForward].values;
      const outcome = (value: number): Outcome => ({
        value,
        roi: ((value - portfolioValue) / portfolioValue) * 100,
      });
      const scenarios = {
        pessimistic: outcome(final.p10),
        base: outcome(final.p50),
        optimistic: outcome(final.p90),
      };

      // Save simulation to database — map to actual schema columns
      const [simulation] = await db.insert(portfolioSimulations).values({
        organizationId,
        name: `Monte Carlo ${await orgTodayIso(organizationId)}`,
        timeHorizonMonths: yearsForward * 12,
        iterations: numSimulations,
        // Percent, both. The page states them from here, and appreciationRate
        // is what tells this run from an old one (recordsItsGrowthRate).
        assumptions: {
          appreciationRate: { min: ASSUMED_GROWTH_PCT, max: ASSUMED_GROWTH_PCT, likely: ASSUMED_GROWTH_PCT },
          marketVolatility: ASSUMED_YEARLY_SWING_PCT,
        },
        results: {
          portfolioValue: { p10: scenarios.pessimistic.value, p50: scenarios.base.value, p90: scenarios.optimistic.value },
          totalReturn: { p10: scenarios.pessimistic.roi, p50: scenarios.base.roi, p90: scenarios.optimistic.roi },
          // Persist the full detail so GET /simulations can rehydrate the page
          // on reload without re-running the simulation.
          scenarios,
          timeline,
        },
        status: 'completed',
      }).returning();

      return {
        simulationId: String(simulation.id),
        scenarios,
        timeline,
      };
    } catch (error) {
      logger.error('Monte Carlo simulation failed', error);
      throw error;
    }
  }

  /**
   * What is recorded about the owned properties, and how much is missing.
   */
  calculatePortfolioMetrics(holdings: PropertyHolding[]): PortfolioMetrics {
    const valued = withValue(holdings);
    return {
      totalValue: valued.length > 0 ? sumValue(valued) : null,
      totalProperties: holdings.length,
      propertiesWithoutValue: holdings.length - valued.length,
      propertiesAtPurchasePrice: valued.filter(h => h.valueSource === 'purchase_price').length,
      totalAcres: holdings.reduce((sum, h) => sum + (h.acres ?? 0), 0),
      propertiesWithoutAcres: holdings.filter(h => h.acres === null).length,
    };
  }

  /**
   * How the value is spread across states, counties, types and sizes. Null when
   * no property has a value: there is nothing to spread.
   */
  analyzeDiversification(holdings: PropertyHolding[]): DiversificationAnalysis | null {
    const valued = withValue(holdings);
    if (valued.length === 0) return null;
    const totalValue = sumValue(valued);

    const spread = (keyOf: (h: ValuedHolding) => string): [string, number][] => {
      const byKey = new Map<string, number>();
      for (const h of valued) byKey.set(keyOf(h), (byKey.get(keyOf(h)) ?? 0) + h.currentValue);
      return [...byKey].sort((a, b) => b[1] - a[1]);
    };
    const byState = spread(h => h.state);
    const byCounty = spread(h => `${h.county}, ${h.state}`);
    const byType = spread(h => propertyTypeOf(h.zoning));
    const bySize = spread(h => acreRangeOf(h.acres));

    // Geographic dimensions count more than size. A dimension some property has
    // no record for is left out of the score: "not recorded" is not a place
    // everything is concentrated in.
    const complete = (dist: [string, number][]) => dist.every(([key]) => key !== NOT_RECORDED);
    const notScored: DiversificationAnalysis['notScored'] = [];
    if (!complete(byType)) notScored.push('type');
    if (!complete(bySize)) notScored.push('size');
    const scored = [
      { dist: byState, weight: 0.30 },
      { dist: byCounty, weight: 0.30 },
      { dist: byType, weight: 0.25 },
      { dist: bySize, weight: 0.15 },
    ].filter(d => complete(d.dist));
    // 100 x (1 - HHI): the sum of squared shares, turned round.
    const spreadScore = (dist: [string, number][]) =>
      (1 - dist.reduce((sum, [, v]) => sum + (v / totalValue) ** 2, 0)) * 100;
    const concentrationScore =
      scored.reduce((sum, d) => sum + spreadScore(d.dist) * d.weight, 0) /
      scored.reduce((sum, d) => sum + d.weight, 0);

    const topRisks: string[] = [];
    const flagTop = (dist: [string, number][], over: number, say: (key: string) => string) => {
      const [key, value] = dist[0];
      if (key !== NOT_RECORDED && value / totalValue > over) {
        topRisks.push(`${Math.round((value / totalValue) * 100)}% of the value is in ${say(key)}`);
      }
    };
    flagTop(byState, 0.5, state => state);
    flagTop(byCounty, 0.4, county => `one county (${county})`);
    flagTop(byType, 0.6, type => `one property type (${type})`);
    flagTop(bySize, 0.5, range => `${range} acre properties`);

    const share = (value: number) => ({ value, percentage: (value / totalValue) * 100 });
    return {
      byState: byState.map(([state, v]) => ({ state, ...share(v) })),
      byCounty: byCounty.map(([county, v]) => ({ county, ...share(v) })),
      byPropertyType: byType.map(([type, v]) => ({ type, ...share(v) })),
      byAcreSize: [...bySize]
        .sort((a, b) => ACRE_RANGES.indexOf(a[0]) - ACRE_RANGES.indexOf(b[0]))
        .map(([range, v]) => ({ range, ...share(v) })),
      concentrationScore,
      notScored,
      topRisks,
    };
  }

  /**
   * Get portfolio holdings from database. Only what is recorded: a property
   * carries no growth, cash flow or risk of its own, because nothing here
   * measures them.
   */
  async getPortfolioHoldings(organizationId: number): Promise<PropertyHolding[]> {
    try {
      const props = await db.query.properties.findMany({
        where: and(
          eq(properties.organizationId, organizationId),
          eq(properties.status, 'owned')
        ),
      });

      return props.map(p => {
        const market = known(p.marketValue);
        const paid = known(p.purchasePrice);
        return {
          propertyId: String(p.id),
          address: p.address ?? '',
          county: p.county,
          state: p.state,
          zoning: p.zoning,
          acres: known(p.sizeAcres),
          currentValue: market ?? paid,
          valueSource: market !== null ? 'market_value' : paid !== null ? 'purchase_price' : null,
        };
      });
    } catch (error) {
      logger.error('Failed to get portfolio holdings', error);
      throw error;
    }
  }

  /**
   * Saved simulations that may be shown, newest first, and whether any were
   * held back for having been worked out with the wrong growth.
   */
  async getSimulations(organizationId: number, limit: number = 10) {
    try {
      const runs = await db.query.portfolioSimulations.findMany({
        where: eq(portfolioSimulations.organizationId, organizationId),
        orderBy: [desc(portfolioSimulations.createdAt)],
        limit,
      });
      const simulations = runs.filter(recordsItsGrowthRate);
      return { simulations, hasOldRuns: simulations.length < runs.length };
    } catch (error) {
      logger.error('Failed to get simulations', error);
      throw error;
    }
  }
}

export const portfolioOptimizer = new PortfolioOptimizer();
