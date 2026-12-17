/**
 * What a deal's close (or cancel) records — on EVERY path that reaches it.
 *
 * DEFECT-0244: these effects ran in `PUT /api/deals/:id` only. A deal closed
 * by advance-stage, a bulk move, the undo, a workflow, Pax or title closing
 * changed `deals.status` without them, so the sale was never contributed and
 * the outcome never labelled. They now run from the deal repository's
 * transition hook (`recordDealTransitionEvidence`), which every status write
 * passes (pinned by dealTransitionEvidenceEverywhere.test.ts), and from
 * nowhere else (pinned by dealCloseRecordedOnEveryPath.test.ts).
 *
 * Entering `closed` (closed_won):
 *  - the deal_outcome training snapshot;
 *  - for a disposition with a price, the AVM-vs-actual pairing (an
 *    acquisition's price is what the investor paid, not what land is worth);
 *  - the lead_conversion pairing on the property's seller;
 *  - the SALE, only when `closedSaleEvidence` admits it (a real cash
 *    disposition with acreage, county and price; not sample data, not
 *    seller-financed): the valuation training row, keyed by the deal's
 *    anonymous dealKey so a re-close is not a second sale, and the opt-in
 *    market-network contribution, which dedupes on the same key.
 * Also on entering `closed` (the DEFECT-0244 residue, PUT-only until it moved
 * here): the lead-scoring conversion on the property's seller, the
 * `first_deal_closed` activation event (deduped per org by the activation
 * table), the `deal_won` outcome-telemetry row, the pattern-cloning
 * fingerprint, and the referral share moment. The team webhook
 * (`deal_closed`) moved here last, on the founder's 2026-12-11 ruling: it
 * fires on EVERY close, bulk included, not only the PUT route's.
 * Entering `cancelled` (closed_lost): the deal_outcome snapshot and the
 * lead_conversion pairing as "dismissed".
 * Both feed the LCS calibration loop (`onDealClosed`): won for closed, lost
 * for cancelled. (The route's copy also mapped a status "dead" to lost; deals
 * have no such status — DEAL_STATUS_TRANSITIONS ends at closed and
 * cancelled — so that branch was unreachable and is not carried here.)
 *
 * Every read is scoped to the deal's own organization. Fire-and-forget: a
 * failure is logged and never reaches the status write.
 */
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { deals, outcomeTelemetry, properties } from "@shared/schema";
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";

export type DealCloseOutcome = "closed_won" | "closed_lost";

/** The status a deal must still hold for its outcome to be recorded. */
const STATUS_FOR: Record<DealCloseOutcome, string> = { closed_won: "closed", closed_lost: "cancelled" };

async function recordDealCloseEvidence(orgId: number, dealId: number, outcome: DealCloseOutcome): Promise<void> {
  const [deal] = await db
    .select({
      id: deals.id,
      status: deals.status,
      type: deals.type,
      propertyId: deals.propertyId,
      acceptedAmount: deals.acceptedAmount,
      offerAmount: deals.offerAmount,
      analysisResults: deals.analysisResults,
      createdAt: deals.createdAt,
    })
    .from(deals)
    .where(and(eq(deals.id, dealId), eq(deals.organizationId, orgId)))
    .limit(1);
  // Reopened (or moved on) before this ran: the transition this would label
  // no longer holds, so record nothing rather than a stale outcome.
  if (!deal || deal.status !== STATUS_FOR[outcome]) return;

  const won = outcome === "closed_won";
  const swallowed = (what: string) => (err: unknown) =>
    logger.warn(`[deal-close] ${what} failed (swallowed)`, {
      metadata: { dealId: deal.id, outcome, error: err instanceof Error ? err.message : String(err) },
    });

  // Outcome loop (S2c): a close or a cancel labels the LCS calibration set.
  void import("./outcomeCalibrationLoop")
    .then(({ onDealClosed }) => onDealClosed(orgId, deal.id, won ? "won" : "lost"))
    .catch(swallowed("calibration"));

  const acceptedAmount = deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : null;
  const offerAmount = deal.offerAmount ? parseFloat(String(deal.offerAmount)) : null;
  const now = clock.now();
  const { recordSnapshotAsync, pairOutcomeAsync } = await import("./mlSnapshots");

  recordSnapshotAsync({
    snapshotType: "deal_outcome",
    subjectType: "deal",
    subjectId: String(deal.id),
    orgId,
    // The decision was made when the deal entered the pipeline; createdAt is
    // the closest recorded proxy, and it keeps a re-close idempotent.
    decisionAt: deal.createdAt ? new Date(deal.createdAt) : now,
    outcomeAt: now,
    features: {
      dealType: deal.type,
      propertyId: deal.propertyId,
      offerAmount,
      analysisResults: deal.analysisResults ?? null,
      sequenceId: null,
    },
    labels: { outcome, acceptedAmount, status: deal.status },
  });

  const property = deal.propertyId
    ? (
        await db
          .select({
            id: properties.id,
            sellerId: properties.sellerId,
            zip: properties.zip,
            latitude: properties.latitude,
            longitude: properties.longitude,
            zoning: properties.zoning,
            roadAccess: properties.roadAccess,
            terrain: properties.terrain,
          })
          .from(properties)
          .where(and(eq(properties.id, deal.propertyId), eq(properties.organizationId, orgId)))
          .limit(1)
      )[0] ?? null
    : null;

  if (property?.sellerId) {
    pairOutcomeAsync({
      snapshotType: "lead_conversion",
      subjectType: "lead",
      subjectId: String(property.sellerId),
      outcomeLabels: { outcome: won ? "converted" : "dismissed", dealId: deal.id, acceptedAmount },
      outcomeAt: now,
    });
  }

  if (!won) return;

  // The lead-scoring feedback loop: the seller converted.
  if (property?.sellerId) {
    const sellerId = property.sellerId;
    void import("./leadScoring")
      .then(({ leadScoringService }) =>
        leadScoringService.recordConversion(sellerId, orgId, "deal_closed", {
          dealValue: acceptedAmount ?? undefined,
          profitMargin: deal.analysisResults?.netProfit,
        }),
      )
      .catch(swallowed("lead-scoring conversion"));
  }
  // Activation: the first closed deal (deduped per org by the activation table).
  void import("./activation")
    .then(({ recordActivationEventAsync }) =>
      recordActivationEventAsync({
        orgId,
        userId: null,
        eventName: "first_deal_closed",
        eventValue: { dealId: deal.id, acceptedAmount: deal.acceptedAmount },
      }),
    )
    .catch(swallowed("first_deal_closed"));
  // Outcome telemetry for the feedback loop.
  db.insert(outcomeTelemetry)
    .values({
      organizationId: orgId,
      outcomeType: "deal_won",
      outcome: {
        success: true,
        value: acceptedAmount ?? undefined,
        details: { dealType: deal.type, stage: deal.status },
      },
      contributingFactors: {
        offerAmount: offerAmount ?? undefined,
        sequenceUsed: undefined, // deals has no sequenceId column
        marketConditions: deal.analysisResults ?? undefined,
      },
      relatedDealId: deal.id,
      relatedPropertyId: deal.propertyId ?? undefined,
    })
    .catch(swallowed("deal_won telemetry"));
  // The pattern-cloning fingerprint (it re-reads the deal under the org and
  // records nothing unless it is still closed).
  void import("./dealPatternCloning")
    .then(({ dealPatternCloningService }) => dealPatternCloningService.recordPatternFromClosedDeal(orgId, deal.id))
    .catch(swallowed("pattern fingerprint"));
  // Referral: a won deal is the natural share moment (logged; it no longer rewards).
  void import("./referralReward")
    .then(({ recordReferralShareMoment }) => recordReferralShareMoment(orgId))
    .catch(swallowed("referral share moment"));
  // Team webhook: the org's own Slack/Teams hears the close (Phase 5 §5
  // Part D). Moved here on the founder's 2026-12-11 ruling — it fires on
  // EVERY close, bulk included, not only the PUT route's.
  void import("./teamWebhookDispatcher")
    .then(({ dispatchTeamEvent }) =>
      dispatchTeamEvent(orgId, "deal_closed", {
        title: "Deal closed",
        body: `Deal #${deal.id} closed${deal.acceptedAmount ? ` at $${Number(deal.acceptedAmount).toLocaleString()}` : ""}.`,
        context: {
          dealId: deal.id,
          acceptedAmount: deal.acceptedAmount,
          dealType: deal.type,
        },
      }),
    )
    .catch(swallowed("team webhook"));

  // Only a DISPOSITION's accepted amount is a sale price (audit of e3debe0).
  if (deal.propertyId && acceptedAmount && deal.type === "disposition") {
    pairOutcomeAsync({
      snapshotType: "avm_vs_actual",
      subjectType: "property",
      subjectId: String(deal.propertyId),
      outcomeLabels: { actualSalePrice: acceptedAmount, dealId: deal.id },
      outcomeAt: now,
    });
  }

  const { closedSaleEvidence, contributeClosedDealToNetwork, retractClosedSale } = await import("./marketNetworkContributor");
  const sale = await closedSaleEvidence(deal.id, orgId);
  if (!sale.ok) {
    logger.info("[deal-close] not recorded as a sale comp", { dealId: deal.id, reason: sale.reason });
    return;
  }
  const { acreOSValuation } = await import("./acreOSValuation");
  await acreOSValuation.recordTransactionForTraining(
    String(orgId),
    {
      propertyId: String(sale.propertyId),
      salePrice: sale.price,
      saleDate: sale.closingDate ?? now,
      acres: sale.acres,
      pricePerAcre: sale.price / sale.acres,
      location: {
        state: sale.state,
        county: sale.county,
        zipCode: property?.zip ?? "",
        latitude: property?.latitude != null ? Number(property.latitude) : 0,
        longitude: property?.longitude != null ? Number(property.longitude) : 0,
      },
      characteristics: {
        zoning: property?.zoning ?? undefined,
        roadAccess: property?.roadAccess ?? undefined,
        topography: property?.terrain ?? undefined,
      },
      // No marketConditions: nothing here measured them, and zeros would read as facts.
    },
    // An operator-entered close is not a recorded deed price.
    "medium",
    { dedupeKey: `deal:${sale.dealKey}` },
  );
  // The sale was judged BEFORE it was written. A Close & Carry that committed
  // its note in between ran its retraction against nothing — the row did not
  // exist yet — and this insert then left a seller-financed deal recorded as
  // a cash sale (DEFECT-0258 (1)). The same holds for a reopen in between.
  // So judge it again now that the row exists: anything that commits before
  // this read is seen here, and anything that commits after it runs its own
  // retraction against the row already written.
  const still = await closedSaleEvidence(deal.id, orgId);
  if (!still.ok) {
    // Both halves (DEFECT-0235): nothing was contributed on this pass, but a
    // contribution from an earlier close of this deal must not outlive it.
    await retractClosedSale(orgId, deal.id);
    logger.info("[deal-close] sale retracted: it stopped qualifying while it was recorded", {
      dealId: deal.id,
      reason: still.reason,
    });
    return;
  }
  // Opt-in, and deduped on the same dealKey (marketNetworkContributor).
  await contributeClosedDealToNetwork(deal.id, orgId);
}

/** Fire-and-forget form for the repository's transition hook. */
export function recordDealCloseEvidenceAsync(orgId: number, dealId: number, outcome: DealCloseOutcome): void {
  recordDealCloseEvidence(orgId, dealId, outcome).catch((err) =>
    logger.warn("[deal-close] close evidence failed (swallowed)", {
      metadata: { dealId, outcome, error: err instanceof Error ? err.message : String(err) },
    }),
  );
}
