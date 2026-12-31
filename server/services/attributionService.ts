/**
 * Which campaigns and lead sources the customer's closed deals came from.
 *
 * Counted from closed deals, by way of the lead each parcel was bought from,
 * never from `lead_conversions`: a close writes one of those for the purchase
 * and another for the resale, so adding a lead's money up per conversion
 * counted one sale twice. They carry no campaign either, so every row read
 * "Uncampaigned". The lead does carry its campaign and its source.
 *
 * There is no cost or ROI here. The old ones were a guess: three touches a
 * lead at an assumed price each.
 *
 * Exposed via GET /api/analytics/attribution
 */

import { eq } from "drizzle-orm";
import { db } from "../db";
import { campaigns } from "@shared/schema";
import { firstCloseByLead, readClosedDeals, totalSales, type ClosedDeal, type SalesTotal } from "../storage/closedSales";

export interface AttributionRow extends SalesTotal {
  name: string;
  /** The campaign's type; null for a lead source and for leads with no campaign. */
  channel: string | null;
  /** Leads whose first deal closed in the range. */
  leadsClosed: number;
}

export interface AttributionReport {
  dateRange: { from: string; to: string };
  byCampaign: AttributionRow[];
  bySource: AttributionRow[];
  summary: SalesTotal & {
    leadsClosed: number;
    topCampaign: string | null;
    topSource: string | null;
    /** Sales in the range on a parcel with no seller lead: in no row and not in `sales`. */
    salesWithoutLead: number;
  };
}

/** `fromDay` and `toDay` are the first and last day counted, `YYYY-MM-DD`. */
export async function getAttributionReport(
  orgId: number,
  fromDay: string,
  toDay: string,
  timeZone: string | null | undefined,
): Promise<AttributionReport> {
  const [closed, campaignList] = await Promise.all([
    readClosedDeals(orgId, timeZone),
    db.select({ id: campaigns.id, name: campaigns.name, type: campaigns.type }).from(campaigns).where(eq(campaigns.organizationId, orgId)),
  ]);
  const campaignById = new Map(campaignList.map((c) => [c.id, c]));

  const inRange = (d: ClosedDeal) => d.day !== null && d.day >= fromDay && d.day <= toDay;
  const leadsClosed = [...firstCloseByLead(closed).values()].filter(inRange);
  const salesInRange = closed.filter((d) => d.sale && inRange(d));
  const credited = salesInRange.filter((d) => d.leadId !== null);

  const groupBy = (keyOf: (d: ClosedDeal) => string, label: (d: ClosedDeal) => { name: string; channel: string | null }) => {
    const groups = new Map<string, { label: { name: string; channel: string | null }; leads: number; sales: ClosedDeal[] }>();
    const groupOf = (d: ClosedDeal) => {
      const key = keyOf(d);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { label: label(d), leads: 0, sales: [] }));
      return g;
    };
    for (const d of leadsClosed) groupOf(d).leads++;
    for (const d of credited) groupOf(d).sales.push(d);
    return [...groups.entries()]
      .map(([key, g]) => ({ key, row: { ...g.label, leadsClosed: g.leads, ...totalSales(g.sales) } }))
      .sort((a, b) => b.row.leadsClosed - a.row.leadsClosed || (b.row.sales ?? 0) - (a.row.sales ?? 0));
  };

  const byCampaign = groupBy(
    (d) => String(d.campaignId ?? ""),
    (d) => {
      if (d.campaignId === null) return { name: "No campaign", channel: null };
      const c = campaignById.get(d.campaignId);
      return { name: c?.name ?? `Campaign #${d.campaignId}`, channel: c?.type ?? null };
    },
  );
  const bySource = groupBy((d) => d.source ?? "", (d) => ({ name: d.source || "Unknown", channel: null }));
  // "No campaign" is not a campaign that did best.
  const top = (rows: typeof byCampaign) => rows.find((r) => r.key !== "")?.row.name ?? null;

  return {
    dateRange: { from: fromDay, to: toDay },
    byCampaign: byCampaign.map((r) => r.row),
    bySource: bySource.map((r) => r.row),
    summary: {
      leadsClosed: leadsClosed.length,
      ...totalSales(credited),
      salesWithoutLead: salesInRange.length - credited.length,
      topCampaign: top(byCampaign),
      topSource: top(bySource),
    },
  };
}
