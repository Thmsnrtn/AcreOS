/**
 * What closing a sale does to its property: marked sold, at the deal's price,
 * on its closing date (founder decision 2026-12-30).
 *
 * Runs from the repository's deal writers (dealRepo), which every close goes
 * through. Each change is recorded beside the ones a purchase makes
 * (`parcelAtClose.ts`), so an undo puts back exactly what the close wrote.
 *
 * A blank is filled; a sold price or date somebody recorded is never replaced.
 * The price is the agreed price, never the offer and never $0. The date is the
 * deal's closing date once it has come; with none, it stays blank, because the
 * rent of a sold rental stops by that date and must not follow a guess.
 */
import { and, eq, ne } from "drizzle-orm";
import { withTransaction, db, type PrimaryDb } from "../db";
import { deals, doubleCloseDeals, organizations, properties } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { recordedDay } from "@shared/dates/periods";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { zoneTodayIso } from "../utils/orgToday";
import { dealsAssignedAway } from "./assignedAway";
import { liveDeal, liveProperty } from "./liveBook";
import { changeSinceClose, record, sameDate, samePrice, type ParcelFields } from "./parcelAtClose";

export interface ClosedSale {
  id: number;
  type: string | null;
  propertyId: number | null;
  acceptedAmount: string | null;
  closingDate: Date | null;
  dealBook?: string | null;
}

/**
 * Was this property the organization's to sell? A sale deal says so, unless the
 * book says otherwise: an agent's client deal, a contract assigned to a buyer
 * (entered on this deal or on the purchase beside it), a purchase or a double
 * close that has not closed yet, or a parent whose lots are sold one by one.
 */
async function wasTheirsToSell(organizationId: number, businessType: string | undefined, sale: ClosedSale & { propertyId: number }): Promise<boolean> {
  if (sale.dealBook === "client") return false;
  // An agent's deal with no book named is a client's.
  if (!sale.dealBook && businessType === "agent_investor") return false;

  const [parcel] = await db
    .select({ status: properties.status, purchaseDate: properties.purchaseDate })
    .from(properties)
    .where(and(eq(properties.id, sale.propertyId), eq(properties.organizationId, organizationId), liveProperty()));
  if (!parcel) return false;
  const [lot] = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.organizationId, organizationId), eq(properties.parentParcelId, sale.propertyId), liveProperty()))
    .limit(1);
  if (lot) return false;

  const purchases = await db
    .select({ id: deals.id, propertyId: deals.propertyId, status: deals.status })
    .from(deals)
    .where(and(
      eq(deals.organizationId, organizationId), eq(deals.propertyId, sale.propertyId),
      eq(deals.type, "acquisition"), liveDeal(), ne(deals.status, "cancelled"),
    ));
  const assigned = await dealsAssignedAway(organizationId, [{ id: sale.id, propertyId: sale.propertyId }, ...purchases]);
  if (assigned.has(sale.id)) return false;
  if (parcel.status === "owned" || parcel.purchaseDate) return true;

  const isClosed = (status: string) => (CLOSED_DEAL_STATUSES as readonly string[]).includes(status);
  if (purchases.some((p) => isClosed(p.status) && !assigned.has(p.id))) return true;
  const doubleCloses = await db
    .select({ status: doubleCloseDeals.status })
    .from(doubleCloseDeals)
    .where(and(eq(doubleCloseDeals.organizationId, organizationId), eq(doubleCloseDeals.propertyId, sale.propertyId), ne(doubleCloseDeals.status, "dead")));
  if (doubleCloses.some((d) => d.status === "a_side_closed" || d.status === "both_closed")) return true;
  return purchases.length === 0 && doubleCloses.length === 0;
}

/**
 * Settle the property of a closed sale. `event`:
 *  - "closed": the deal closed now;
 *  - "filled": it had closed, and its price or date was given or corrected now.
 *    Only a property still marked sold follows, and only where it is blank or
 *    still holds what this deal wrote;
 *  - "imported": a past sale added from a file. A property bought again since
 *    is not sold by it.
 *
 * Never throws: the deal's own write already succeeded and must stand.
 */
export async function settlePropertyOnSale(organizationId: number, sale: ClosedSale, event: "closed" | "filled" | "imported"): Promise<void> {
  const { propertyId } = sale;
  if (sale.type !== "disposition" || !propertyId) return;
  try {
    const [org] = await db.select({ onboardingData: organizations.onboardingData, timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, organizationId));
    const businessType = (org?.onboardingData as { businessType?: string } | null)?.businessType;
    if (!(await wasTheirsToSell(organizationId, businessType, { ...sale, propertyId }))) {
      logger.info(`[saleAtClose] sale deal ${sale.id} closed; property ${propertyId} was not marked sold because the records say it was not the organization's to sell`);
      return;
    }
    const price = sale.acceptedAmount && Number(sale.acceptedAmount) > 0 ? sale.acceptedAmount : null;
    const soldOn = sale.closingDate && recordedDay(sale.closingDate, org?.timezone) <= zoneTodayIso(org?.timezone) ? sale.closingDate : null;
    const mine = event === "filled" ? (await changeSinceClose(organizationId, propertyId, sale.id))?.after : undefined;

    // A lot keeps what it cost on the day it sold. Read before the write, stored after it.
    const { lotsBeingSold } = await import("../services/subdivision/lotCosts");
    const keepSaleCosts = await lotsBeingSold(organizationId, [propertyId], "sold");
    const marked = await withTransaction((tx) => writeSale(tx, organizationId, propertyId, sale, event, { price, soldOn, mine }));
    if (!marked) return;
    await keepSaleCosts();
    const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
    await withdrawListingsForUnheldProperty(organizationId, propertyId, "sold");
  } catch (err) {
    logger.warn(`[saleAtClose] sale deal ${sale.id} closed, but property ${propertyId} was not marked sold: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function writeSale(
  tx: PrimaryDb,
  organizationId: number,
  propertyId: number,
  sale: ClosedSale,
  event: "closed" | "filled" | "imported",
  { price, soldOn, mine }: { price: string | null; soldOn: Date | null; mine: ParcelFields | undefined },
): Promise<boolean> {
  const scope = and(eq(properties.id, propertyId), eq(properties.organizationId, organizationId), liveProperty());
  const [now] = await tx
    .select({ status: properties.status, purchaseDate: properties.purchaseDate, soldPrice: properties.soldPrice, soldDate: properties.soldDate })
    .from(properties).where(scope).for("update");
  if (!now) return false;
  if (event === "filled" && now.status !== "sold") return false;
  const beforePurchase = !!soldOn && !!now.purchaseDate && soldOn.getTime() < now.purchaseDate.getTime();
  if (event === "imported" && beforePurchase) return false;

  const before: ParcelFields = { status: now.status };
  const after: ParcelFields = { status: "sold" };
  if (price && !samePrice(now.soldPrice, price) && (now.soldPrice === null || samePrice(now.soldPrice, mine?.soldPrice))) {
    before.soldPrice = now.soldPrice;
    after.soldPrice = price;
  }
  // A sale dated before the purchase is a mistake in one of the two: ask, don't store it.
  if (soldOn && !beforePurchase && !sameDate(now.soldDate, soldOn.toISOString()) && (now.soldDate === null || sameDate(now.soldDate, mine?.soldDate))) {
    before.soldDate = now.soldDate?.toISOString() ?? null;
    after.soldDate = soldOn.toISOString();
  }
  const changed = now.status !== "sold" || Object.keys(after).length > 1;
  if (changed) {
    await tx.update(properties)
      .set({ status: "sold", soldPrice: after.soldPrice ?? undefined, soldDate: after.soldDate ? soldOn : undefined, updatedAt: clock.now() })
      .where(scope);
  }
  if (changed || event !== "filled") {
    await record(tx, organizationId, propertyId, { event: event === "filled" ? "filled" : "closed", dealId: sale.id, before, after });
  }
  return true;
}
