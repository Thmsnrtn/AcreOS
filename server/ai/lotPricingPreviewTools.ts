/**
 * Pax lot-pricing preview (subdivider / developer bar item (c), read half).
 *
 *   preview_lot_pricing — the Pax twin of
 *   POST /api/parcels/:id/pricing-rules/preview (routes-lot-pricing.ts): the
 *   asking-price grid the parcel's stored ruleset would produce today. It runs
 *   the route's own loads (`loadChildFacts`, `deriveBasePerAcreCents`, shared
 *   in server/services/subdivision/lotPricingFacts.ts) and the same pure engine
 *   (`computeLotPricingGrid`), so Pax and the preview screen give the same grid.
 *
 * It WRITES NOTHING: it does not lock the grid, set any lot's list price,
 * list a lot or record a decision. A preview is not a price — only a lock is.
 * A parcel with no ruleset, or whose base price cannot be derived, is refused
 * with the reason; no figure is ever estimated here. The organization always
 * comes from the session (`orgId`), never from a model-supplied argument.
 */
import { and, eq } from "drizzle-orm";
import { lotPricingRules } from "@shared/schema";
import { computeLotPricingGrid } from "@shared/subdivision/lotPricing";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";

export type LotPricingPreviewOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const NOTHING = "I did not preview the lot prices";

const COVERAGE =
  "Coverage: the lots recorded under this parcel in THIS account and the pricing ruleset stored for it. " +
  "It does not include anything filed with or held by the county, market comparables, or another account's records.";

function wholeId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,10}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

const refuse = (why: string, unlock: string): LotPricingPreviewOutcome => ({ ok: false, refusal: { what: NOTHING, why, unlock } });

export async function paxPreviewLotPricing(orgId: number, parcelIdRaw: unknown): Promise<LotPricingPreviewOutcome> {
  const parcelId = wholeId(parcelIdRaw);
  if (parcelId === null) {
    return refuse(
      "A parcel is identified by its whole-number id from the property list, not an address or an APN",
      "Ask me to list your properties and use the parent parcel's id",
    );
  }

  const { loadOrgProperty } = await import("../services/underwriting/verticalDecision");
  const parcel = await loadOrgProperty(orgId, parcelId);
  if (!parcel) {
    return refuse("No parcel with that id is in this account", "Ask me to list your properties and pick the parent parcel you mean");
  }

  const { db } = await import("../db");
  const [rules] = await db
    .select()
    .from(lotPricingRules)
    .where(and(eq(lotPricingRules.organizationId, orgId), eq(lotPricingRules.parentParcelId, parcel.id)))
    .limit(1);
  if (!rules) {
    return refuse(
      "No lot-pricing ruleset is recorded for this parcel, so there is nothing to compute a grid from",
      "Set the pricing rules on the parcel's lot-pricing screen first, then ask me again",
    );
  }

  const { loadChildFacts, deriveBasePerAcreCents } = await import("../services/subdivision/lotPricingFacts");
  const basePerAcre = await deriveBasePerAcreCents(orgId, parcel.id, rules);
  if (basePerAcre === null) {
    return refuse(
      "The base price per acre cannot be derived: the parcel has no market value or purchase price with acreage, and the ruleset sets no fixed price per acre",
      "Record the parcel's value and acreage, or set a fixed price per acre in the ruleset, then ask me again",
    );
  }

  const facts = await loadChildFacts(orgId, parcel.id);
  const grid = computeLotPricingGrid(basePerAcre, facts, rules.rules ?? []);

  return {
    ok: true,
    data: {
      parcelId: parcel.id,
      basePerAcreCents: basePerAcre,
      basePriceSource: rules.basePriceSource,
      lotCount: grid.length,
      totalAskingCents: grid.reduce((s, r) => s + r.askingPriceCents, 0),
      grid: grid.map((r) => ({
        childParcelId: r.childParcelId,
        childLotNumber: r.childLotNumber,
        sizeAcres: r.sizeAcres,
        basePriceCents: r.basePriceCents,
        premiumPct: r.premiumPct,
        askingPriceCents: r.askingPriceCents,
        matchedRules: r.matchedRules,
      })),
      note:
        "This is a preview computed from the stored ruleset — nothing is locked and no lot's list price changed. " +
        "Call it a preview, never the lots' prices; only a lock on the lot-pricing screen sets them." +
        (grid.length === 0 ? " No live lots are recorded under this parcel, so the grid is empty — say so." : ""),
      coverage: COVERAGE,
    },
  };
}

export function lotPricingPreviewOutcomeToResult(o: LotPricingPreviewOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
