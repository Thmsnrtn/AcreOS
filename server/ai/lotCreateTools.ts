/**
 * Pax lot creation (subdivider / developer bar item (c), record-change half).
 *
 *   create_subdivision_lots — the Pax twin of POST /api/parcels/:id/lots
 *   (routes-subdivisions.ts, SD-2): splits one parent parcel into the child
 *   lots the operator names, each with its lot number and acreage. Exactly as
 *   the route does with its default `inheritFromParent: true`, every lot takes
 *   the parent's county and state, the parent's zoning unless the lot names
 *   its own, and the parent's land status only when it is a real one (a legacy
 *   free-text value folds to "unknown"). A lot with no APN gets the route's
 *   placeholder, `<parent APN>-LOT-<number>`, and the result says which APNs
 *   are placeholders.
 *
 * It sits in APPROVAL_REQUIRED_TOOLS (server/services/approvalKernel.ts): it
 * runs only on the approval kernel's human-approved replay, never on Pax's
 * word, because it adds properties to the account's book. The kernel's
 * witnessed audit is the receipt.
 *
 * Where it is stricter than the route, on purpose:
 *  - a deleted parent parcel is refused (the route reads the parent without
 *    the live-book filter);
 *  - a lot number used twice in the ask, or already used by a live lot of the
 *    same parent, is refused — the route would write a second "Lot 3";
 *  - a named subdivision plan must be a plan of THIS parent in THIS account —
 *    the route stores any well-formed id it is given;
 *  - the tax hold is checked through the same `taxHoldRefusal` the route's
 *    `refuseRedeemableDeedSpend` uses, in the same words.
 *
 * WHAT THIS NEVER DOES: it records no plat, files nothing with a county or an
 * assessor, lists nothing for sale and contacts no one. It moves no money and
 * allocates no basis. The organization always comes from the session
 * (`orgId`), never from a model-supplied argument.
 */
import { and, eq, inArray } from "drizzle-orm";
import { properties, subdivisionPlans, landStatusSchema } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { logger } from "../utils/logger";

export type LotCreateOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const NOTHING = "No lots were created";
/** The route's own batch limit (createLotsBatchSchema). */
export const MAX_LOTS_PER_ASK = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refuse = (why: string, unlock: string): LotCreateOutcome => ({ ok: false, refusal: { what: NOTHING, why, unlock } });

function wholeId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,10}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : null;
}

function optionalText(v: unknown, max: number): string | null | undefined {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (t.length === 0) return null;
  return t.length <= max ? t : undefined;
}

interface LotAsk {
  lotNumber: string;
  sizeAcres: number;
  apn: string | null;
  address: string | null;
  zoning: string | null;
  listPriceCents: number | null;
}

/** One lot of the ask, or the reason it cannot be read. */
function readLot(raw: unknown, index: number): LotAsk | string {
  const at = `Lot ${index + 1} in the ask`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `${at} is not a lot`;
  const l = raw as Record<string, unknown>;
  const lotNumber = typeof l.lot_number === "number" && Number.isFinite(l.lot_number) ? String(l.lot_number) : typeof l.lot_number === "string" ? l.lot_number.trim() : "";
  if (lotNumber.length === 0 || lotNumber.length > 64) return `${at} has no lot number`;
  const sizeAcres = typeof l.size_acres === "number" ? l.size_acres : typeof l.size_acres === "string" && l.size_acres.trim() !== "" ? Number(l.size_acres) : NaN;
  if (!Number.isFinite(sizeAcres) || sizeAcres <= 0) return `${at} (${lotNumber}) has no acreage above zero`;
  const apn = optionalText(l.apn, 128);
  const address = optionalText(l.address, 500);
  const zoning = optionalText(l.zoning, 64);
  if (apn === undefined || address === undefined || zoning === undefined) return `${at} (${lotNumber}) has an APN, address or zoning that is not plain text of a sensible length`;
  let listPriceCents: number | null = null;
  if (l.list_price_cents !== undefined && l.list_price_cents !== null) {
    const c = typeof l.list_price_cents === "number" ? l.list_price_cents : Number(l.list_price_cents);
    if (!Number.isSafeInteger(c) || c < 0) return `${at} (${lotNumber}) has a list price that is not whole cents of zero or more`;
    listPriceCents = c;
  }
  return { lotNumber, sizeAcres, apn, address, zoning, listPriceCents };
}

export async function paxCreateSubdivisionLots(orgId: number, args: Record<string, unknown>): Promise<LotCreateOutcome> {
  const parentId = wholeId(args.parent_parcel_id);
  if (parentId === null) {
    return refuse(
      "A parent parcel is identified by its whole-number id from the property list, not an address or an APN",
      "Ask me to list your properties and use the parcel's id",
    );
  }
  if (!Array.isArray(args.lots) || args.lots.length === 0 || args.lots.length > MAX_LOTS_PER_ASK) {
    return refuse(
      `A split needs between 1 and ${MAX_LOTS_PER_ASK} lots, each with its lot number and acreage`,
      "Name the lots with their numbers and acreage, then ask me again",
    );
  }
  const lots: LotAsk[] = [];
  for (const [i, raw] of args.lots.entries()) {
    const lot = readLot(raw, i);
    if (typeof lot === "string") return refuse(lot, "Correct that lot, then ask me again");
    lots.push(lot);
  }
  const seen = new Set<string>();
  for (const l of lots) {
    if (seen.has(l.lotNumber)) return refuse(`The ask names lot "${l.lotNumber}" twice`, "Give each lot its own number, then ask me again");
    seen.add(l.lotNumber);
  }
  let planId: string | null = null;
  if (args.subdivision_plan_id !== undefined && args.subdivision_plan_id !== null && args.subdivision_plan_id !== "") {
    if (typeof args.subdivision_plan_id !== "string" || !UUID.test(args.subdivision_plan_id.trim())) {
      return refuse("That is not a subdivision plan id", "Leave the plan out, or ask me for the parcel's plans and use one of their ids");
    }
    planId = args.subdivision_plan_id.trim();
  }

  const { db } = await import("../db");
  const { liveProperty } = await import("../storage/liveBook");

  // A deleted parcel is not split: its lots would bring it back into the book.
  const [parent] = await db
    .select()
    .from(properties)
    .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId), liveProperty()))
    .limit(1);
  if (!parent) {
    return refuse("No parcel with that id is in this account", "Ask me to list your properties and pick the parcel you mean");
  }

  if (planId !== null) {
    const [plan] = await db
      .select({ id: subdivisionPlans.id })
      .from(subdivisionPlans)
      .where(and(eq(subdivisionPlans.id, planId), eq(subdivisionPlans.organizationId, orgId), eq(subdivisionPlans.parentParcelId, parentId)))
      .limit(1);
    if (!plan) {
      return refuse("No subdivision plan with that id is recorded for this parcel", "Leave the plan out, or ask me for this parcel's plans and use one of their ids");
    }
  }

  const taken = await db
    .select({ childLotNumber: properties.childLotNumber })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), eq(properties.parentParcelId, parentId), inArray(properties.childLotNumber, lots.map((l) => l.lotNumber)), liveProperty()));
  if (taken.length > 0) {
    const names = [...new Set(taken.map((t) => t.childLotNumber))].join(", ");
    return refuse(`This parcel already has a lot numbered ${names}`, "Use lot numbers the parcel does not have yet, then ask me again");
  }

  // V-Tax-1 T4b: no lot split on a parcel still held by a tax position — the route's gate, in the route's words.
  const { taxHoldRefusal } = await import("../services/tax/landExit");
  const hold = await taxHoldRefusal(orgId, parentId, "Splitting the parcel into lots");
  if (hold) return refuse(hold.message, "Split the parcel once the tax position is resolved");

  // As the route does with inheritFromParent: a real parent land status is
  // copied; a legacy free-text one folds to "unknown", the automation-blocking default.
  const landStatus = landStatusSchema.safeParse(parent.landStatus).success ? parent.landStatus : "unknown";
  const inserts = lots.map((lot) => ({
    organizationId: orgId,
    parentParcelId: parentId,
    subdivisionPlanId: planId,
    childLotNumber: lot.lotNumber,
    apn: lot.apn ?? `${parent.apn}-LOT-${lot.lotNumber}`,
    county: parent.county,
    state: parent.state,
    address: lot.address,
    sizeAcres: String(lot.sizeAcres),
    zoning: lot.zoning ?? parent.zoning ?? null,
    landStatus,
    status: "owned",
    listPrice: lot.listPriceCents != null ? String(lot.listPriceCents / 100) : null,
  }));

  const created = await db.insert(properties).values(inserts).returning({
    id: properties.id,
    childLotNumber: properties.childLotNumber,
    apn: properties.apn,
  });

  logger.info("[pax] created child lots on an approved ask", { orgId, parentId, count: created.length });

  const placeholder = new Set(lots.filter((l) => l.apn === null).map((l) => l.lotNumber));
  return {
    ok: true,
    data: {
      message:
        `Created ${created.length} lot${created.length === 1 ? "" : "s"} under the parcel, as approved. ` +
        "These are records in this account only — AcreOS recorded no plat, filed nothing with the county or assessor, listed nothing for sale and contacted no one.",
      parentParcelId: parentId,
      subdivisionPlanId: planId,
      lots: created.map((c) => ({
        lotId: c.id,
        lotNumber: c.childLotNumber,
        apn: c.apn,
        apnIsPlaceholder: placeholder.has(c.childLotNumber ?? ""),
      })),
      caveats: [
        ...(placeholder.size > 0
          ? ["Lots without an APN carry a placeholder (<parent APN>-LOT-<number>) until the assessor assigns one; replace it then."]
          : []),
        "No basis is allocated to the new lots yet; run the basis allocation on the parent before recording any lot's sale.",
      ],
    },
  };
}

export function lotCreateOutcomeToResult(o: LotCreateOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
