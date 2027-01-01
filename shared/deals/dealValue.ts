/**
 * What a deal is worth: the agreed price, or the offer until there is one.
 *
 * ONE rule for every figure that adds up open deals. Today read the offer
 * alone, the Deals header the agreed price alone, and the Deals card the offer
 * first, so the same three deals came to $30K, $12K and $30,000
 * (2026-12-31). `dealValueCentsSql` in server/storage/dealValueSql.ts is the
 * same rule for a read that sums in the database.
 */
import { centsFromDecimal } from "../finance/cents";
import { ACTIVE_DEAL_STATUSES } from "../lifecycle/pipeline-status";

/** The two amounts of a deal row, as the database (text) or a screen (number) holds them. */
export interface DealAmounts {
  acceptedAmount?: string | number | null;
  offerAmount?: string | number | null;
}

/** The deal's value in cents; null when it has no price yet. An amount left at 0 is not a price. */
export function dealValueCents(deal: DealAmounts): number | null {
  for (const amount of [deal.acceptedAmount, deal.offerAmount]) {
    const cents = centsFromDecimal(amount);
    if (cents > 0) return cents;
  }
  return null;
}

/** The deals still open, what they add up to, and how many of them have no price to add. */
export function openDealsValue(deals: ReadonlyArray<DealAmounts & { status?: string | null }>): {
  count: number;
  cents: number;
  withoutPrice: number;
} {
  const open = deals.filter((d) => (ACTIVE_DEAL_STATUSES as readonly string[]).includes(d.status ?? ""));
  const values = open.map(dealValueCents);
  return {
    count: open.length,
    cents: values.reduce<number>((sum, cents) => sum + (cents ?? 0), 0),
    withoutPrice: values.filter((cents) => cents === null).length,
  };
}
