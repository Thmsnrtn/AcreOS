/**
 * EPIC Services Routes (EPICs 1–8)
 *
 * New API endpoints wiring the new services to the frontend:
 *   GET  /api/seller-motivation/:leadId — compute motivation score for a lead
 *   POST /api/seller-motivation/score   — score raw input (no DB lookup)
 *   GET  /api/county-opportunity/:state/:county — get opportunity score
 *   GET  /api/title-chain/:dealId       — get title chain for a deal
 *   POST /api/title-chain/analyze       — analyze raw title events
 *   GET  /api/closing-checklist/:dealId — get closing checklist
 *   GET  /api/investor-network/profile  — get trust profile
 *   GET  /api/investor-network/trust-score — get trust score components
 *   POST /api/deals/:id/share           — share deal with network partner
 *   GET  /api/financial/1031-exchanges  — list active 1031 exchanges
 *   POST /api/financial/1031-exchanges  — create new 1031 exchange tracker
 *   GET  /api/financial/deal-pnl/:dealId — P&L for a deal
 *   GET  /api/financial/tax-report      — annual tax report
 *   GET  /api/developer/openapi         — OpenAPI spec
 *   POST /api/developer/api-keys        — generate API key
 */

import { Router, type Request, type Response } from "express";
import { Errors } from "./utils/errors";
import { clock } from "./utils/clock";
import { requireLadderFlag } from "./middleware/featureGate";
import { routeParam } from "./utils/routeParams";
import { z } from "zod";
import { answerWriteFailure } from "./utils/writeFailure";

/*
 * Input schemas for the compute endpoints below (census slice 5).
 *
 * These calculators never validated their bodies, and they mostly do not
 * throw on bad input — they compute through it. Measured before this change:
 * a 1031 request with no closing date answered null deadlines and alert level
 * "green"; an empty deal P&L answered zero profit and zero ROI; an unparseable
 * first-payment date answered a schedule with null due dates. A number made
 * from nothing is fabrication, so each endpoint now refuses a body that does
 * not state what the calculation needs (400 `invalid_fields`, naming the
 * fields), and nothing is defaulted on the caller's behalf: an omitted cost is
 * not a zero cost.
 */

/** A calendar date the caller actually gave: a string Date can parse. */
const givenDate = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), "Not a date")
  .transform((v) => new Date(v));
const amount = z.number().finite().nonnegative();
/** An annual rate as a fraction (0.099 = 9.9%), the unit every calculator here takes. */
const annualRate = z
  .number()
  .finite()
  .min(0)
  .max(1, "An annual rate is a fraction: 0.099 for 9.9%");

// Every signal is optional (the engine scores what it is given); each is
// marked so field by field rather than with .partial(), which the
// patchSchemasDropDefaults population scanner cannot read through.
const sellerMotivationSchema = z
  .object({
    isTaxDelinquent: z.boolean().optional(),
    taxDelinquentYears: amount.optional(),
    taxDelinquentAmount: amount.optional(),
    assessedValue: amount.optional(),
    taxToValueRatio: amount.optional(),
    isOutOfState: z.boolean().optional(),
    ownerState: z.string().length(2).optional(),
    ownershipYears: amount.optional(),
    isInherited: z.boolean().optional(),
    isEstate: z.boolean().optional(),
    isCorporateOwner: z.boolean().optional(),
    isMultipleOwners: z.boolean().optional(),
    isVacantLandOnly: z.boolean().optional(),
    lastSalePrice: amount.optional(),
    estimatedCurrentValue: amount.optional(),
    assessedToMarketRatio: amount.optional(),
    daysOnMarket: amount.optional(),
    priceReductions: amount.optional(),
    listedWithAgent: z.boolean().optional(),
    hasRecentPermit: z.boolean().optional(),
    lastPermitDate: givenDate.optional(),
    hasUtilityConnection: z.boolean().optional(),
    mailingAddressChangedRecently: z.boolean().optional(),
    isInTargetCounty: z.boolean().optional(),
    countyCompetitionLevel: z.enum(["low", "medium", "high"]).optional(),
    nearGrowthCorridor: z.boolean().optional(),
    isUpForTaxSale: z.boolean().optional(),
    hasLiens: z.boolean().optional(),
    hasJudgments: z.boolean().optional(),
    inProbate: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, {
    message: "At least one seller signal is required — a score from no signals is not a score",
  });

const dealPnLSchema = z
  .object({
    purchasePrice: amount,
    closingCostsAtPurchase: amount,
    dueDiligenceCosts: amount,
    mailingCosts: amount,
    travelCosts: amount,
    holdingMonths: amount,
    annualTaxes: amount,
    insuranceCost: amount,
    lienPayoffs: amount,
    salePrice: amount,
    closingCostsAtSale: amount,
    agentCommission: amount,
    marketingCosts: amount,
    loanAmount: amount,
    interestPaid: amount,
    isOwnerFinanced: z.boolean(),
    downPaymentReceived: amount.optional(),
    monthlyPayment: amount.optional(),
    termMonths: z.number().int().positive().max(600).optional(),
    annualInterestRate: annualRate.optional(),
  })
  .superRefine((v, ctx) => {
    if (!v.isOwnerFinanced) return;
    for (const key of ["downPaymentReceived", "monthlyPayment", "termMonths", "annualInterestRate"] as const) {
      if (v[key] === undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: "Required when isOwnerFinanced is true" });
      }
    }
  });

const amortizationSchema = z.object({
  principal: z.number().finite().positive(),
  annualInterestRate: annualRate,
  termMonths: z.number().int().positive().max(600),
  firstPaymentDate: givenDate,
});

/**
 * The payoff fields the two explicit DEFECT-0100 refusals in the handler do
 * not already cover. Validating them here is what keeps the payoff engine's
 * own assertion text ("computePayoffQuote: annualRateBps must be …") from
 * ever being the answer: a request that would trip it is refused first.
 */
const payoffSchema = z
  .object({
    annualInterestRate: annualRate,
    lastPaymentDate: givenDate,
    payoffDate: givenDate,
  })
  // zod 4 runs an object refinement even when a field already failed, so the
  // comparison only judges two dates that both parsed.
  .refine((v) => !(v.payoffDate instanceof Date && v.lastPaymentDate instanceof Date) || v.payoffDate.getTime() >= v.lastPaymentDate.getTime(), {
    path: ["payoffDate"],
    message: "The payoff date cannot be before the date interest was last paid through",
  });

const exchange1031Schema = z.object({
  relinquishedClosingDate: givenDate,
  identifiedProperties: z
    .array(
      z.object({
        address: z.string().min(1),
        county: z.string().min(1),
        state: z.string().min(1),
        acquisitionPriceTarget: amount,
        isUnderContract: z.boolean(),
        isAcquired: z.boolean(),
      }),
    )
    .optional(),
});

const router = Router();

// The investor network is a MARKETPLACE (founder decision 2026-10-20 #4): a
// cross-org surface where orgs find and share deals with one another. It sits
// behind the same expansion-ladder gate as /marketplace — no marketplace
// before ~25 customers — founder bypass kept, no tier bypass, fails closed.
router.use("/investor-network", requireLadderFlag("feature_marketplace"));

function getUser(req: Request) { return req.user; }

// ============================================================================
// EPIC 1+2: Seller Motivation Score
// ============================================================================

router.get("/seller-motivation/:leadId", async (req: Request, res: Response) => {
  try {
    const { db } = await import("./db");
    const { leads } = await import("@shared/schema");
    const { eq, and } = await import("drizzle-orm");
    const org = req.organization;

    const [lead] = await db
      .select()
      .from(leads)
      .where(and(eq(leads.id, parseInt(routeParam(req.params.leadId))), eq(leads.organizationId, org.id)))
      .limit(1);

    if (!lead) return Errors.notFound(res, "Lead");

    // ── REFUSES 2026-08-21. It scored every lead from the same invented vector.
    //
    // `computeSellerMotivationScore` takes eleven signals. A `leads` row can
    // supply TWO of them. Nine were cast through `as any` onto a column that
    // does not exist, and each carried a default that reads like a measurement:
    //
    //   assessedValue          -> "5000"        `assessedValue` is on properties,
    //                                            and leads has no propertyId, so
    //                                            it was never reachable from here
    //   ownershipYears         -> 5
    //   estimatedCurrentValue  -> assessedValue * 1.4  (so: always 7000)
    //   countyCompetitionLevel -> "medium"
    //   taxDelinquentYears     -> 0             not a column of ANY table
    //   taxDelinquentAmount    -> 0                    "
    //   lastSalePrice          -> 0                    "
    //   ownerName              -> undefined            "  (so isInherited and
    //                                            isCorporateOwner were always false)
    //   ownerState             -> undefined            "  (so isOutOfState was
    //                                            ALWAYS false — the out-of-state
    //                                            owner signal, which is one of the
    //                                            strongest motivation indicators in
    //                                            land, could never fire)
    //
    // Only `isTaxDelinquent` varied. So this endpoint returned at most TWO
    // distinct scores across every lead in every organization, and presented
    // each as that lead's motivation. `getOptimalOutreachTiming` was handed
    // `(lead as any).ownerState || lead.state || "TX"` — the same fabricated
    // Texas fallback found in auditOrgUsury the same day.
    //
    // The engine is not the problem and is untouched: given real signals it
    // computes correctly. What was wrong was feeding it invented ones and
    // labelling the output a per-lead score. Refusing names the six signals the
    // schema does not record anywhere, which is the actionable half — this
    // becomes real by adding those columns and populating them from a data
    // provider, not by choosing better defaults.
    const NEVER_RECORDED = [
      "ownerName", "ownerState", "ownershipYears",
      "lastSalePrice", "taxDelinquentYears", "taxDelinquentAmount",
    ];

    res.json({
      leadId: lead.id,
      state: lead.state,
      motivation: null,
      outreachTiming: null,
      available: false,
      reason:
        "Eighty Chains cannot score this lead's seller motivation. The model needs eleven " +
        "signals and this lead record carries one of them (tax-delinquent status). " +
        "The rest are not stored anywhere in Eighty Chains, so any score would be computed " +
        "from placeholder values rather than from anything observed about this owner.",
      signalsAvailable: ["isTaxDelinquent"],
      signalsNotRecorded: NEVER_RECORDED,
      signalsOnAnotherTable: ["assessedValue (properties.assessed_value; a lead has no property link)"],
    });
    return;

  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/seller-motivation/score", async (req: Request, res: Response) => {
  try {
    const { computeSellerMotivationScore } = await import("./services/sellerMotivationEngine");
    const input = sellerMotivationSchema.parse(req.body);
    const result = computeSellerMotivationScore(input, req.organization?.underwritingDefaults?.landDeal);
    res.json(result);
  } catch (err) {
    answerWriteFailure(res, err, "seller-motivation");
  }
});

// Batch rescore leads for an org
router.post("/seller-motivation/rescore-org", async (req: Request, res: Response) => {
  try {
    const engine = await import("./services/sellerMotivationEngine");
    try {
      const result = await engine.rescoreLeadsForOrg(req.organization.id);
      res.json(result);
    } catch (err) {
      // The batch rescorer refuses: it has no property join, so every score it
      // could write is derived from placeholder inputs. 501 — "an endpoint that
      // exists but does not do the thing it names" — is the honest answer, and
      // it is a better one than the `{processed: 0}` this used to return behind
      // a filter that matched nothing. The refusal is recognised by its CLASS
      // and answered with fixed public copy; its message is the engineer-facing
      // explanation (function names, internals) and is never sent. Anything
      // else is a fault: it falls through to the outer catch and answers 500.
      if (err instanceof engine.SellerMotivationRescoreUnavailableError) {
        return Errors.notImplemented(res, engine.SELLER_MOTIVATION_RESCORE_UNAVAILABLE_COPY);
      }
      throw err;
    }
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ============================================================================
// EPIC 6: County Opportunity Score
// ============================================================================

router.get("/county-opportunity/:state/:county", async (req: Request, res: Response) => {
  try {
    const { computeCountyOpportunityScore, detectLeadIndicatorAlerts, generateCountyIntelligenceReport, REQUIRED_SIGNALS } = await import("./services/countyOpportunityScore");
    const { db } = await import("./db");
    const { countyMarkets } = await import("@shared/schema");
    const { eq, and } = await import("drizzle-orm");
    const { getCountyFips } = await import("./services/censusDataService");
    const { getPermitTrend } = await import("./services/openData/countyMarketSignals");
    const state = routeParam(req.params.state);
    const county = routeParam(req.params.county);

    // Fetch county market data
    const [marketData] = await db
      .select()
      .from(countyMarkets)
      .where(and(eq(countyMarkets.state, state.toUpperCase()), eq(countyMarkets.county, county)))
      .limit(1);

    // Ingested Census BPS annual data (county_building_permits) beats the
    // hardcoded default — only used when both trend years actually exist.
    const fips = getCountyFips(state, county);
    const permitTrend = fips ? await getPermitTrend(fips.stateFips, fips.countyFips) : null;

    // Build input from what is ON FILE. Every absent signal is null.
    //
    // This block used to read `marketData?.avgDaysOnMarket || 90`,
    // `monthsOfSupply: 6`, `estimatedInvestorMailingCount: 10`,
    // `distanceToNearestMetroMiles: 80` and four `has…: false` — seventeen of
    // the model's twenty-one signals were literals. For a county with no
    // `county_markets` row that meant a complete "Market Intelligence Report"
    // — "Average days on market: 90", "Sales volume (12 months): 20
    // transactions", an opportunity score and a recommendation to BUY — built
    // entirely out of constants. `parcelIntelligenceFusion.ts` already refused
    // to feed this model placeholders for exactly that reason; this route did
    // the opposite.
    const num = (v: unknown): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = typeof v === "number" ? v : parseFloat(String(v));
      return Number.isFinite(n) ? n : null;
    };
    const input = {
      state: state.toUpperCase(),
      county,
      priceVelocity3Mo: num((marketData as any)?.priceChange3Mo),
      priceVelocity12Mo: num(marketData?.priceChangePercent),
      avgPricePerAcre: num(marketData?.medianPricePerAcre),
      pricePerAcreVs2YrAvg: null,
      // NOT `recentSalesCount / 4`: a twelve-month count divided by four is
      // not a ninety-day count, and nothing on file separates them.
      salesVolume90Days: null,
      salesVolume12Months: num(marketData?.recentSalesCount),
      avgDaysOnMarket: num(marketData?.avgDaysOnMarket),
      domTrend: null, // no prior-period DOM on file, so no trend
      activeListings: null,
      monthsOfSupply: null,
      listingCountTrend: null,
      estimatedInvestorMailingCount: null, // Eighty Chains has never measured this
      recentPriceIncreasePercent: null,
      populationGrowthRate: null,
      permitCountTrend: permitTrend?.trendPercent ?? null, // real Census BPS or nothing
      distanceToNearestMetroMiles: null,
      hasRecentInfrastructureAnnouncement: null, // null = never checked, not "none"
      hasRecentEmployerAnnouncement: null,
      hasLakeOrRiver: null,
      hasNationalForest: null,
      hasRecreationalAmenities: null,
    };

    const score = computeCountyOpportunityScore(input);

    // Background: check for lead indicator alerts
    const alertsPromise = detectLeadIndicatorAlerts(state.toUpperCase(), county);

    // No score means the core market signals are not on file for this county.
    // Say so; do not synthesise a report around the gap.
    if (!score) {
      const alerts = await alertsPromise;
      return res.json({
        county,
        state: state.toUpperCase(),
        score: null,
        alerts,
        report: null,
        marketData: marketData || null,
        unavailable: {
          reason: "no_county_market_data",
          message:
            `Eighty Chains has no market data on file for ${county} County, ${state.toUpperCase()}, ` +
            `so no opportunity score or market intelligence report can be produced for it. ` +
            `This is an absence of data, not a finding about the county.`,
          missingRequired: REQUIRED_SIGNALS.filter(
            (k) => input[k] === null || input[k] === undefined,
          ),
        },
      });
    }

    const report = generateCountyIntelligenceReport(county, state.toUpperCase(), score, {
      // Historical figures come from the row or not at all — the old defaults
      // ("950" * 0.95, "1000", count - 3) manufactured a year-over-year trend
      // for a county with no history on file.
      avgPricePerAcre12MoAgo: null,
      avgPricePerAcreNow: num(marketData?.medianPricePerAcre),
      salesVolume12MoAgo: null,
      salesVolumeNow: num(marketData?.recentSalesCount),
      domNow: num(marketData?.avgDaysOnMarket),
    });

    const alerts = await alertsPromise;

    res.json({ county, state: state.toUpperCase(), score, alerts, report, marketData: marketData || null });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ============================================================================
// EPIC 4: Title Chain & Closing
// ============================================================================

router.post("/title-chain/analyze", async (req: Request, res: Response) => {
  try {
    const { analyzeChainOfTitle, parseScheduleBException, getClosingChecklistReference } = await import("./services/titleChainService");
    const { events, scheduleBText, dealType = "cash", isRemote = true } = req.body;

    const titleChain = analyzeChainOfTitle(events || []);
    const scheduleBExceptions = scheduleBText ? parseScheduleBException(scheduleBText) : [];
    const closingChecklist = getClosingChecklistReference(dealType, true, isRemote);

    res.json({ titleChain, scheduleBExceptions, closingChecklist });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/closing-checklist/:dealId", async (req: Request, res: Response) => {
  try {
    const { getClosingChecklistReference } = await import("./services/titleChainService");
    const { db } = await import("./db");
    const { deals } = await import("@shared/schema");
    const { eq, and } = await import("drizzle-orm");
    const org = req.organization;

    const [deal] = await db
      .select()
      .from(deals)
      .where(and(eq(deals.id, parseInt(routeParam(req.params.dealId))), eq(deals.organizationId, org.id)))
      .limit(1);

    if (!deal) return Errors.notFound(res, "Deal");

    const dealType = (deal as any).dealType || "cash";
    const checklist = getClosingChecklistReference(dealType, true, true);
    res.json({ dealId: deal.id, checklist });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ============================================================================
// EPIC 5: Investor Network
// ============================================================================

router.get("/investor-network/trust-score", async (req: Request, res: Response) => {
  try {
    const { computeInvestorTrustScore, computeInvestorBadges } = await import("./services/investorNetworkService");
    const org = req.organization;

    const trustScore = await computeInvestorTrustScore(org.id);
    const badges = computeInvestorBadges({
      verifiedDeals: Math.floor(trustScore.dealVolumeScore / 10),
      verifiedVolume: Math.floor(trustScore.dealValueScore * 5000),
      responseRate: 85,
      fulfillmentRate: 90,
      memberMonths: Math.floor(trustScore.tenureScore / 5),
      hasCompletedProfile: trustScore.verificationScore > 50,
      activeStates: 2,
    });

    res.json({ organizationId: org.id, trustScore, badges });
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/investor-network/share-deal", async (req: Request, res: Response) => {
  try {
    const { shareDealWithPartner, DealShareUnavailableError } = await import("./services/investorNetworkService");
    const org = req.organization;
    const { toOrganizationId, dealSummary, referralFeeAmount, notes } = req.body;

    try {
      await shareDealWithPartner({
        fromOrganizationId: org.id,
        toOrganizationId,
        dealSummary,
        referralFeeAmount,
        notes,
      });
    } catch (err) {
      // Honest refusal: 501 NOT_IMPLEMENTED, never a success-shaped 200.
      if (err instanceof DealShareUnavailableError) return Errors.notImplemented(res, err.message);
      throw err;
    }
    // shareDealWithPartner never resolves (it refuses); nothing was shared.
    Errors.internal(res, new Error("shareDealWithPartner resolved unexpectedly"));
  } catch (err) {
    // Only the honest refusal above answers from a thrown error; anything
    // else that reaches here (the module load, a fault in the service) is a
    // server fault. The body is not validated: this endpoint shares nothing
    // whatever it is sent, so a schema would only change which refusal the
    // caller gets.
    Errors.internal(res, err);
  }
});

// ============================================================================
// EPIC 7: Financial OS
// ============================================================================

router.post("/financial/deal-pnl", async (req: Request, res: Response) => {
  try {
    const { calculateDealPnL } = await import("./services/financialOSService");
    const input = dealPnLSchema.parse(req.body);
    const result = calculateDealPnL(input);
    res.json(result);
  } catch (err) {
    answerWriteFailure(res, err, "deal P&L");
  }
});

router.get("/financial/tax-report/:year", async (req: Request, res: Response) => {
  try {
    const { generateTaxReport } = await import("./services/financialOSService");
    const org = req.organization;
    const year = parseInt(routeParam(req.params.year)) || clock.now().getFullYear() - 1;
    const report = await generateTaxReport(org.id, year);
    res.json(report);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.post("/financial/note-amortization", async (req: Request, res: Response) => {
  try {
    const { generateAmortizationSchedule } = await import("./services/financialOSService");
    const input = amortizationSchema.parse(req.body);
    const schedule = generateAmortizationSchedule(input);
    res.json({ schedule, paymentCount: schedule.length });
  } catch (err) {
    answerWriteFailure(res, err, "amortization");
  }
});

router.post("/financial/note-payoff", async (req: Request, res: Response) => {
  try {
    const { calculateNotePayoff } = await import("./services/financialOSService");
    // DEFECT-0100: a payoff needs the LIVE balance and the date interest was
    // last paid through. This used to fall back to `originalPrincipal` as the
    // "live balance" (every payment made ignored — an overstated payoff) and
    // to `firstPaymentDate` as the accrual start. Neither is a stand-in for
    // the other; a request without them is refused.
    const body = req.body || {};
    const currentBalanceCents = typeof body.currentBalanceCents === "number"
      ? body.currentBalanceCents
      : body.currentBalance != null
        ? Math.round(Number(body.currentBalance) * 100)
        : null;
    if (currentBalanceCents === null || !Number.isInteger(currentBalanceCents) || currentBalanceCents < 0) {
      return Errors.badRequest(res, "currentBalanceCents (or currentBalance) is required — the original principal is not the payoff balance");
    }
    if (!body.lastPaymentDate) {
      return Errors.badRequest(res, "lastPaymentDate is required — the date interest was last paid through");
    }
    const { annualInterestRate, lastPaymentDate, payoffDate } = payoffSchema.parse(body);
    const result = calculateNotePayoff({
      currentBalanceCents,
      annualInterestRate,
      lastPaymentDate,
      payoffDate,
    });
    res.json(result);
  } catch (err) {
    answerWriteFailure(res, err, "payoff");
  }
});

router.post("/financial/1031-status", async (req: Request, res: Response) => {
  try {
    const { computeExchange1031Status } = await import("./services/financialOSService");
    const input = exchange1031Schema.parse(req.body);
    const result = computeExchange1031Status(input);
    res.json(result);
  } catch (err) {
    answerWriteFailure(res, err, "1031 exchange");
  }
});

// ============================================================================
// EPIC 8: Developer API — REMOVED 2026-08-15 (founder ruling, picker)
// ----------------------------------------------------------------------------
// Three endpoints lived here and all three are gone:
//
//   GET  /developer/openapi          served a document titled "Eighty Chains Public API"
//   POST /developer/api-keys         minted an `acr_…` secret for any authenticated
//                                    customer and returned it once
//   GET  /developer/widget-embed/:t  handed out `pub_<orgId>_<base64(orgId)>` as a
//                                    "publicApiKey" — the org id encoded, not a secret
//
// TWO REASONS, and the second is the one that made this urgent.
//
// 1. A STANDING DECISION ENFORCED IN ONE PLACE AND DEFEATED IN ANOTHER.
//    CLAUDE.md's expansion ladder says "no public API before ~50 customers", and
//    routes-api-keys.ts is kept DELIBERATELY DORMANT because of it — the
//    reachability ratchet's own note records that as the reason its
//    unregisteredRoutes baseline sits at 1. Meanwhile this router is mounted at
//    /api behind plain isAuthenticated, so any customer could mint a key and
//    fetch the spec. The careful decision was made once and bypassed here.
//
// 2. THE KEYS WERE INERT, AND THE RESPONSE SAID OTHERWISE. `POST` returned the
//    plaintext with `warning: "Store this key securely. It will not be shown
//    again."` — and NOTHING verified it. The only consumer of
//    organizationIntegrations keys is mcp-server.ts, which matches
//    provider = 'mcp_api_key'; this wrote provider = 'api_key'. The rate limiter
//    written for it (createApiKeyRateLimit, "public developer API") has zero
//    importers. A customer who integrated against this got nothing, forever,
//    after being told to store the key securely. That is placeholder data
//    presented as real, which the DO-NOT-DO list forbids outright.
//
// services/developerApiService.ts is KEPT, not deleted: when the ladder trigger
// fires, the OpenAPI spec and the key-minting helper are the starting point, and
// the thing that was wrong was mounting them early rather than writing them.
// Wiring it then means building the verifier that never existed.
// See docs/company/deletion-ledger.md (2026-08-15) and the apiKeyAuthority test.
// ============================================================================

export default router;
