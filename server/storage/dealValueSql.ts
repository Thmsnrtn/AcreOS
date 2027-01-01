/**
 * `dealValueCents` (shared/deals/dealValue.ts) for a read that sums in the
 * database: the agreed price, else the offer, in whole cents; NULL when
 * neither is above zero. openDealsAreWorthOneFigure.realdb.test.ts holds the
 * two to the same answers.
 */
import { sql, type SQL } from "drizzle-orm";
import { deals } from "@shared/schema";

// greatest() passes over a NULL, so a missing amount becomes 0 and then NULL again.
export const dealValueCentsSql = (): SQL<string | null> =>
  sql<string | null>`coalesce(nullif(greatest(round(${deals.acceptedAmount} * 100), 0), 0), nullif(greatest(round(${deals.offerAmount} * 100), 0), 0))`;
