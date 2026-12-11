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
 * Entering `cancelled` (closed_lost): the deal_outcome snapshot and the
 * lead_conversion pairing as "dismissed".
 *
 * Every read is scoped to the deal's own organization. Fire-and-forget: a
 * failure is logged and never reaches the status write.
 */
import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { deals, properties } from "@shared/schema";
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

  const { closedSaleEvidence, contributeClosedDealToNetwork } = await import("./marketNetworkContributor");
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
