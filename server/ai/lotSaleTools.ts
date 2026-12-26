/**
 * Pax lot-sale record (subdivider / developer bar item (c), record-change half).
 *
 *   record_lot_sale — the Pax twin of POST /api/lots/:childId/realize-cogs
 *   (routes-lot-basis.ts, SD-4): records that one lot of a subdivided parcel
 *   sold, at the sale price and closing date the operator states. Exactly as
 *   the route does, it books the lot's allocated basis as its cost of goods
 *   (inventory, not depreciation — `realizeCogs`), marks the lot sold, and
 *   takes the lot's listings off the market (DEFECT-0181).
 *
 * It sits in APPROVAL_REQUIRED_TOOLS (server/services/approvalKernel.ts): it
 * runs only on the approval kernel's human-approved replay, never on Pax's
 * word, because it marks a property sold and withdraws its listings. The
 * kernel's witnessed audit is the receipt.
 *
 * Where it is stricter than the route, on purpose:
 *  - a lot whose sale is already recorded is refused, not overwritten — a
 *    recorded sale is a fact, and changing it is not this tool's act;
 *  - a lot under a redeemable tax position is refused, through the same
 *    `taxHoldRefusal` the land-exit routes use;
 *  - the closing date must be a real calendar date (YYYY-MM-DD); with none
 *    given it is refused rather than defaulted to today.
 *
 * WHAT THIS NEVER DOES: it moves no money, files nothing with a county,
 * contacts no buyer and sends nothing. The figures are the operator's
 * statement of a closing that happened outside AcreOS. The organization
 * always comes from the session (`orgId`), never from a model-supplied
 * argument.
 */
import { and, eq, isNull } from "drizzle-orm";
import { lotBasisAllocations, properties } from "@shared/schema";
import { realizeCogs } from "@shared/subdivision/basisAllocation";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { clock } from "../utils/clock";

export type LotSaleOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const NOTHING = "Nothing was recorded on the lot";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function wholeId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,10}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

/** A real calendar date: Feb 30 does not survive the round trip. */
function calendarDate(v: unknown): string | null {
  if (typeof v !== "string" || !DATE.test(v)) return null;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

const refuse = (why: string, unlock: string): LotSaleOutcome => ({ ok: false, refusal: { what: NOTHING, why, unlock } });

export async function paxRecordLotSale(orgId: number, args: Record<string, unknown>): Promise<LotSaleOutcome> {
  const lotId = wholeId(args.lot_id);
  if (lotId === null) {
    return refuse(
      "A lot is identified by its whole-number id from the property list, not an address or an APN",
      "Ask me to list your properties and use the lot's id",
    );
  }
  const salePriceCents = typeof args.sale_price_cents === "number" ? args.sale_price_cents : Number(args.sale_price_cents);
  const closingDate = calendarDate(args.closing_date);
  if (!Number.isSafeInteger(salePriceCents) || salePriceCents < 0 || closingDate === null) {
    return refuse(
      "A lot sale needs the sale price in whole cents (zero or more) and the real closing date (YYYY-MM-DD)",
      "Give the sale price and the closing date, then ask me again",
    );
  }

  const { db } = await import("../db");
  const { liveProperty } = await import("../storage/liveBook");

  // A deleted lot cannot be sold: recording a sale would bring it back into the book.
  const [lot] = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.id, lotId), eq(properties.organizationId, orgId), liveProperty()))
    .limit(1);
  if (!lot) {
    return refuse("No lot with that id is in this account", "Ask me to list your properties and pick the lot you mean");
  }

  const [alloc] = await db
    .select()
    .from(lotBasisAllocations)
    .where(and(eq(lotBasisAllocations.childParcelId, lot.id), eq(lotBasisAllocations.organizationId, orgId)))
    .limit(1);
  if (!alloc) {
    return refuse(
      "This lot has no allocated basis, so its cost of goods cannot be booked",
      "Run the basis allocation on the parent parcel first, then ask me again",
    );
  }
  if (alloc.realizedAt) {
    return refuse(
      "A sale is already recorded for this lot; a recorded sale is not overwritten",
      "Ask me what is recorded for the lot instead",
    );
  }

  const { taxHoldRefusal } = await import("../services/tax/landExit");
  const hold = await taxHoldRefusal(orgId, lot.id, "A lot sale");
  if (hold) return refuse(hold.message, "Record the sale once the tax position is resolved");

  // COGS = the lot's allocated basis; gain = sale − COGS. The pure engine owns this.
  const { cogsCents, gainCents } = realizeCogs({ allocatedBasisCents: alloc.allocatedBasisCents, salePriceCents });
  const now = clock.now();

  const [updated] = await db
    .update(lotBasisAllocations)
    .set({ realizedAt: now, realizedSalePriceCents: salePriceCents, realizedCogsCents: cogsCents, updatedAt: now })
    .where(and(eq(lotBasisAllocations.id, alloc.id), eq(lotBasisAllocations.organizationId, orgId), isNull(lotBasisAllocations.realizedAt)))
    .returning();
  if (!updated) {
    return refuse(
      "A sale is already recorded for this lot; a recorded sale is not overwritten",
      "Ask me what is recorded for the lot instead",
    );
  }

  await db
    .update(properties)
    .set({ status: "sold", soldPrice: String(salePriceCents / 100), soldDate: new Date(`${closingDate}T00:00:00.000Z`), updatedAt: now })
    .where(and(eq(properties.id, lot.id), eq(properties.organizationId, orgId)));
  // A sold lot comes off the market (DEFECT-0181), as the route does.
  const { withdrawListingsForUnheldProperty } = await import("../services/listingWithdrawal");
  const withdrawn = await withdrawListingsForUnheldProperty(orgId, lot.id, "sold");

  return {
    ok: true,
    data: {
      message:
        "Recorded the lot's sale, as approved. The lot is marked sold and its listings are off the market. " +
        "This records a closing the operator reported — Eighty Chains moved no money, filed nothing and contacted no one.",
      lotId: lot.id,
      subdividedFromParcelId: alloc.parentParcelId,
      sale: { salePriceCents, closingDate, cogsCents, gainCents },
      listingsWithdrawn: withdrawn,
    },
  };
}

export function lotSaleOutcomeToResult(o: LotSaleOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
