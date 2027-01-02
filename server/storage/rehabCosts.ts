/**
 * What each of an organization's rehab projects recorded, by property (one
 * project per property: rehabs_property_uk). The Finance page takes these off
 * a sale (shared/outcomes/saleProfit.ts).
 *
 * Spend comes from the project's lines and holding costs from its entries, the
 * same rows the project's page adds up. contractor_payments is left out on
 * purpose: it says who was paid, for the 1099, and the same money is already in
 * the lines.
 *
 * A project whose property was deleted is still read here: money that was spent
 * stays in the books. Only a deleted project isn't, and that had none.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { liveRehab } from "./liveRehabs";
import { rehabHoldingCostEntries, rehabLineItems, rehabs } from "@shared/schema";
import type { RehabCosts } from "@shared/outcomes/saleProfit";

export async function readRehabCosts(organizationId: number): Promise<Map<number, RehabCosts>> {
  const projects = await db.select().from(rehabs).where(and(eq(rehabs.organizationId, organizationId), liveRehab()));
  if (projects.length === 0) return new Map();
  const [lines, entries] = await Promise.all([
    db
      .select({ rehabId: rehabLineItems.rehabId, cents: rehabLineItems.spentCents })
      .from(rehabLineItems)
      .where(eq(rehabLineItems.organizationId, organizationId)),
    db
      .select({ rehabId: rehabHoldingCostEntries.rehabId, cents: rehabHoldingCostEntries.amountCents })
      .from(rehabHoldingCostEntries)
      .where(eq(rehabHoldingCostEntries.organizationId, organizationId)),
  ]);
  const byProject = new Map<string, RehabCosts>();
  const byProperty = new Map<number, RehabCosts>();
  for (const r of projects) {
    const sold = r.realizedRecordedAt !== null;
    const costs: RehabCosts = {
      salePriceCents: sold ? r.realizedSalePriceCents : null,
      saleDate: sold ? r.realizedClosingDate : null,
      sellingCostsCents: sold ? r.realizedSellingCostsCents : null,
      purchasePriceCents: r.purchasePriceCents,
      purchaseClosingCents: r.purchaseClosingCents,
      rehabSpentCents: 0,
      rehabLineCount: 0,
      holdingEntriesTotalCents: 0,
      holdingEntryCount: 0,
    };
    byProject.set(r.id, costs);
    byProperty.set(r.propertyId, costs);
  }
  for (const l of lines) {
    const costs = byProject.get(l.rehabId);
    if (costs) { costs.rehabSpentCents += l.cents; costs.rehabLineCount++; }
  }
  for (const e of entries) {
    const costs = byProject.get(e.rehabId);
    if (costs) { costs.holdingEntriesTotalCents += e.cents; costs.holdingEntryCount++; }
  }
  return byProperty;
}

/**
 * What the priced line items of each project add up to, by project id. Feeds
 * `rehabBudget` (shared/rehab/budget.ts); a project with no lines isn't in it.
 */
export async function pricedLineTotals(organizationId: number, rehabId?: string): Promise<Map<string, number>> {
  const rows = await db
    .select({ rehabId: rehabLineItems.rehabId, cents: sql<string>`SUM(${rehabLineItems.budgetCents})` })
    .from(rehabLineItems)
    .where(and(
      eq(rehabLineItems.organizationId, organizationId),
      rehabId === undefined ? undefined : eq(rehabLineItems.rehabId, rehabId),
    ))
    .groupBy(rehabLineItems.rehabId);
  return new Map(rows.map((r) => [r.rehabId, Number(r.cents)]));
}
