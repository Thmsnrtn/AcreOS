/**
 * Lot-pricing DB loads, shared by the lot-pricing route
 * (server/routes-lot-pricing.ts: preview and lock) and Pax's preview
 * (server/ai/lotPricingPreviewTools.ts), so both price the same lots from the
 * same facts. Moved here unchanged from the route.
 */
import { and, eq, asc } from "drizzle-orm";
import { db } from "../../db";
import { properties } from "@shared/schema";
import { deriveBasePerAcreCents as deriveBasePerAcreCentsPure } from "@shared/subdivision/lotPricing";
import { liveProperty } from "../../storage/liveBook";

export interface ChildFacts {
  id: number;
  childLotNumber: string | null;
  sizeAcres: number;
  attributes: Record<string, number | string | boolean>;
}

/**
 * Pull child-lot rows + extract per-lot facts the rules engine evaluates.
 * Facts come from:
 *   - properties columns (sizeAcres → 'acres', zoning → 'zoning')
 *   - properties.dueDiligenceData.pricingFacts (operator-typed, jsonb):
 *       { corner?: bool, frontage?: number, water_feature?: bool,
 *         cul_de_sac?: bool, view?: string, wooded?: bool }
 */
export async function loadChildFacts(orgId: number, parentId: number): Promise<ChildFacts[]> {
  const rows = await db
    .select({
      id: properties.id,
      childLotNumber: properties.childLotNumber,
      sizeAcres: properties.sizeAcres,
      zoning: properties.zoning,
      dd: properties.dueDiligenceData,
    })
    .from(properties)
    .where(and(
      eq(properties.organizationId, orgId),
      eq(properties.parentParcelId, parentId),
      // A deleted lot is not priced, previewed or listed.
      liveProperty(),
    ))
    .orderBy(asc(properties.childLotNumber));

  return rows.map((r) => {
    const acres = parseFloat(r.sizeAcres ?? "0") || 0;
    // pricingFacts is operator-typed jsonb, not part of the column's declared
    // type (see the doc comment above), so it is read through this narrow shape.
    const dd = (r.dd ?? {}) as { pricingFacts?: Record<string, number | string | boolean> };
    const facts = dd.pricingFacts ?? {};
    return {
      id: r.id,
      childLotNumber: r.childLotNumber,
      sizeAcres: acres,
      attributes: {
        acres,
        zoning: r.zoning ?? "",
        ...facts,
      },
    };
  });
}

// evaluateRules + the premium-grid math + the base-per-acre derivation live in
// the pure, behaviourally-tested engine (@shared/subdivision/lotPricing). The
// route and Pax's preview DELEGATE to it; these DB loads are shared by both.

export async function deriveBasePerAcreCents(
  orgId: number,
  parentId: number,
  rules: { basePriceSource: string; fixedPerAcreCents: number | null },
): Promise<number | null> {
  // Fixed-rate base needs no parent load — short-circuit before the DB hit.
  if (rules.basePriceSource === "fixed_per_acre" && rules.fixedPerAcreCents) {
    return rules.fixedPerAcreCents;
  }
  // Pull the parent and let the pure engine derive — or REFUSE — the base off the
  // parent's OWN market value / purchase price ÷ acreage. Never a residential comp.
  const [p] = await db
    .select({
      marketValue: properties.marketValue,
      purchasePrice: properties.purchasePrice,
      sizeAcres: properties.sizeAcres,
    })
    .from(properties)
    .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
  if (!p) return null;

  return deriveBasePerAcreCentsPure({
    source: rules.basePriceSource,
    fixedPerAcreCents: rules.fixedPerAcreCents,
    marketValueCents: Math.round((parseFloat(p.marketValue ?? "0") || 0) * 100),
    purchasePriceCents: Math.round((parseFloat(p.purchasePrice ?? "0") || 0) * 100),
    acres: parseFloat(p.sizeAcres ?? "0") || 0,
  });
}
