/**
 * Subdivider vertical SD-2 — per-lot pipeline (parent → children).
 *
 * Brigid's deal-killer (brigid-subdivider.md §3): "Once the plat records,
 * I have eighteen lots. Lot 1 might be under contract to a buyer. Lot 7
 * is listed. Lot 12 is being held back. […] Each of those lots is in its
 * own pipeline stage, with its own price, its own buyer, its own closing
 * date. […] But there is no parent/child relationship in the schema."
 *
 * SD-1 added properties.parent_parcel_id; this PR exposes:
 *
 *   GET  /api/parcels/:id/subdivision      — parent rollup (lots + metrics)
 *   POST /api/parcels/:id/lots             — create N child lots in one shot
 *   POST /api/parcels/:id/lots/single      — create one child lot
 *   PATCH /api/lots/:childId               — edit child lot fields
 *   DELETE /api/lots/:childId              — detach child (set parent_id null)
 *
 * The parent rollup folds in:
 *   - all child lots (with status, price, buyer, days-on-market)
 *   - aggregate metrics: parent basis, sold-lot proceeds, remaining acres,
 *     blended cost-per-remaining-acre, breakeven. Both use the lots' part of
 *     the parcel's cost; the land not in a lot keeps its own part, by acres
 *   - status counts (held / listed / under_contract / sold)
 */

import { withdrawListingsForUnheldProperty } from "./services/listingWithdrawal";
import type { Express, Response } from "express";
import { randomBytes } from "crypto";
import { z } from "zod";
import { and, eq, sql, asc } from "drizzle-orm";
import { db } from "./db";
import { properties, lotBasisAllocations, notes, leads, landStatusSchema } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";
import { lotSale, type LotSale } from "./services/subdivision/lotSales";
import { lotsBeingSold, recordedCents, splitFromRows } from "./services/subdivision/lotCosts";
import type { ParcelCostSplit } from "@shared/subdivision/basisAllocation";
import { logger } from "./utils/logger";
import { clock } from "./utils/clock";
import { zoneTodayIso } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";
import { refuseRedeemableDeedSpend } from "./services/tax/landExit";
import { checkUsury } from "./services/usury";
import { liveNote } from "./storage/liveNotes";
import { liveProperty, livePropertyAs } from "./storage/liveBook";

// ----------------------------------------------------------------------------
// Validation
// ----------------------------------------------------------------------------

const createLotSchema = z.object({
  childLotNumber: z.string().min(1).max(64),
  sizeAcres: z.coerce.number().positive(),
  apn: z.string().min(1).optional(),    // pre-recording APNs may be unknown
  address: z.string().optional(),
  zoning: z.string().optional(),
  listPrice: z.coerce.number().nonnegative().optional(),
  notes: z.string().optional(),
});

const createLotsBatchSchema = z.object({
  lots: z.array(createLotSchema).min(1).max(200),
  inheritFromParent: z.boolean().default(true),  // copy county/state/zoning
  subdivisionPlanId: z.string().uuid().optional(),
});

/** "Lot 3", "Lot3", "Lot No. 3", "lot #3", "03" and "3" are one lot. "2-3" and "Block B Lot 3" are others. */
function lotKey(lotNumber: string): string {
  const typed = lotNumber.trim().toLowerCase().replace(/\s+/g, " ");
  return typed.replace(/^lot(?:\b[ .:-]*(?:(?:no|number)\b[ .:-]*)?|(?=\d))/, "").replace(/^# ?/, "").replace(/^0+(?=\d)/, "") || typed;
}

/** The lots asked for that are already there, or asked for twice, as they were typed. */
function repeatedLots(asked: string[], existing: Array<string | null>): string[] {
  const seen = new Set(existing.flatMap((n) => (n ? [lotKey(n)] : [])));
  return asked.filter((n) => {
    const key = lotKey(n);
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });
}

// Seller-financing terms accompanying a child-lot sale. When present and
// status flips to "sold", the LOT → NOTE bridge auto-creates a `notes`
// row using the buyer as borrower and the child lot as collateral. This
// is step 9 of Brigid's literal workflow ("contract closes seller-financed
// → I now hold paper, not cash").
const lotSellerFinancingSchema = z.object({
  sellerFinanced: z.literal(true),
  // Sale price (dollars) — falls back to the lot's listPrice/soldPrice if
  // omitted. Used as the originalPrincipal denominator.
  salePrice: z.coerce.number().positive().optional(),
  downPayment: z.coerce.number().nonnegative().default(0),
  interestRate: z.coerce.number().positive(),  // annual % (e.g. 9.5)
  termMonths: z.coerce.number().int().min(1).max(1200),
  startDate: z.string().min(1),                 // ISO date
  firstPaymentDate: z.string().min(1),          // ISO date
  monthlyPayment: z.coerce.number().positive().optional(), // computed if absent
  paymentMethod: z.string().max(40).optional(),
  notes: z.string().max(2000).optional(),
});

const editLotSchema = z.object({
  childLotNumber: z.string().min(1).max(64).optional(),
  sizeAcres: z.coerce.number().positive().optional(),
  status: z.string().min(1).max(48).optional(),
  listPrice: z.coerce.number().nonnegative().optional(),
  buyerId: z.coerce.number().int().positive().nullable().optional(),
  zoning: z.string().optional(),
  address: z.string().optional(),
  notes: z.string().optional(),
  soldPrice: z.coerce.number().nonnegative().optional(),
  soldDate: z.string().optional(),
  sellerFinancing: lotSellerFinancingSchema.optional(),
});

// Pure helper — standard amortized monthly payment.
function calcMonthlyPayment(principal: number, annualRatePct: number, termMonths: number): number {
  if (principal <= 0 || termMonths <= 0) return 0;
  if (annualRatePct <= 0) return principal / termMonths;
  const r = annualRatePct / 100 / 12;
  return (principal * r) / (1 - Math.pow(1 + r, -termMonths));
}

// ----------------------------------------------------------------------------
// Rollup metric helpers
// ----------------------------------------------------------------------------

interface ChildSummary {
  id: number;
  childLotNumber: string | null;
  apn: string;
  sizeAcres: string | null;
  status: string;
  purchasePrice: string | null;
  listPrice: string | null;
  soldPrice: string | null;
  soldDate: Date | null;
  buyerId: number | null;
  daysOnMarket: number | null;
  createdAt: Date | null;
  /** The lot's sale by the rule Finance uses; null while it is unsold. */
  sale: LotSale | null;
}

interface RollupMetrics {
  childCount: number;
  totalChildAcres: number;
  totalParentAcres: number | null;
  parentBasisCents: number | null;
  soldChildCount: number;
  /** Sold lots whose price nobody recorded: their proceeds are unknown, not $0. */
  soldWithoutPriceCount: number;
  /** The recorded sold prices only; short by any lot counted above. */
  soldProceedsCents: number;
  remainingChildCount: number;
  remainingChildAcres: number;
  /** The lots' part of the parcel's cost: all of it, less the land not in a lot. */
  lotsCostCents: number | null;
  /** The land not in a lot, by the recorded acres, with its part of the cost. */
  keptLand: ParcelCostSplit["keptLand"];
  blendedCostPerRemainingAcreCents: number | null;
  // Simple breakeven: cents-still-needed-to-recover-basis at current asking.
  breakevenAtCurrentAskingCents: number | null;
  pipelineCounts: Record<string, number>;
}

function computeRollup(
  parent: Pick<typeof properties.$inferSelect, "purchasePrice" | "sizeAcres">,
  children: ChildSummary[],
  split: ParcelCostSplit,
): RollupMetrics {
  let soldProceedsCents = 0;
  let totalChildAcres = 0;
  let remainingChildAcres = 0;
  let soldChildCount = 0;
  let soldWithoutPriceCount = 0;
  let pendingAskingCents = 0;
  const pipelineCounts: Record<string, number> = {};

  for (const c of children) {
    const acres = parseFloat(c.sizeAcres ?? "0");
    if (Number.isFinite(acres)) totalChildAcres += acres;

    pipelineCounts[c.status] = (pipelineCounts[c.status] ?? 0) + 1;

    // Sold is what the status says. A sold lot with no price used to fall into
    // the unsold branch: its acres stayed "remaining" and its list price stayed
    // in the asking total.
    if (c.sale) {
      soldChildCount++;
      if (c.sale.priceCents !== null) soldProceedsCents += c.sale.priceCents;
      else soldWithoutPriceCount++;
    } else {
      if (Number.isFinite(acres)) remainingChildAcres += acres;
      if (c.listPrice) {
        const ask = Math.round(parseFloat(c.listPrice) * 100);
        if (Number.isFinite(ask)) pendingAskingCents += ask;
      }
    }
  }

  const parentBasisCents = recordedCents(parent.purchasePrice);
  const { lotsCostCents, keptLand } = split;
  const totalParentAcres = parent.sizeAcres ? parseFloat(parent.sizeAcres) : null;

  // Both figures subtract the proceeds, so with a sold price missing they are
  // unknown rather than overstated.
  const proceedsKnown = soldWithoutPriceCount === 0;
  let blendedCostPerRemainingAcreCents: number | null = null;
  if (proceedsKnown && lotsCostCents !== null && remainingChildAcres > 0) {
    const remainingBasis = lotsCostCents - soldProceedsCents;
    blendedCostPerRemainingAcreCents = Math.round(remainingBasis / remainingChildAcres);
  }

  let breakevenAtCurrentAskingCents: number | null = null;
  if (proceedsKnown && lotsCostCents !== null) {
    breakevenAtCurrentAskingCents = lotsCostCents - soldProceedsCents - pendingAskingCents;
  }

  return {
    childCount: children.length,
    totalChildAcres,
    totalParentAcres,
    parentBasisCents,
    soldChildCount,
    soldWithoutPriceCount,
    soldProceedsCents,
    remainingChildCount: children.length - soldChildCount,
    remainingChildAcres,
    lotsCostCents,
    keptLand,
    blendedCostPerRemainingAcreCents,
    breakevenAtCurrentAskingCents,
    pipelineCounts,
  };
}

// ----------------------------------------------------------------------------
// Routes
// ----------------------------------------------------------------------------

export function registerSubdivisionRoutes(app: Express): void {
  // GET /api/parcels/:id/subdivision — full rollup for the parent parcel.
  app.get(
    "/api/parcels/:id/subdivision",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parent parcel id");

        const [parent] = await db
          .select()
          .from(properties)
          .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
        if (!parent) return Errors.notFound(res, "Parcel");

        const childRows = await db
          .select({
            id: properties.id,
            childLotNumber: properties.childLotNumber,
            apn: properties.apn,
            sizeAcres: properties.sizeAcres,
            status: properties.status,
            purchasePrice: properties.purchasePrice,
            listPrice: properties.listPrice,
            soldPrice: properties.soldPrice,
            soldDate: properties.soldDate,
            buyerId: properties.buyerId,
            createdAt: properties.createdAt,
          })
          .from(properties)
          .where(and(
            eq(properties.parentParcelId, parentId),
            eq(properties.organizationId, orgId),
            liveProperty(),
          ))
          .orderBy(asc(properties.childLotNumber), asc(properties.id));

        // What each lot cost: the one split of the parcel's cost (lotCosts.ts).
        const allocs = await db
          .select()
          .from(lotBasisAllocations)
          .where(and(
            eq(lotBasisAllocations.organizationId, orgId),
            eq(lotBasisAllocations.parentParcelId, parentId),
          ));
        const allocByChild = new Map<number, typeof allocs[number]>();
        for (const a of allocs) allocByChild.set(a.childParcelId, a);
        const split = splitFromRows(parent, childRows, allocs);
        const costByChild = new Map(split.lots.map((l) => [l.id, l]));

        const now = clock.nowMs();
        const children: ChildSummary[] = childRows.map((c) => {
          const created = c.createdAt ? new Date(c.createdAt).getTime() : null;
          const sale = lotSale(c, allocByChild.get(c.id), costByChild.get(c.id)?.costCents ?? null);
          return {
            ...c,
            sale,
            soldPrice: c.soldPrice ?? (sale?.priceCents != null ? String(sale.priceCents / 100) : null),
            daysOnMarket:
              c.status === "sold" || !created
                ? null
                : Math.floor((now - created) / 86_400_000),
          };
        });

        const metrics = computeRollup(parent, children, split);

        return res.json({
          parent: {
            id: parent.id,
            apn: parent.apn,
            address: parent.address,
            county: parent.county,
            state: parent.state,
            sizeAcres: parent.sizeAcres,
            purchasePrice: parent.purchasePrice,
            purchaseDate: parent.purchaseDate,
          },
          children: children.map((c) => ({
            ...c,
            allocatedBasisCents: costByChild.get(c.id)?.costCents ?? null,
            allocationMethod: split.method,
            costHow: costByChild.get(c.id)?.how ?? null,
          })),
          metrics,
          costNotes: split.notes,
          unplacedCostCents: split.unplacedCents,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // POST /api/parcels/:id/lots — create N child lots in one batch.
  app.post(
    "/api/parcels/:id/lots",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parent parcel id");

        const parsed = createLotsBatchSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const [parent] = await db
          .select()
          .from(properties)
          .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
        if (!parent) return Errors.notFound(res, "Parent parcel");
        // V-Tax-1 T4b: no lot split on a parcel still held by a tax position.
        if (!(await refuseRedeemableDeedSpend(res, orgId, parentId, "Splitting the parcel into lots"))) return;

        const inheritedDefaults = parsed.data.inheritFromParent
          ? {
              county: parent.county,
              state: parent.state,
              zoning: parent.zoning,
              landStatus: parent.landStatus,
            }
          : null;

        const inserts = parsed.data.lots.map((lot) => ({
          organizationId: orgId,
          parentParcelId: parentId,
          subdivisionPlanId: parsed.data.subdivisionPlanId ?? null,
          childLotNumber: lot.childLotNumber,
          // Pre-recording lots may not have an APN — fall back to a synthetic
          // identifier the operator can replace once the assessor splits.
          apn: lot.apn ?? `${parent.apn}-LOT-${lot.childLotNumber}`,
          county: inheritedDefaults?.county ?? parent.county,
          state: inheritedDefaults?.state ?? parent.state,
          address: lot.address ?? null,
          sizeAcres: String(lot.sizeAcres),
          zoning: lot.zoning ?? inheritedDefaults?.zoning ?? null,
          // A lot inherits its parent's land status — but only a real one. A
          // legacy free-text value on the parent folds to "unknown" (the safe,
          // automation-blocking default) rather than being copied onto N lots.
          landStatus: landStatusSchema.safeParse(inheritedDefaults?.landStatus ?? parent.landStatus).success
            ? (inheritedDefaults?.landStatus ?? parent.landStatus)
            : "unknown",
          status: "owned",
          listPrice: lot.listPrice != null ? String(lot.listPrice) : null,
        }));

        // A lot entered twice takes a share of the basis and counts as unsold
        // land. The parent row is locked so a double click cannot add both.
        const result = await db.transaction(async (tx) => {
          await tx.select({ id: properties.id }).from(properties)
            .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)))
            .for("update");
          const existing = await tx.select({ childLotNumber: properties.childLotNumber }).from(properties)
            .where(and(eq(properties.parentParcelId, parentId), eq(properties.organizationId, orgId), liveProperty()));
          const repeated = repeatedLots(parsed.data.lots.map((l) => l.childLotNumber), existing.map((e) => e.childLotNumber));
          if (repeated.length > 0) return { repeated, created: [] };
          const created = await tx.insert(properties).values(inserts).returning({
            id: properties.id,
            childLotNumber: properties.childLotNumber,
            apn: properties.apn,
          });
          return { repeated, created };
        });
        if (result.repeated.length > 0) {
          return Errors.conflict(
            res,
            `Nothing was added. This parcel can hold each lot number once, and these are repeated: ${result.repeated.join(", ")}.`,
            { code: "LOT_NUMBER_REPEATED", lots: result.repeated },
          );
        }
        const { created } = result;

        logger.info("[SD-2] created child lots", {
          orgId,
          userId,
          parentId,
          count: created.length,
        });

        return res.status(201).json({ created });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // PATCH /api/lots/:childId — edit single child lot.
  app.patch(
    "/api/lots/:childId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const childId = parseInt(routeParam(req.params.childId), 10);
        if (!Number.isFinite(childId)) return Errors.badRequest(res, "Invalid lot id");

        const parsed = editLotSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const updates: Record<string, unknown> = { updatedAt: clock.now() };
        if (parsed.data.childLotNumber !== undefined) updates.childLotNumber = parsed.data.childLotNumber;
        if (parsed.data.sizeAcres !== undefined) updates.sizeAcres = String(parsed.data.sizeAcres);
        if (parsed.data.status !== undefined) updates.status = parsed.data.status;
        if (parsed.data.listPrice !== undefined) updates.listPrice = String(parsed.data.listPrice);
        if (parsed.data.buyerId !== undefined) updates.buyerId = parsed.data.buyerId;
        if (parsed.data.zoning !== undefined) updates.zoning = parsed.data.zoning;
        if (parsed.data.address !== undefined) updates.address = parsed.data.address;
        if (parsed.data.notes !== undefined) updates.description = parsed.data.notes;
        if (parsed.data.soldPrice !== undefined) updates.soldPrice = String(parsed.data.soldPrice);
        if (parsed.data.soldDate !== undefined) updates.soldDate = new Date(parsed.data.soldDate);

        // If status is flipping to "sold" we need the prior row to know if
        // this is the transition that should fire the LOT → NOTE bridge.
        const [existing] = await db
          .select()
          .from(properties)
          .where(and(
            eq(properties.id, childId),
            eq(properties.organizationId, orgId),
          ));
        const viewer = await leadViewerForRequest(req);
        if (!existing || !(await mayOpenRecord(orgId, viewer, { propertyId: childId }))) return Errors.notFound(res, "Lot");
        if (!(await mayOpenRecord(orgId, viewer, { leadId: parsed.data.buyerId }))) return Errors.notFound(res, "Buyer");

        // Usury hard block on the LOT → NOTE bridge (L-18 follow-up). A
        // seller-financed lot sale originates a note below; refuse a rate
        // over the lot's state ceiling before ANYTHING is written (lot or
        // note), the same block POST /api/notes and the deal → note carry
        // apply. Gated on exactly the transition that fires the bridge.
        const sellerFinancing = parsed.data.sellerFinancing;
        if (
          sellerFinancing &&
          parsed.data.status === "sold" &&
          existing.status !== "sold" &&
          existing.parentParcelId != null &&
          existing.state
        ) {
          const usury = checkUsury(existing.state, sellerFinancing.interestRate);
          if (usury.warningLevel === "violation") {
            return Errors.badRequest(
              res,
              `Interest rate ${sellerFinancing.interestRate}% exceeds ${existing.state} usury limit of ${usury.maxAllowedRate}%. The lot was not marked sold and no note was originated.`,
              {
                code: "USURY_VIOLATION",
                limit: usury.maxAllowedRate,
                rate: sellerFinancing.interestRate,
                state: existing.state,
                lotId: childId,
              },
            );
          }
        }

        // Default soldDate when status flips to "sold" without one supplied.
        if (parsed.data.status === "sold" && existing.status !== "sold" && !parsed.data.soldDate) {
          updates.soldDate = clock.now();
        }

        const keepSaleCosts = await lotsBeingSold(orgId, [childId], parsed.data.status);
        const [updated] = await db
          .update(properties)
          .set(updates)
          .where(and(
            eq(properties.id, childId),
            eq(properties.organizationId, orgId),
          ))
          .returning();
        if (!updated) return Errors.notFound(res, "Lot");
        await keepSaleCosts();
        // A lot that sold (or otherwise left the holding) comes off the
        // market (DEFECT-0181 audit).
        if (parsed.data.status !== undefined) {
          await withdrawListingsForUnheldProperty(orgId, childId, updated.status);
        }

        // ────────────────────────────────────────────────────────────────
        // LOT → NOTE bridge (Brigid Lens 19 #2 — most important code gap):
        // when a child lot transitions to "sold" AND seller-financing terms
        // are supplied, originate a `notes` row. Borrower = buyer (from
        // properties.buyerId), collateral = this child lot, terms straight
        // from the payload.
        //
        // Idempotent: if a non-deleted note for this property already
        // exists, skip — re-PATCHing the lot must not create duplicates.
        // ────────────────────────────────────────────────────────────────
        let createdNoteId: number | null = null;
        let bridgeSkipReason: string | null = null;

        const isSoldTransition =
          parsed.data.status === "sold" && existing.status !== "sold" && updated.parentParcelId != null;

        if (isSoldTransition && parsed.data.sellerFinancing) {
          const sf = parsed.data.sellerFinancing;

          // Pre-existing note check — keep this PATCH idempotent.
          const [existingNote] = await db
            .select({ id: notes.id })
            .from(notes)
            .where(and(
              eq(notes.organizationId, orgId),
              eq(notes.propertyId, updated.id),
              liveNote(),
            ));

          if (existingNote) {
            bridgeSkipReason = "note_already_exists";
            logger.info("[lot→note bridge] skipped — note exists", {
              orgId,
              userId,
              childParcelId: updated.id,
              existingNoteId: existingNote.id,
            });
          } else {
            const borrowerId =
              parsed.data.buyerId !== undefined && parsed.data.buyerId !== null
                ? parsed.data.buyerId
                : updated.buyerId ?? null;

            if (borrowerId == null) {
              bridgeSkipReason = "missing_buyer";
              logger.warn("[lot→note bridge] skipped — no buyer", {
                orgId,
                userId,
                childParcelId: updated.id,
              });
            } else {
              // Verify the buyer lead is org-scoped (defense-in-depth).
              const [borrower] = await db
                .select({ id: leads.id })
                .from(leads)
                .where(and(eq(leads.id, borrowerId), eq(leads.organizationId, orgId)));
              if (!borrower) {
                bridgeSkipReason = "buyer_not_in_org";
                logger.warn("[lot→note bridge] skipped — buyer not in org", {
                  orgId,
                  userId,
                  childParcelId: updated.id,
                  borrowerId,
                });
              } else {
                const salePrice =
                  sf.salePrice
                    ?? (parsed.data.soldPrice ?? (updated.soldPrice ? parseFloat(updated.soldPrice) : null))
                    ?? (updated.listPrice ? parseFloat(updated.listPrice) : null);

                if (salePrice == null || !Number.isFinite(salePrice) || salePrice <= 0) {
                  bridgeSkipReason = "missing_sale_price";
                  logger.warn("[lot→note bridge] skipped — no sale price", {
                    orgId,
                    userId,
                    childParcelId: updated.id,
                  });
                } else {
                  const principal = Math.max(0, salePrice - sf.downPayment);
                  const monthly = sf.monthlyPayment
                    ?? calcMonthlyPayment(principal, sf.interestRate, sf.termMonths);

                  const startDate = new Date(sf.startDate);
                  const firstPaymentDate = new Date(sf.firstPaymentDate);

                  // Reg-Z §1026.43 hard gate (Workstream A): subdivision
                  // bridge lands the note in 'pending' — the operator must
                  // call POST /api/notes/:id/originate with either an ATR
                  // determination (improved land = consumer dwelling) or the
                  // `raw_land` exemption (most subdivision lots) before the
                  // note can transition to 'active'. The DB CHECK constraint
                  // (notes_atr_origination_gate) backstops both layers.
                  const [newNote] = await db.insert(notes).values({
                    organizationId: orgId,
                    propertyId: updated.id,
                    borrowerId,
                    originalPrincipal: String(principal),
                    currentBalance: String(principal),
                    interestRate: String(sf.interestRate),
                    termMonths: sf.termMonths,
                    monthlyPayment: String(monthly.toFixed(2)),
                    downPayment: String(sf.downPayment),
                    downPaymentReceived: sf.downPayment > 0,
                    startDate,
                    firstPaymentDate,
                    nextPaymentDate: firstPaymentDate,
                    status: "pending",
                    paymentMethod: sf.paymentMethod ?? null,
                    notes: sf.notes ?? `Originated from child lot ${updated.childLotNumber ?? updated.apn} — pending ATR determination or exemption code`,
                    // SECURITY (2026-07 audit): borrower-portal authenticator — CSPRNG only.
                    accessToken: `note_${randomBytes(32).toString("hex")}`,
                  }).returning({ id: notes.id });

                  createdNoteId = newNote.id;

                  logger.info("[lot→note bridge] note originated", {
                    orgId,
                    userId,
                    childParcelId: updated.id,
                    noteId: newNote.id,
                    principal,
                    interestRate: sf.interestRate,
                    termMonths: sf.termMonths,
                    borrowerId,
                  });
                }
              }
            }
          }
        }

        return res.json({
          lot: updated,
          ...(createdNoteId ? { noteId: createdNoteId } : {}),
          ...(bridgeSkipReason ? { bridgeSkipReason } : {}),
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // GET /api/subdivider/dashboard — type-specific dashboard widget data.
  // Following the wholesaler-W5 pattern: real org-scoped queries, hasData=
  // false when no parent parcels are tracked yet (suppress the widget).
  app.get(
    "/api/subdivider/dashboard",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);

        // Parents = properties with no parent_parcel_id but at least one
        // child referencing them.
        const parentRows = await db.execute(sql`
          SELECT
            p.id,
            p.purchase_price,
            (SELECT COUNT(*) FROM properties c WHERE c.parent_parcel_id = p.id AND c.organization_id = ${orgId} AND ${livePropertyAs("c")}) AS child_count,
            (SELECT COUNT(*) FROM properties c WHERE c.parent_parcel_id = p.id AND c.organization_id = ${orgId} AND c.status = 'sold') AS sold_count,
            (SELECT COUNT(*) FROM properties c WHERE c.parent_parcel_id = p.id AND c.organization_id = ${orgId} AND c.status = 'sold' AND c.sold_price IS NULL) AS sold_without_price_count,
            (SELECT COALESCE(SUM(c.sold_price::numeric * 100), 0) FROM properties c WHERE c.parent_parcel_id = p.id AND c.organization_id = ${orgId} AND c.status = 'sold') AS sold_proceeds_cents
          FROM properties p
          WHERE p.organization_id = ${orgId}
            AND p.parent_parcel_id IS NULL
            AND ${livePropertyAs("p")}
            AND EXISTS (
              SELECT 1 FROM properties c WHERE c.parent_parcel_id = p.id AND c.organization_id = ${orgId} AND ${livePropertyAs("c")}
            )
        `);

        const parents = parentRows.rows ?? [];
        if (parents.length === 0) {
          return res.json({ hasData: false });
        }

        let totalChildren = 0;
        let soldChildren = 0;
        let soldWithoutPrice = 0;
        let totalParentBasisCents = 0;
        let totalSoldProceedsCents = 0;
        for (const p of parents) {
          totalChildren += Number(p.child_count) || 0;
          soldChildren += Number(p.sold_count) || 0;
          soldWithoutPrice += Number(p.sold_without_price_count) || 0;
          if (p.purchase_price) {
            totalParentBasisCents += Math.round(parseFloat(String(p.purchase_price)) * 100);
          }
          totalSoldProceedsCents += Number(p.sold_proceeds_cents) || 0;
        }

        // Stalled permit gates count.
        const today = zoneTodayIso(req.organization?.timezone);
        const stalledRows = await db.execute(sql`
          SELECT COUNT(*) AS c
          FROM permit_gates
          WHERE organization_id = ${orgId}
            AND status IN ('submitted','in_review')
            AND expected_return_at IS NOT NULL
            AND expected_return_at <= ${today}::date
        `);
        const stalledGates = Number(stalledRows.rows?.[0]?.c ?? 0);

        return res.json({
          hasData: true,
          parentCount: parents.length,
          totalChildLots: totalChildren,
          soldChildLots: soldChildren,
          soldLotsWithoutPrice: soldWithoutPrice,
          totalParentBasisCents,
          totalSoldProceedsCents,
          recoveredPct: totalParentBasisCents > 0
            ? Math.round((totalSoldProceedsCents / totalParentBasisCents) * 100)
            : 0,
          stalledGates,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // DELETE /api/lots/:childId — detach (do NOT hard-delete the property row).
  app.delete(
    "/api/lots/:childId",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const childId = parseInt(routeParam(req.params.childId), 10);
        if (!Number.isFinite(childId)) return Errors.badRequest(res, "Invalid lot id");

        const [updated] = await db
          .update(properties)
          .set({ parentParcelId: null, childLotNumber: null, updatedAt: clock.now() })
          .where(and(
            eq(properties.id, childId),
            eq(properties.organizationId, orgId),
          ))
          .returning({ id: properties.id });
        if (!updated) return Errors.notFound(res, "Lot");

        return res.json({ detached: true, id: updated.id });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
