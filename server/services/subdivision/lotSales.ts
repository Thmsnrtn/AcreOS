/**
 * What a lot sold for, what it cost and what it made: one rule for the
 * Subdivision tab and the Finance door.
 *
 * The lot's own property row says whether it sold and for how much, because
 * that is where customers record it (the property edit dialog, PATCH
 * /api/lots/:childId). Both screens used to read only the realized columns of
 * lot_basis_allocations, whose one writer (POST /api/lots/:childId/realize-cogs)
 * no screen calls, so a customer's lot sales never showed.
 *
 * That route writes the same price onto the property, so a figure it stored is
 * used where the property has none; a price changed on the property afterwards
 * is the customer's correction and wins.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { lotBasisAllocations, properties, subdivisionPlans } from "@shared/schema";
import { realizeCogs } from "@shared/subdivision/basisAllocation";
import { liveProperty } from "../../storage/liveBook";
import { realProperty } from "../onboarding/sampleFilters";

/** A sold lot. A null figure is one nobody recorded, never $0. */
export interface LotSale {
  priceCents: number | null;
  costCents: number | null;
  gainCents: number | null;
}

type LotRow = Pick<typeof properties.$inferSelect, "status" | "soldPrice">;
type AllocationRow = Pick<
  typeof lotBasisAllocations.$inferSelect,
  "sharePct" | "allocatedBasisCents" | "realizedAt" | "realizedSalePriceCents" | "realizedCogsCents"
>;

/** The lot's sale, or null while it is unsold. */
export function lotSale(lot: LotRow, allocation: AllocationRow | null | undefined): LotSale | null {
  if (lot.status !== "sold") return null;
  const recorded = allocation?.realizedAt ? allocation : null;
  const typed = lot.soldPrice ? Math.round(parseFloat(lot.soldPrice) * 100) : NaN;
  const priceCents = Number.isFinite(typed) ? typed : (recorded?.realizedSalePriceCents ?? null);
  // A zero share is a lot whose acreage, frontage or value was left blank when
  // the cost was split, so it carries no cost rather than a cost of $0.
  const shared = allocation && Number(allocation.sharePct) > 0 ? allocation.allocatedBasisCents : null;
  const costCents = recorded?.realizedCogsCents ?? shared;
  return {
    priceCents,
    costCents,
    gainCents:
      priceCents === null || costCents === null
        ? null
        : realizeCogs({ allocatedBasisCents: costCents, salePriceCents: priceCents }).gainCents,
  };
}

export interface LotEconomics {
  plansCount: number;
  lotsAllocated: number;
  basisAllocatedCents: number;
  lotsSold: number;
  lotsSoldWithoutPrice: number;
  /** Lots sold at a known price that no share of the parent's cost was allocated to. */
  lotsSoldWithoutCost: number;
  /** The recorded sold prices only; short by any lot in `lotsSoldWithoutPrice`. */
  realizedSaleProceedsCents: number;
  /** The lots `realizedGainCents` covers: both a price and a cost are known. */
  lotsWithGain: number;
  /** null when no sold lot has both. */
  realizedGainCents: number | null;
  /** Demonstration lots left out of every figure above. */
  sampleExcluded: { properties: number };
}

/**
 * Every subdivision the organization has. Deleted lots, the lots of a deleted
 * parcel and the "Try with sample data" book are left out, as they are from the
 * subdivider dashboard and the rest of Finance.
 */
export async function readLotEconomics(orgId: number): Promise<LotEconomics> {
  const liveParcels = db.select({ id: properties.id }).from(properties)
    .where(and(eq(properties.organizationId, orgId), liveProperty()));
  const realParcels = db.select({ id: properties.id }).from(properties)
    .where(and(eq(properties.organizationId, orgId), liveProperty(), realProperty()));

  const [plans] = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(subdivisionPlans)
    .where(and(eq(subdivisionPlans.organizationId, orgId), inArray(subdivisionPlans.parentParcelId, realParcels)));

  const lots = await db
    .select({
      status: properties.status,
      soldPrice: properties.soldPrice,
      real: sql<boolean>`(${realProperty()} AND ${inArray(properties.parentParcelId, realParcels)})`,
      allocation: {
        sharePct: lotBasisAllocations.sharePct,
        allocatedBasisCents: lotBasisAllocations.allocatedBasisCents,
        realizedAt: lotBasisAllocations.realizedAt,
        realizedSalePriceCents: lotBasisAllocations.realizedSalePriceCents,
        realizedCogsCents: lotBasisAllocations.realizedCogsCents,
      },
    })
    .from(properties)
    .leftJoin(lotBasisAllocations, and(
      eq(lotBasisAllocations.organizationId, orgId),
      eq(lotBasisAllocations.childParcelId, properties.id),
      eq(lotBasisAllocations.parentParcelId, properties.parentParcelId),
    ))
    .where(and(eq(properties.organizationId, orgId), liveProperty(), inArray(properties.parentParcelId, liveParcels)));

  const total: LotEconomics = {
    plansCount: Number(plans?.n ?? 0),
    lotsAllocated: 0,
    basisAllocatedCents: 0,
    lotsSold: 0,
    lotsSoldWithoutPrice: 0,
    lotsSoldWithoutCost: 0,
    realizedSaleProceedsCents: 0,
    lotsWithGain: 0,
    realizedGainCents: null,
    sampleExcluded: { properties: 0 },
  };
  for (const lot of lots) {
    if (!lot.real) {
      total.sampleExcluded.properties++;
      continue;
    }
    if (lot.allocation) {
      total.lotsAllocated++;
      total.basisAllocatedCents += lot.allocation.allocatedBasisCents;
    }
    const sale = lotSale(lot, lot.allocation);
    if (!sale) continue;
    total.lotsSold++;
    if (sale.priceCents === null) total.lotsSoldWithoutPrice++;
    else {
      total.realizedSaleProceedsCents += sale.priceCents;
      if (sale.costCents === null) total.lotsSoldWithoutCost++;
    }
    if (sale.gainCents !== null) {
      total.lotsWithGain++;
      total.realizedGainCents = (total.realizedGainCents ?? 0) + sale.gainCents;
    }
  }
  return total;
}
