/**
 * What the Analytics tabs say about their sales figures (server/storage/closedSales.ts).
 */

/** What a sale is, wherever the word heads a figure. */
export const SALES_MEAN =
  "Sales are what buyers paid on your closed sale deals, before any costs. Contracts you assigned to a buyer are not sales, so they are left out.";

/** Whose sale it is, on the tabs that go by lead. */
export const SALES_BY_LEAD = "Each sale counts once, for the lead you bought the property from.";

const sales = (n: number) => `${n} ${n === 1 ? "sale" : "sales"}`;

/** The sales a figure could not count, each with the reason. Empty when it counted them all. */
export function salesLeftOut(missing: { withoutPrice: number; withoutLead?: number; withoutMember?: number }): string[] {
  const out: string[] = [];
  if (missing.withoutPrice > 0) out.push(`${sales(missing.withoutPrice)} left out: no sale price recorded.`);
  if (missing.withoutLead) out.push(`${sales(missing.withoutLead)} left out: no seller lead on the property.`);
  if (missing.withoutMember) out.push(`${sales(missing.withoutMember)} with no team member on the deal: in the total, on nobody's line.`);
  return out;
}

/** Null is a sale nobody recorded a price for. It is not $0. */
export const salesText = (amount: number | null, format: (n: number) => string): string =>
  amount === null ? "Not recorded" : format(amount);
