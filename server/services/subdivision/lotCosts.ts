/**
 * What each lot of a parcel cost, read from the customer's rows. The split
 * itself is `splitParcelCost` (shared/subdivision/basisAllocation.ts); this file
 * only feeds it, so the Subdivision tab, the cost table, the pro forma, Finance
 * and a recorded sale give one answer.
 *
 * The split is worked out each time it is read, so adding, removing or resizing
 * a lot changes it with nothing to press. `lot_basis_allocations` records which
 * way the person chose to split, the feet, values or shares they typed, and the
 * cost each sold lot was sold with. An unsold lot's stored cents are not read:
 * rows written before 2026-12-30 put the whole parcel's cost on the lots.
 */
import { and, asc, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "../../db";
import { lotBasisAllocations, properties } from "@shared/schema";
import { splitParcelCost, type BasisAllocationMethod, type ParcelCostSplit } from "@shared/subdivision/basisAllocation";
import { liveProperty } from "../../storage/liveBook";
import { clock } from "../../utils/clock";

type Db = Pick<typeof db, "select">;
type SplitParcel = Pick<typeof properties.$inferSelect, "purchasePrice" | "sizeAcres">;
export type SplitLotRow = Pick<typeof properties.$inferSelect, "id" | "apn" | "childLotNumber" | "sizeAcres" | "status" | "purchasePrice">;
export type AllocationRow = Pick<
  typeof lotBasisAllocations.$inferSelect,
  "childParcelId" | "method" | "numerator" | "sharePct" | "allocatedBasisCents" | "realizedAt" | "realizedCogsCents" | "createdAt"
>;

/** A recorded price in cents, or null when the column is blank. A real $0 is a price. */
export function recordedCents(value: string | null): number | null {
  const cents = value === null || value.trim() === "" ? NaN : Math.round(Number(value) * 100);
  return Number.isFinite(cents) ? cents : null;
}

const recordedAcres = (value: string | null): number | null => {
  const acres = Number(value ?? NaN);
  return Number.isFinite(acres) && acres > 0 ? acres : null;
};

export const lotName = (lot: Pick<SplitLotRow, "apn" | "childLotNumber">): string =>
  !lot.childLotNumber ? lot.apn : /^lot\b/i.test(lot.childLotNumber) ? lot.childLotNumber : `Lot ${lot.childLotNumber}`;

/** The cost a sold lot's sale was shown with, if one was stored. A zero share was never a cost. */
export function storedSaleCost(row: AllocationRow | undefined): number | null {
  if (!row) return null;
  if (row.realizedAt && row.realizedCogsCents !== null) return row.realizedCogsCents;
  return Number(row.sharePct) > 0 ? row.allocatedBasisCents : null;
}

/** The way the cost is split now: the newest rows', since a sold lot keeps its older one. */
function currentMethod(rows: AllocationRow[]): BasisAllocationMethod | null {
  let newest: AllocationRow | null = null;
  for (const r of rows) if (!newest || r.createdAt > newest.createdAt) newest = r;
  return newest?.method ?? null;
}

export function splitFromRows(
  parcel: SplitParcel,
  lots: SplitLotRow[],
  rows: AllocationRow[],
  method: BasisAllocationMethod | null = currentMethod(rows),
): ParcelCostSplit {
  const byLot = new Map(rows.map((r) => [r.childParcelId, r]));
  return splitParcelCost({
    parcelCostCents: recordedCents(parcel.purchasePrice),
    parcelAcres: recordedAcres(parcel.sizeAcres),
    method,
    // By id, so the odd cent lands on the same lot whatever order a screen lists them in.
    lots: [...lots].sort((a, b) => a.id - b.id).map((lot) => {
      const row = byLot.get(lot.id);
      return {
        id: lot.id,
        name: lotName(lot),
        acres: recordedAcres(lot.sizeAcres),
        typedCostCents: recordedCents(lot.purchasePrice),
        soldCostCents: lot.status === "sold" ? storedSaleCost(row) : null,
        measure: row && row.method === method && method !== "acreage" ? Number(row.numerator) : null,
      };
    }),
  });
}

/** One parcel's lots, stored rows and split. null when the parcel is not this organization's. */
export async function readParcelCosts(orgId: number, parcelId: number, on: Db = db) {
  const [parcel] = await on
    .select({ id: properties.id, purchasePrice: properties.purchasePrice, sizeAcres: properties.sizeAcres })
    .from(properties)
    .where(and(eq(properties.id, parcelId), eq(properties.organizationId, orgId)));
  if (!parcel) return null;
  const lots = await on
    .select({
      id: properties.id, apn: properties.apn, childLotNumber: properties.childLotNumber,
      sizeAcres: properties.sizeAcres, status: properties.status, purchasePrice: properties.purchasePrice,
      listPrice: properties.listPrice, soldPrice: properties.soldPrice,
    })
    .from(properties)
    // A deleted lot is not part of the project: it takes no share of the cost.
    .where(and(eq(properties.parentParcelId, parcelId), eq(properties.organizationId, orgId), liveProperty()))
    .orderBy(asc(properties.id));
  const rows = await on
    .select()
    .from(lotBasisAllocations)
    .where(and(eq(lotBasisAllocations.organizationId, orgId), eq(lotBasisAllocations.parentParcelId, parcelId)))
    .orderBy(asc(lotBasisAllocations.childParcelId));
  return { parcel, lots, rows, split: splitFromRows(parcel, lots, rows) };
}

/** The columns that record a lot's cost: its own measure, the parcel's total, and its part of the parcel's cost. */
export function costColumns(split: ParcelCostSplit, lotId: number) {
  const costCents = split.lots.find((l) => l.id === lotId)?.costCents ?? null;
  return {
    allocatedBasisCents: costCents ?? 0,
    sharePct: String(costCents !== null && split.parcelCostCents ? costCents / split.parcelCostCents : 0),
  };
}

/** The cost table: a row per lot whose cost is known, the land not in a lot, and what is missing. */
export function costTable({ parcel, lots, rows, split }: NonNullable<Awaited<ReturnType<typeof readParcelCosts>>>) {
  const stored = new Map(rows.map((r) => [r.childParcelId, r]));
  const sold = new Set(lots.filter((l) => l.status === "sold").map((l) => l.id));
  return {
    method: split.method,
    // What the person typed for this method, by lot, so splitting again starts from it.
    figures: Object.fromEntries(split.method === null || split.method === "acreage" ? [] : rows
      .filter((r) => r.method === split.method)
      .map((r) => [r.childParcelId, Number(r.numerator)])),
    allocations: split.method === null ? [] : split.lots.filter((l) => l.costCents !== null).map((l) => ({
      ...(stored.get(l.id) ?? { id: `lot-${l.id}`, parentParcelId: parcel.id, childParcelId: l.id, method: split.method }),
      ...costColumns(split, l.id),
      how: l.how,
      // Splitting again leaves this one as it is.
      sold: sold.has(l.id) && storedSaleCost(stored.get(l.id)) !== null,
    })),
    keptLand: split.keptLand,
    notes: split.notes,
    unplacedCents: split.unplacedCents,
  };
}

/**
 * Called before a write that may mark lots sold; the function it returns is
 * called after the write and stores what each newly sold lot cost, so a later
 * change to the parcel doesn't change a sale already shown. A lot that was
 * already sold is left as it is, and a parcel whose cost was never split has
 * nothing to store.
 */
export async function lotsBeingSold(orgId: number, propertyIds: number[], nextStatus: unknown): Promise<() => Promise<void>> {
  if (nextStatus !== "sold" || propertyIds.length === 0) return async () => {};
  const selling = await db
    .select({ id: properties.id, parcelId: properties.parentParcelId })
    .from(properties)
    .where(and(
      eq(properties.organizationId, orgId), inArray(properties.id, propertyIds),
      isNotNull(properties.parentParcelId), ne(properties.status, "sold"), liveProperty(),
    ));
  return async () => {
    for (const parcelId of new Set(selling.map((s) => s.parcelId))) {
      if (parcelId === null) continue;
      const ids = new Set(selling.filter((s) => s.parcelId === parcelId).map((s) => s.id));
      const costs = await readParcelCosts(orgId, parcelId);
      if (!costs) continue;
      const method = currentMethod(costs.rows);
      if (method === null) continue;
      // As it stood while these lots were still for sale.
      const split = splitFromRows(costs.parcel, costs.lots.map((l) => (ids.has(l.id) ? { ...l, status: "listed" } : l)), costs.rows);
      for (const line of split.lots) {
        if (!ids.has(line.id) || line.costCents === null) continue;
        const acres = costs.lots.find((l) => l.id === line.id)?.sizeAcres ?? "0";
        await db.insert(lotBasisAllocations)
          .values({
            organizationId: orgId, parentParcelId: parcelId, childParcelId: line.id, method,
            numerator: method === "acreage" ? acres : "0", denominator: costs.parcel.sizeAcres,
            ...costColumns(split, line.id),
          })
          .onConflictDoUpdate({
            target: [lotBasisAllocations.parentParcelId, lotBasisAllocations.childParcelId],
            set: { ...costColumns(split, line.id), realizedCogsCents: null, updatedAt: clock.now() },
          });
      }
    }
  };
}
