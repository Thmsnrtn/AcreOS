/**
 * An organization's closed deals, as the Analytics page counts them.
 *
 * Its tabs added up `acceptedAmount` over every closed deal and called it
 * revenue. On a purchase that is what the customer PAID, so buying a parcel for
 * $10,000 and selling it for $30,000 read as $40,000 earned. Money comes in on
 * a sale: a closed deal of type `disposition`, at what the buyer paid.
 *
 * A deal's lead is the one the parcel was BOUGHT from (`properties.sellerId`),
 * so a sale credited to a lead is land bought from that lead and later sold.
 * A contract assigned to a buyer still closed with its seller, but its price
 * was never the organization's money (`readAssignmentFees`), so it is no sale.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, properties } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { dayIn, recordedDay } from "@shared/dates/periods";
import { centsFromDecimal } from "@shared/finance/cents";
import { clock } from "../utils/clock";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { readAssignmentFees } from "./assignmentFees";
import { liveProperty } from "./liveBook";

export interface ClosedDeal {
  dealId: number;
  assignedTo: number | null;
  /** The lead the parcel was bought from; null when none is recorded or it was deleted. */
  leadId: number | null;
  campaignId: number | null;
  source: string | null;
  createdAt: Date | null;
  closingDate: Date | null;
  /** The day it closed where the organization is; the last change when no closing date is recorded. */
  day: string | null;
  /** The recorded closing day of the deal with the seller; null on a sale, when blank, or still to come. */
  boughtDay: string | null;
  /** Null when this deal is not a sale; `cents` is null when nobody recorded the price. */
  sale: { cents: number | null } | null;
  /** Null when this deal is not a purchase; `cents` is null when nobody recorded the price. */
  purchase: { cents: number | null } | null;
}

export async function readClosedDeals(organizationId: number, timeZone: string | null | undefined): Promise<ClosedDeal[]> {
  const rows = await db
    .select({
      dealId: deals.id,
      propertyId: deals.propertyId,
      type: deals.type,
      assignedTo: deals.assignedTo,
      acceptedAmount: deals.acceptedAmount,
      closingDate: deals.closingDate,
      createdAt: deals.createdAt,
      updatedAt: deals.updatedAt,
      soldPrice: properties.soldPrice,
      leadId: leads.id,
      // `source_campaign_id` is the campaign that brought the lead in.
      campaignId: sql<number | null>`COALESCE(${leads.sourceCampaignId}, ${leads.campaignId})`,
      source: leads.source,
    })
    .from(deals)
    .innerJoin(properties, and(eq(properties.id, deals.propertyId), eq(properties.organizationId, organizationId), liveProperty()))
    .leftJoin(leads, and(eq(leads.id, properties.sellerId), eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .where(and(eq(deals.organizationId, organizationId), inArray(deals.status, [...CLOSED_DEAL_STATUSES])));
  const { priceNotCounted } = await readAssignmentFees(organizationId, timeZone);

  const isSale = (r: (typeof rows)[number]) => r.type === "disposition" && !priceNotCounted.has(r.dealId);
  const salesOn = new Map<number, number>();
  for (const r of rows) if (isSale(r)) salesOn.set(r.propertyId, (salesOn.get(r.propertyId) ?? 0) + 1);

  const today = dayIn(clock.now(), timeZone);
  return rows.map((r) => {
    const closedAt = r.closingDate ?? r.updatedAt;
    const boughtDay = r.closingDate && r.type !== "disposition" ? recordedDay(r.closingDate, timeZone) : null;
    // The parcel's sold price stands in for a blank one, but it names one sale, not two.
    const price = r.acceptedAmount ?? (salesOn.get(r.propertyId) === 1 ? r.soldPrice : null);
    return {
      dealId: r.dealId,
      assignedTo: r.assignedTo,
      leadId: r.leadId,
      campaignId: r.campaignId,
      source: r.source,
      createdAt: r.createdAt,
      closingDate: r.closingDate,
      day: closedAt ? recordedDay(closedAt, timeZone) : null,
      boughtDay: boughtDay && boughtDay <= today ? boughtDay : null,
      sale: isSale(r) ? { cents: price === null ? null : centsFromDecimal(price) } : null,
      purchase: r.type === "acquisition" && !priceNotCounted.has(r.dealId)
        ? { cents: r.acceptedAmount === null ? null : centsFromDecimal(r.acceptedAmount) }
        : null,
    };
  });
}

/** For each lead, the first of its deals to close: the day the lead itself closed. */
export function firstCloseByLead(closed: readonly ClosedDeal[]): Map<number, ClosedDeal> {
  const first = new Map<number, ClosedDeal>();
  for (const d of closed) {
    if (d.leadId === null) continue;
    const seen = first.get(d.leadId);
    const by = seen ? (d.day ?? "9999").localeCompare(seen.day ?? "9999") : -1;
    // Bought and sold on one day: the purchase is the deal with the seller.
    if (by < 0 || (by === 0 && !seen?.boughtDay)) first.set(d.leadId, d);
  }
  return first;
}

export interface SalesTotal {
  /** Dollars. Null when there are sales and not one has a price recorded. */
  sales: number | null;
  salesCount: number;
  /** Sales left out of `sales` because nobody recorded what the buyer paid. */
  salesWithoutPrice: number;
}

/** What buyers paid, each sale once. */
export function totalSales(closed: readonly ClosedDeal[]): SalesTotal {
  const sales = closed.flatMap((d) => (d.sale ? [d.sale.cents] : []));
  const priced = sales.filter((c): c is number => c !== null);
  return {
    sales: sales.length > 0 && priced.length === 0 ? null : priced.reduce((sum, c) => sum + c, 0) / 100,
    salesCount: sales.length,
    salesWithoutPrice: sales.length - priced.length,
  };
}

/** Dollars paid for a property bought, and paid by the buyer of one sold, on average. Null: none has a price. */
export function averagePrices(closed: readonly ClosedDeal[]): { avgPurchasePrice: number | null; avgSalePrice: number | null } {
  const average = (of: "purchase" | "sale") => {
    const priced = closed.flatMap((d) => (d[of] && d[of].cents !== null ? [d[of].cents] : []));
    return priced.length > 0 ? Math.round(priced.reduce((sum, c) => sum + c, 0) / priced.length) / 100 : null;
  };
  return { avgPurchasePrice: average("purchase"), avgSalePrice: average("sale") };
}

export interface TeamDeals extends SalesTotal {
  assignedTo: number | null;
  dealsClosed: number;
  avgDaysToClose: number;
}

/** Deals closed since `periodStart`, by the team member on the deal; null is nobody. */
export async function readTeamDeals(organizationId: number, periodStart: Date): Promise<TeamDeals[]> {
  const timeZone = await resolveOrgTimeZone(organizationId);
  const since = dayIn(periodStart, timeZone);
  const byMember = new Map<number | null, ClosedDeal[]>();
  for (const d of await readClosedDeals(organizationId, timeZone)) {
    if (d.day !== null && d.day >= since) byMember.set(d.assignedTo, [...(byMember.get(d.assignedTo) ?? []), d]);
  }
  return [...byMember].map(([assignedTo, closed]) => {
    const days = closed.flatMap((d) => (d.closingDate && d.createdAt ? [(d.closingDate.getTime() - d.createdAt.getTime()) / 86_400_000] : []));
    return {
      assignedTo,
      dealsClosed: closed.length,
      avgDaysToClose: days.length > 0 ? days.reduce((sum, n) => sum + n, 0) / days.length : 0,
      ...totalSales(closed),
    };
  });
}
