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
 *
 * What the lot cost comes from `lotCosts.ts`, the one split of the parcel's cost.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { lotBasisAllocations, properties, subdivisionPlans } from "@shared/schema";
import { livePlan } from "./planVersions";
import { realizeCogs } from "@shared/subdivision/basisAllocation";
import { liveProperty } from "../../storage/liveBook";
import { realProperty } from "../onboarding/sampleFilters";
import { splitFromRows, type AllocationRow as CostRow } from "./lotCosts";

/** A sold lot. A null figure is one nobody recorded, never $0. */
export interface LotSale {
  priceCents: number | null;
  costCents: number | null;
  gainCents: number | null;
}

type LotRow = Pick<typeof properties.$inferSelect, "status" | "soldPrice">;
type AllocationRow = Pick<
  typeof lotBasisAllocations.$inferSelect,
  "realizedAt" | "realizedSalePriceCents"
>;

/** The lot's sale, or null while it is unsold. `costCents` is the lot's line in the parcel's split. */
export function lotSale(lot: LotRow, allocation: AllocationRow | null | undefined, costCents: number | null): LotSale | null {
  if (lot.status !== "sold") return null;
  const recorded = allocation?.realizedAt ? allocation : null;
  const typed = lot.soldPrice ? Math.round(parseFloat(lot.soldPrice) * 100) : NaN;
  const priceCents = Number.isFinite(typed) ? typed : (recorded?.realizedSalePriceCents ?? null);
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
  /** Lots whose cost is known: typed on the lot, or their share of the parcel's. */
  lotsAllocated: number;
  basisAllocatedCents: number;
  /** What the land not in a lot costs, over the parcels whose cost was split and is fully known. */
  keptLandCostCents: number;
  lotsSold: number;
  lotsSoldWithoutPrice: number;
  /** Lots sold at a known price whose cost is not known. */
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
    .where(and(eq(subdivisionPlans.organizationId, orgId), inArray(subdivisionPlans.parentParcelId, realParcels), livePlan()));

  const parcels = await db
    .select({ id: properties.id, purchasePrice: properties.purchasePrice, sizeAcres: properties.sizeAcres })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), inArray(properties.id, liveParcels)));
  const lots = await db
    .select({
      id: properties.id,
      parcelId: properties.parentParcelId,
      apn: properties.apn,
      childLotNumber: properties.childLotNumber,
      sizeAcres: properties.sizeAcres,
      purchasePrice: properties.purchasePrice,
      status: properties.status,
      soldPrice: properties.soldPrice,
      real: sql<boolean>`(${realProperty()} AND ${inArray(properties.parentParcelId, realParcels)})`,
    })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), liveProperty(), inArray(properties.parentParcelId, liveParcels)))
    .orderBy(asc(properties.id));
  const rows = await db.select().from(lotBasisAllocations)
    .where(and(eq(lotBasisAllocations.organizationId, orgId), inArray(lotBasisAllocations.parentParcelId, liveParcels)));

  const total: LotEconomics = {
    plansCount: Number(plans?.n ?? 0),
    lotsAllocated: 0,
    basisAllocatedCents: 0,
    keptLandCostCents: 0,
    lotsSold: 0,
    lotsSoldWithoutPrice: 0,
    lotsSoldWithoutCost: 0,
    realizedSaleProceedsCents: 0,
    lotsWithGain: 0,
    realizedGainCents: null,
    sampleExcluded: { properties: 0 },
  };
  const lotsOf = groupBy(lots, (l) => l.parcelId);
  const rowsOf = groupBy(rows, (r) => r.parentParcelId);
  for (const parcel of parcels) {
    const parcelLots = lotsOf.get(parcel.id) ?? [];
    const parcelRows: Array<CostRow & AllocationRow> = rowsOf.get(parcel.id) ?? [];
    if (parcelLots.length === 0) continue;
    const split = splitFromRows(parcel, parcelLots, parcelRows);
    if (split.method !== null && parcelLots.some((l) => l.real)) total.keptLandCostCents += split.keptLand?.costCents ?? 0;
    const costOf = new Map(split.lots.map((l) => [l.id, l.costCents]));
    parcelLots.forEach((lot) => {
      if (!lot.real) {
        total.sampleExcluded.properties++;
        return;
      }
      const costCents = costOf.get(lot.id) ?? null;
      if (costCents !== null) {
        total.lotsAllocated++;
        total.basisAllocatedCents += costCents;
      }
      const sale = lotSale(lot, parcelRows.find((r) => r.childParcelId === lot.id), costCents);
      if (!sale) return;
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
    });
  }
  return total;
}

function groupBy<T, K>(items: T[], keyOf: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const group = out.get(keyOf(item));
    if (group) group.push(item);
    else out.set(keyOf(item), [item]);
  }
  return out;
}
