/**
 * Which closed deals are the organization's own sales, and what each one cost.
 *
 * A closed deal is a sale only when its type says so (`disposition`), as the
 * Portfolio P&L and "Your results" already decide it. Three kinds of closed deal
 * are not: a contract assigned to a buyer and the other half of that trade
 * (`readAssignmentFees`), an agent's client deal, and the "Try with sample data"
 * book.
 *
 * The cost is the property's own purchase price and date, or its closed purchase
 * deal's where the property is blank. It is null when nobody recorded it, and
 * when one recorded price covers more than this sale. A null cost is never $0.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { deals, organizations, properties } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { recordedDay } from "@shared/dates/periods";
import { onSampleParcel, samplePropertyIds } from "../services/onboarding/sampleFilters";
import { readAssignmentFees } from "./assignmentFees";

const DEAL = {
  id: deals.id, propertyId: deals.propertyId, type: deals.type, status: deals.status, dealBook: deals.dealBook,
  offerAmount: deals.offerAmount, acceptedAmount: deals.acceptedAmount,
  closingDate: deals.closingDate, closingCosts: deals.closingCosts, analysisResults: deals.analysisResults,
};
const PARCEL = {
  id: properties.id, status: properties.status, parentParcelId: properties.parentParcelId,
  address: properties.address, city: properties.city, county: properties.county, state: properties.state, apn: properties.apn,
  owningEntity: properties.owningEntity, marketValue: properties.marketValue,
  purchasePrice: properties.purchasePrice, purchaseDate: properties.purchaseDate,
  soldPrice: properties.soldPrice, soldDate: properties.soldDate,
};
export type SaleDeal = Pick<typeof deals.$inferSelect, keyof typeof DEAL>;
type Parcel = Pick<typeof properties.$inferSelect, keyof typeof PARCEL>;
type Dated = SaleDeal & { /** The day it closed, `YYYY-MM-DD`; null when no date is recorded. */ day: string | null };

/** A recorded amount in dollars. Blank or $0 is not one: nothing here was sold or bought for nothing. */
export function recordedDollars(raw: string | null | undefined): number | null {
  const n = Number(raw ?? NaN);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export interface SalesBook {
  timeZone: string;
  /** Every closed sale of the organization's own, whatever year it closed in. */
  sales: Dated[];
  /** Every closed purchase the organization took title by. */
  purchases: Dated[];
  parcels: Map<number, Parcel>;
  /** Parcels split into lots that still exist. */
  splitParcels: ReadonlySet<number>;
  sampleParcels: ReadonlySet<number>;
  /** Is this deal, open or closed, a sale of the organization's own property? */
  isOwnSale: (deal: SaleDeal) => boolean;
}

export async function readSalesBook(organizationId: number): Promise<SalesBook> {
  const [org] = await db
    .select({ onboardingData: organizations.onboardingData, timezone: organizations.timezone })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  const businessType = (org?.onboardingData as { businessType?: string } | null)?.businessType;
  const timeZone = org?.timezone || "UTC";
  const closed = await db
    .select(DEAL)
    .from(deals)
    .where(and(
      eq(deals.organizationId, organizationId),
      inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
      inArray(deals.type, ["acquisition", "disposition"]),
    ));
  const parcels = await db.select(PARCEL).from(properties).where(eq(properties.organizationId, organizationId));
  const sampleParcels = await samplePropertyIds(organizationId);
  const fees = await readAssignmentFees(organizationId, timeZone);
  const assigned = new Set([...fees.priceNotCounted, ...fees.pending.map((f) => f.dealId)]);

  // An agent's deal with no book named is a client's.
  const isClients = (d: SaleDeal) => d.dealBook === "client" || (!d.dealBook && businessType === "agent_investor");
  const isOwn = (d: SaleDeal) => !assigned.has(d.id) && !isClients(d) && !onSampleParcel(d, sampleParcels);
  const isOwnSale = (d: SaleDeal) => d.type === "disposition" && isOwn(d);
  const dated = (d: SaleDeal): Dated => ({ ...d, day: d.closingDate ? recordedDay(d.closingDate, timeZone) : null });
  return {
    timeZone,
    sales: closed.filter(isOwnSale).map(dated),
    purchases: closed.filter((d) => d.type === "acquisition" && isOwn(d)).map(dated),
    parcels: new Map(parcels.map((p) => [p.id, p])),
    splitParcels: new Set(parcels.flatMap((p) => (p.parentParcelId !== null && p.status !== "deleted" ? [p.parentParcelId] : []))),
    sampleParcels,
    isOwnSale,
  };
}

export interface SaleCost {
  /** What the property was bought for, in dollars. */
  price: number | null;
  /** The day it was bought, `YYYY-MM-DD`. */
  boughtOn: string | null;
  /** Closing costs recorded on the purchase deal; 0 when none are. */
  purchaseClosingCosts: number;
  /** What is missing and where to enter it, in the customer's words. */
  notKnown: string[];
}

/** The purchase behind a sale that closes on `day`. */
export function costOfSale(book: SalesBook, sale: SaleDeal, day: string): SaleCost {
  const parcel = book.parcels.get(sale.propertyId);
  const buys = book.purchases.filter((d) => d.propertyId === sale.propertyId);
  const otherSales = book.sales.filter((d) => d.propertyId === sale.propertyId && d.id !== sale.id);
  const purchaseBefore = (on: string | null) =>
    buys.filter((b) => !b.day || !on || b.day <= on).sort((a, b) => (a.day ?? "").localeCompare(b.day ?? "")).at(-1);
  const bought = purchaseBefore(day);

  const unknown = (reason: string): SaleCost => ({ price: null, boughtOn: null, purchaseClosingCosts: 0, notKnown: [reason] });
  if (otherSales.some((s) => purchaseBefore(s.day)?.id === bought?.id)) {
    return unknown("More than one closed sale is recorded for one purchase of this property, so what this one cost isn't known.");
  }
  if (book.splitParcels.has(sale.propertyId)) {
    return unknown("This property was split into lots, so its purchase price covers more than this sale.");
  }

  // The property holds one purchase. On a parcel bought more than once it may
  // describe another one, and then this sale's own purchase deal is read.
  const own = parcel?.purchaseDate ? recordedDay(parcel.purchaseDate, book.timeZone) : null;
  const soldBetween = !!own && !!bought?.day && otherSales.some((s) => !!s.day && own <= s.day && s.day <= bought.day!);
  const propertyTells = own ? own <= day && !soldBetween : buys.length === (bought ? 1 : 0);
  if (!propertyTells && !bought) {
    return unknown("The property's purchase date is after this sale. Correct it on the property, or the closing date on the deal.");
  }

  const price = (propertyTells ? recordedDollars(parcel?.purchasePrice) : null) ?? recordedDollars(bought?.acceptedAmount);
  const boughtOn = (propertyTells ? own : null) ?? bought?.day ?? null;
  const where = propertyTells ? "on the property" : "on its purchase deal";
  const notKnown: string[] = [];
  if (price === null) notKnown.push(`What this property cost isn't recorded. Enter the ${propertyTells ? "purchase price" : "agreed price"} ${where}.`);
  if (boughtOn === null) notKnown.push(`When this property was bought isn't recorded. Enter the ${propertyTells ? "purchase date" : "closing date"} ${where}.`);
  return { price, boughtOn, purchaseClosingCosts: recordedDollars(bought?.closingCosts) ?? 0, notKnown };
}
