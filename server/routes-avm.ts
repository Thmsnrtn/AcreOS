import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { Errors } from './utils/errors';
import { answerWriteFailure } from './utils/writeFailure';
import { acreOSValuation } from './services/acreOSValuation';
import { db } from './db';
import { properties } from '../shared/schema';
import { eq, and } from 'drizzle-orm';
import { cacheResponse } from './middleware/responseCache';
import { handleLandStatusError } from './utils/landStatus';
import { poolDebit, refundPoolDebit, poolRefusalDetails } from './services/creditPool';
import type { AuthenticatedRequest } from './types/request';
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

const router = Router();

// The two routes that take a body used to hand it to the valuation service
// unread. A malformed one failed deep inside it — `location` missing threw a
// TypeError reading `.state`, and `saleDate` (a string, which is all JSON can
// carry) threw on `.toISOString()` for EVERY record-transaction call — and the
// route echoed the runtime's text back as a 400. The body is now parsed here,
// before any credit is debited, and a schema failure is answered field by
// field (`answerWriteFailure`).
const characteristicsSchema = z.object({
  zoning: z.string().optional(),
  waterRights: z.boolean().optional(),
  utilities: z.array(z.string()).optional(),
  roadAccess: z.string().optional(),
  topography: z.string().optional(),
  soilType: z.string().optional(),
  floodZone: z.string().optional(),
});

const locationSchema = z.object({
  state: z.string().trim().min(1),
  county: z.string().trim().min(1),
  zipCode: z.string().default(''),
  latitude: z.number().default(0),
  longitude: z.number().default(0),
});

const valuationRequestSchema = z.object({
  propertyId: z.union([z.string().trim().min(1), z.number().int().positive()]).transform(String),
  // Price per acre divides by it.
  acres: z.number().positive(),
  location: locationSchema,
  characteristics: characteristicsSchema.default({}),
});

const recordTransactionSchema = z.object({
  propertyId: z.union([z.string().trim().min(1), z.number().int().positive()]).transform(String),
  salePrice: z.number().positive(),
  // A string only: z.coerce.date() alone would read `null` as 1970-01-01.
  saleDate: z.string().trim().min(1).pipe(z.coerce.date()),
  acres: z.number().positive(),
  pricePerAcre: z.number().positive(),
  location: locationSchema,
  characteristics: characteristicsSchema.default({}),
  marketConditions: z
    .object({
      quarterlyInterestRate: z.number(),
      localUnemploymentRate: z.number(),
      populationGrowth: z.number(),
      nearbyDevelopment: z.boolean(),
    })
    .optional(),
});

// Lens 3 (Pricing Coherence): AVM runs an LLM-assisted valuation pipeline
// (county-comp pull → Sonnet synthesis). We bill it as one `ai_turn_avg`
// per run. The two POSTs below both fire one debit; cache hits on
// `getValuationHistory` are read-only and free.

// =====================
// GENERATE VALUATION
// =====================

router.post('/generate', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = req.organization;
    const body = valuationRequestSchema.parse(req.body);
    const debitKey = `avm:generate:${org.id}:${clock.nowMs()}:${Math.random().toString(36).slice(2, 10)}`;
    const debit = await poolDebit({
      organizationId: org.id,
      action: 'ai_turn_avg',
      units: 1,
      externalEventId: debitKey,
      notes: 'AVM valuation (custom request)',
      isFounder: req.isFounder,
    });

      // Tier 1I — pool refusals are surfaced, never swallowed.
      if (!debit.allowed) {
        return Errors.limitExceeded(res, poolRefusalDetails("ai_turn_avg", debit));
      }

    let valuation;
    try {
      valuation = await acreOSValuation.generateValuation(org.id.toString(), body);
    } catch (err) {
      if (debit.debitedCents > 0) {
        await refundPoolDebit({
          organizationId: org.id,
          originalEventId: debitKey,
          amountCents: debit.debitedCents,
          reason: 'AVM generation failed',
        });
      }
      throw err;
    }

    // W3.1 — an honest refusal is not a billable valuation.
    if (valuation.status === 'insufficient_data' && debit.debitedCents > 0) {
      await refundPoolDebit({
        organizationId: org.id,
        originalEventId: debitKey,
        amountCents: debit.debitedCents,
        reason: 'AVM refused — insufficient data',
      });
    }

    res.json({
      valuation,
      creditPool: {
        debitedCents: valuation.status === 'insufficient_data' ? 0 : debit.debitedCents,
        remaining: debit.remaining,
        poolMonthly: debit.poolMonthly,
      },
    });
  } catch (error) {
    if (handleLandStatusError(res, error)) return;
    answerWriteFailure(res, error, 'valuation');
  }
});

// Generate valuation by property ID (pulls property details from DB)
router.post('/property/:propertyId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId), 10);
    if (Number.isNaN(propertyId)) {
      return Errors.badRequest(res, 'Invalid property id');
    }
    const [property] = await db
      .select()
      .from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.organizationId, org.id)));

    if (!property) {
      return Errors.notFound(res, 'Property');
    }

    const enrichment = property.enrichmentData as
      | { hazards?: { floodZone?: string } | null }
      | null;
    const utilities = property.utilities
      ? Object.entries(property.utilities)
          .filter(([, v]) => v === true)
          .map(([k]) => k)
      : undefined;

    const request = {
      propertyId: property.id.toString(),
      acres: property.sizeAcres ? parseFloat(property.sizeAcres) : 0,
      location: {
        state: property.state || '',
        county: property.county || '',
        zipCode: property.zip || '',
        latitude: property.latitude ? parseFloat(property.latitude) : 0,
        longitude: property.longitude ? parseFloat(property.longitude) : 0,
      },
      characteristics: {
        zoning: property.zoning || undefined,
        waterRights: property.utilities?.water || undefined,
        utilities,
        roadAccess: property.roadAccess || undefined,
        topography: property.terrain || undefined,
        floodZone: enrichment?.hazards?.floodZone || undefined,
      },
    };

    const debitKey = `avm:property:${org.id}:${property.id}:${clock.nowMs()}`;
    const debit = await poolDebit({
      organizationId: org.id,
      action: 'ai_turn_avg',
      units: 1,
      externalEventId: debitKey,
      notes: `AVM valuation for property ${property.id}`,
      isFounder: req.isFounder,
    });

      // Tier 1I — pool refusals are surfaced, never swallowed.
      if (!debit.allowed) {
        return Errors.limitExceeded(res, poolRefusalDetails("ai_turn_avg", debit));
      }

    let valuation;
    try {
      valuation = await acreOSValuation.generateValuation(org.id.toString(), request);
    } catch (err) {
      if (debit.debitedCents > 0) {
        await refundPoolDebit({
          organizationId: org.id,
          originalEventId: debitKey,
          amountCents: debit.debitedCents,
          reason: 'AVM generation failed',
        });
      }
      throw err;
    }

    // W3.1 — an honest refusal is not a billable valuation.
    if (valuation.status === 'insufficient_data' && debit.debitedCents > 0) {
      await refundPoolDebit({
        organizationId: org.id,
        originalEventId: debitKey,
        amountCents: debit.debitedCents,
        reason: 'AVM refused — insufficient data',
      });
    }

    res.json({
      valuation,
      property,
      creditPool: {
        debitedCents: valuation.status === 'insufficient_data' ? 0 : debit.debitedCents,
        remaining: debit.remaining,
        poolMonthly: debit.poolMonthly,
      },
    });
  } catch (error) {
    if (handleLandStatusError(res, error)) return;
    answerWriteFailure(res, error, 'valuation');
  }
});

// =====================
// VALUATION HISTORY
// =====================

// W3.1(b): honest labels for every stored model version. The client renders
// `methodology` verbatim — the AI-guess path must read as an AI estimate,
// and pre-honesty baseline rows must not masquerade as modeled values.
const METHODOLOGY_LABELS: Record<string, string> = {
  hybrid_comps_ml: 'Eighty Chains Valuation Model (comparable sales + market adjustments)',
  gbm_model: 'Eighty Chains trained model estimate (no local comparables)',
  ai_market_estimate: 'AI estimate (no local comparables) — an educated guess by a language model, not a comps-based value',
  // Wave V3 (founder ruling #11): residential orgs' valuations come from the
  // residentialComps seam → ATTOM AVM. Label them as ATTOM's estimate — they
  // must never masquerade as the Eighty Chains land model.
  attom_avm: 'ATTOM AVM (residential) — automated valuation by ATTOM Data, not the Eighty Chains land model',
  regional_baseline: 'Legacy flat-rate estimate (recorded before the honesty patch — treat with caution)',
  baseline: 'Legacy flat-rate estimate (recorded before the honesty patch — treat with caution)',
};

/** Stored model versions that are not a modeled value (see GET /:propertyId). */
const NOT_SERVABLE_AS_LATEST = new Set(['ai_market_estimate', 'regional_baseline', 'baseline']);

router.get('/history/:propertyId', cacheResponse(300), async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const rows = await acreOSValuation.getValuationHistory(
      org.id.toString(),
      routeParam(req.params.propertyId)
    );

    // Raw valuation_predictions rows don't match the client's render shape
    // (predictedValue vs estimatedValue, valueRange vs confidenceInterval),
    // so the estimate card silently rendered blanks on reload. Map here,
    // computing price/acre from the property's recorded acreage.
    const propertyIdNum = parseInt(routeParam(req.params.propertyId), 10);
    let acres: number | null = null;
    if (Number.isFinite(propertyIdNum)) {
      const [prop] = await db
        .select({ sizeAcres: properties.sizeAcres })
        .from(properties)
        .where(and(eq(properties.id, propertyIdNum), eq(properties.organizationId, org.id)));
      acres = prop?.sizeAcres ? parseFloat(prop.sizeAcres) : null;
    }

    const history = rows.map((r: any) => {
      const estimatedValue = Number(r.predictedValue) || 0;
      const valueRange = (r.valueRange ?? {}) as { low?: number; high?: number };
      return {
        ...r,
        estimatedValue,
        pricePerAcre: acres && acres > 0 ? Math.round(estimatedValue / acres) : 0,
        confidence: Number(r.confidenceScore) || 0,
        confidenceInterval: {
          low: valueRange.low ?? estimatedValue,
          high: valueRange.high ?? estimatedValue,
        },
        methodology: METHODOLOGY_LABELS[r.modelVersion] ?? r.modelVersion,
        comparables: [],
        marketAdjustments: [],
        comparableCount: r.comparableCount ?? 0,
      };
    });

    res.json({ history });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// MODEL STATISTICS
// =====================

router.get('/stats', cacheResponse(600), async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const stats = await acreOSValuation.getTrainingDataStats(org.id.toString());
    res.json({ stats });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// TRAINING DATA
// =====================

router.post('/record-transaction', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const transaction = recordTransactionSchema.parse(req.body);
    await acreOSValuation.recordTransactionForTraining(org.id.toString(), transaction);
    res.json({ success: true });
  } catch (error) {
    answerWriteFailure(res, error, 'transaction');
  }
});

// =====================
// LATEST STORED VALUATION (free read)
// =====================

// The Map pin-tap intelligence panel reads `GET /api/avm/:id` for the latest
// STORED valuation ({ valuation } — the shape deriveIntel in
// client/src/pages/maps-intel.ts consumes). This is a free read of what a
// prior paid run produced — it never generates, never debits the pool, and
// never invents a value: no stored valuation → { valuation: null }, and the
// panel renders its honest "Not yet pulled · Check now" state.
//
// Registered AFTER /history/:propertyId and /stats so those literal GETs
// always match first (Express matches in registration order); non-numeric
// ids 404 in the handler (Express 5 dropped :param(regex) constraints).
router.get('/:propertyId', cacheResponse(300), async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyIdParam = routeParam(req.params.propertyId);
    if (!/^\d+$/.test(propertyIdParam)) {
      return Errors.notFound(res, 'Property');
    }
    const propertyId = parseInt(propertyIdParam, 10);

    const [prop] = await db
      .select({ sizeAcres: properties.sizeAcres })
      .from(properties)
      .where(and(eq(properties.id, propertyId), eq(properties.organizationId, org.id)));
    if (!prop) {
      return Errors.notFound(res, 'Property');
    }

    const rows = await acreOSValuation.getValuationHistory(
      org.id.toString(),
      routeParam(req.params.propertyId)
    );
    // Legacy rows from the deleted LLM $/acre rung and the pre-honesty flat
    // baseline are not modeled values; this chip would label them "Eighty Chains
    // valuation model · modeled". Skip them — the history view still shows
    // them under their honest METHODOLOGY_LABELS.
    const latest = (rows as Array<{ modelVersion?: string }>).find(
      (r) => !NOT_SERVABLE_AS_LATEST.has(r.modelVersion ?? ''),
    ) as
      | { predictedValue?: unknown; confidenceScore?: unknown; createdAt?: unknown; modelVersion?: string }
      | undefined;
    if (!latest || !Number(latest.predictedValue)) {
      return res.json({ valuation: null });
    }

    const acres = prop.sizeAcres ? parseFloat(prop.sizeAcres) : null;
    const estimatedValue = Number(latest.predictedValue);
    // Wave V3: attom_avm rows are ATTOM's residential estimate, not our
    // model — the pin-tap chip must say so (source + classification).
    const isAttomAvm = latest.modelVersion === 'attom_avm';
    res.json({
      valuation: {
        estimatedValue,
        confidence: Number(latest.confidenceScore) || undefined,
        pricePerAcre: acres && acres > 0 ? Math.round(estimatedValue / acres) : undefined,
        source: isAttomAvm ? 'ATTOM AVM (residential)' : 'Eighty Chains valuation model',
        sourceAsOf: latest.createdAt ?? undefined,
        classification: isAttomAvm ? 'estimate' : 'modeled',
      },
    });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// BULK VALUATIONS
// =====================

// Values the org's OWN properties (synchronously) and reports exactly what
// happened. It takes no file: the request body is ignored. The client used
// to upload a CSV here that this route never read, and was told valuation had
// "started" for the CSV's rows.
router.post('/bulk', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const counts = await acreOSValuation.generateBulkValuations(org.id.toString());
    res.json({
      success: true,
      ...counts,
      message:
        `Valued ${counts.valuated} of ${counts.total} properties you own. ` +
        `${counts.refused} refused (not enough comparable sales), ` +
        `${counts.skipped} skipped (missing acreage/state/county or not fee-simple), ` +
        `${counts.failed} failed.`,
    });
  } catch (error) {
    // Per-property failures are counted inside the run; what reaches here is
    // the read of the org's properties failing — a server fault, not the
    // request's.
    if (handleLandStatusError(res, error)) return;
    Errors.internal(res, error);
  }
});

export default router;
