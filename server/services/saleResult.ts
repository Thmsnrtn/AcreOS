/**
 * What one property's sale made, for the property's own page and for the
 * patterns learned from closed deals. The figure comes from `saleProfit`, the
 * calculation behind the Finance cards, so they can't give different answers.
 */
import { recordedCents } from "@shared/outcomes/customerOutcome";
import { saleProfit, type SaleProfit } from "@shared/outcomes/saleProfit";
import { readRehabCosts } from "../storage/rehabCosts";
import { closedDealsForOutcome } from "./growth/customerOutcome";

/** Null when the sale price or the purchase price isn't recorded: there is nothing to compare. */
export async function saleResultFor(
  organizationId: number,
  property: { id: number; purchasePrice: string | null },
  salePrice: string | null | undefined,
): Promise<SaleProfit | null> {
  const salePriceCents = recordedCents(salePrice);
  if (salePriceCents === null) return null;
  const [rehabs, closed] = await Promise.all([readRehabCosts(organizationId), closedDealsForOutcome(organizationId)]);
  const rehab = rehabs.get(property.id);
  const purchasePriceCents = recordedCents(property.purchasePrice) ?? rehab?.purchasePriceCents ?? null;
  if (purchasePriceCents === null) return null;
  const closingOn = (type: string) =>
    closed
      .filter((d) => d.propertyId === property.id && d.type === type && !d.assignedAway)
      .map((d) => recordedCents(d.closingCosts))
      .find((cents) => cents !== null) ?? null;
  return saleProfit({
    salePriceCents,
    purchasePriceCents,
    buyClosingCents: closingOn("acquisition"),
    sellClosingCents: closingOn("disposition"),
    rehab,
  });
}
