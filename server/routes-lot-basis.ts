/**
 * Subdivider vertical SD-4 — cost-basis allocation engine.
 *
 * Brigid §3.3: "Cost-basis allocation — when I add a child lot, the parent's
 * basis distributes by acreage (default) or by my override percentages. The
 * IRS lets me use either reasonable method; my CPA picks acreage-weighted
 * with a road-impact adjustment. This is a tax-time requirement; my CPA
 * needs basis-per-lot for every closing or I get a phone call I don't want
 * at 11pm in March."
 *
 * Brigid §4 (depreciation surface friction): "Lots held as inventory aren't
 * depreciated; they're cost-of-goods-sold when sold. […] the tax treatment
 * is COGS-and-inventory, not depreciation-and-basis-recovery."
 *
 * The split is `splitParcelCost`, by way of services/subdivision/lotCosts.ts.
 * The land not in a lot keeps its share by acres (founder decision 2026-12-30).
 *
 * Routes:
 *   POST  /api/parcels/:id/basis-allocation     — choose how the cost is split
 *   GET   /api/parcels/:id/basis-allocation     — read current allocations
 *   POST  /api/lots/:childId/realize-cogs       — record COGS at sale
 *   GET   /api/lots/economics-summary           — org-level lot-economics roll-up
 */

import { withdrawListingsForUnheldProperty } from "./services/listingWithdrawal";
import { liveProperty } from "./storage/liveBook";
import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "./db";
import {
  lotBasisAllocations,
  lotPricingRules,
  countySubdivisionTimelines,
  properties,
  BASIS_ALLOCATION_METHODS,
} from "@shared/schema";
import { OVERRIDE_SUM_TOLERANCE, realizeCogs } from "@shared/subdivision/basisAllocation";
import { projectCarryCost } from "@shared/subdivision/carryCost";
import { computeProForma, type ProFormaLockedGridRow } from "@shared/subdivision/proForma";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { lotSale, readLotEconomics } from "./services/subdivision/lotSales";
import {
  costColumns, costTable, lotName, lotsBeingSold, readParcelCosts, recordedCents, splitFromRows, storedSaleCost,
  type AllocationRow, type SplitLotRow,
} from "./services/subdivision/lotCosts";
import { logger } from "./utils/logger";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

/** A figure someone typed. A blank is not a figure, and never a 0. */
const typedFigure = <T extends z.ZodTypeAny>(figure: T) =>
  z.preprocess((v) => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v), figure.optional());

const allocateSchema = z.object({
  method: z.enum(BASIS_ALLOCATION_METHODS),
  // For 'override' method: explicit per-child shares, must sum to ~1.0.
  overrides: z.record(z.string(), typedFigure(z.coerce.number().min(0).max(1))).optional(),
  // For 'frontage' method: explicit frontage feet per child (operator-typed).
  frontages: z.record(z.string(), typedFigure(z.coerce.number().nonnegative())).optional(),
  // For 'appraisal' method: explicit appraisal value per child.
  appraisals: z.record(z.string(), typedFigure(z.coerce.number().nonnegative())).optional(),
});

const realizeCogsSchema = z.object({
  salePriceCents: z.coerce.number().int().nonnegative(),
  closingDate: z.string().optional(),  // ISO date
});

// Carry inputs for the pro-forma arrive as optional query params (this is a
// GET). Without a monthly holding cost the carry line refuses rather than
// project a $0 carry — never an assumed number.
const proFormaQuerySchema = z.object({
  holdingCostMonthlyCents: z.coerce.number().int().nonnegative().optional(),
  debtPrincipalCents: z.coerce.number().int().nonnegative().optional(),
  debtRateBps: z.coerce.number().int().nonnegative().optional(),
  opportunityCostBps: z.coerce.number().int().nonnegative().optional(),
});

export function registerLotBasisRoutes(app: Express): void {
  // GET allocations for a parent parcel.
  app.get(
    "/api/parcels/:id/basis-allocation",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const costs = await readParcelCosts(orgId, parentId);
        if (!costs) return Errors.notFound(res, "Parent parcel");
        return res.json(costTable(costs));
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // POST — compute or recompute allocations for the parent.
  app.post(
    "/api/parcels/:id/basis-allocation",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const parsed = allocateSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const method = parsed.data.method;
        const typed = method === "frontage" ? parsed.data.frontages
          : method === "appraisal" ? parsed.data.appraisals
          : method === "override" ? parsed.data.overrides
          : {};
        if (!typed) {
          return Errors.badRequest(res, method === "frontage" ? "Frontage method requires per-child frontages"
            : method === "appraisal" ? "Appraisal method requires per-child appraisals"
            : "Override method requires per-child shares");
        }

        // One split at a time per parcel: the parcel's row is held until it is saved.
        const outcome = await db.transaction(async (tx): Promise<{ refused: string } | { lots: number } | null> => {
          await tx.select({ id: properties.id }).from(properties)
            .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)))
            .for("update");
          const costs = await readParcelCosts(orgId, parentId, tx);
          if (!costs) return null;
          const { parcel, lots } = costs;
          if (recordedCents(parcel.purchasePrice) === null) return { refused: "Parent parcel has no purchase_price; cannot allocate basis." };
          if (lots.length === 0) return { refused: "Parent has no child lots to allocate to" };

          // A sold lot keeps the cost its sale was shown with, so its row stays.
          const sold = new Set(lots.filter((l) => l.status === "sold").map((l) => l.id));
          const kept = costs.rows.filter((r) => sold.has(r.childParcelId) && storedSaleCost(r) !== null);
          const keptIds = new Set(kept.map((r) => r.childParcelId));
          const splitting = lots.filter((l) => !keptIds.has(l.id));
          const measureOf = (l: SplitLotRow): number => method === "acreage" ? Number(l.sizeAcres) || 0 : (typed[String(l.id)] ?? 0);
          const open = splitting.filter((l) => recordedCents(l.purchasePrice) === null);
          const blank = method === "acreage" ? [] : open.filter((l) => typed[String(l.id)] === undefined);
          if (blank.length > 0) return { refused: `Enter a figure for ${blank.map(lotName).join(", ")}. Nothing was changed.` };
          const total = open.reduce((s, l) => s + measureOf(l), 0);
          if (method === "override" && open.length > 0 && Math.abs(total - 1) > OVERRIDE_SUM_TOLERANCE) {
            return { refused: `Override shares must sum to 1.0; got ${total.toFixed(4)}. Refusing to allocate on shares that don't total the whole.` };
          }
          if (open.length > 0 && !(total > 0)) {
            return { refused: "Cannot allocate: the total denominator is zero. Refusing to divide the basis by zero." };
          }

          const asked: AllocationRow[] = splitting.map((l) => ({
            childParcelId: l.id, method, numerator: String(measureOf(l)), sharePct: "0", allocatedBasisCents: 0,
            realizedAt: null, realizedCogsCents: null, createdAt: clock.now(),
          }));
          const split = splitFromRows(parcel, lots, [...kept, ...asked], method);
          const openIds = new Set(open.map((l) => l.id));
          if (open.length > 0 && !split.lots.some((l) => openIds.has(l.id) && l.costCents !== null)) {
            return { refused: split.notes.at(-1) ?? "Cannot allocate basis" };
          }

          for (const l of splitting) {
            await tx.delete(lotBasisAllocations).where(and(
              eq(lotBasisAllocations.organizationId, orgId),
              eq(lotBasisAllocations.parentParcelId, parentId),
              eq(lotBasisAllocations.childParcelId, l.id),
            ));
          }
          if (splitting.length > 0) {
            await tx.insert(lotBasisAllocations).values(splitting.map((l) => ({
              organizationId: orgId,
              parentParcelId: parentId,
              childParcelId: l.id,
              method,
              denominator: method === "acreage" ? parcel.sizeAcres : method === "override" ? "1" : String(total),
              numerator: String(measureOf(l)),
              ...costColumns(split, l.id),
              overrideShare: method === "override" ? String(measureOf(l)) : null,
            })));
          }
          return { lots: splitting.length };
        });
        if (!outcome) return Errors.notFound(res, "Parent parcel");
        if ("refused" in outcome) return Errors.badRequest(res, outcome.refused);

        logger.info("[SD-4] basis allocation computed", {
          orgId, userId, parentId, method, childCount: outcome.lots,
        });

        const costs = await readParcelCosts(orgId, parentId);
        if (!costs) return Errors.notFound(res, "Parent parcel");
        return res.status(201).json(costTable(costs));
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // POST /api/lots/:childId/realize-cogs — record sale + COGS for tax-time.
  app.post(
    "/api/lots/:childId/realize-cogs",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const childId = parseInt(routeParam(req.params.childId), 10);
        if (!Number.isFinite(childId)) return Errors.badRequest(res, "Invalid lot id");

        const parsed = realizeCogsSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        // A deleted lot cannot be sold: recording a sale would flip it back to
        // "sold" and bring a deleted parcel back into the book.
        const [lot] = await db
          .select({ id: properties.id, parcelId: properties.parentParcelId })
          .from(properties)
          .where(and(eq(properties.id, childId), eq(properties.organizationId, orgId), liveProperty()));
        if (!lot) return Errors.notFound(res, "Lot");

        const costs = lot.parcelId === null ? null : await readParcelCosts(orgId, lot.parcelId);
        if (!costs || costs.rows.length === 0) return Errors.notFound(res, "Basis allocation for this lot (run /basis-allocation first)");
        const costCents = costs.split.lots.find((l) => l.id === childId)?.costCents ?? null;
        if (costCents === null) return Errors.badRequest(res, costs.split.notes.at(-1) ?? "What this lot cost isn't known yet.");

        // COGS = what the lot cost (inventory, not depreciation); gain = sale −
        // COGS. The pure engine owns this so the tax-time identity is tested.
        const { cogsCents, gainCents } = realizeCogs({
          allocatedBasisCents: costCents,
          salePriceCents: parsed.data.salePriceCents,
        });

        // Stores the lot's cost first, so a lot added since the split has a row.
        await (await lotsBeingSold(orgId, [childId], "sold"))();
        const [updated] = await db
          .update(lotBasisAllocations)
          .set({
            realizedAt: clock.now(),
            realizedSalePriceCents: parsed.data.salePriceCents,
            realizedCogsCents: cogsCents,
            updatedAt: clock.now(),
          })
          .where(and(
            eq(lotBasisAllocations.organizationId, orgId),
            eq(lotBasisAllocations.parentParcelId, costs.parcel.id),
            eq(lotBasisAllocations.childParcelId, childId),
          ))
          .returning();
        if (!updated) return Errors.notFound(res, "Basis allocation for this lot (run /basis-allocation first)");

        // Also flip the property to sold.
        await db.update(properties).set({
          status: "sold",
          soldPrice: String(parsed.data.salePriceCents / 100),
          soldDate: parsed.data.closingDate ? new Date(parsed.data.closingDate) : clock.now(),
          updatedAt: clock.now(),
        }).where(and(
          eq(properties.id, childId),
          eq(properties.organizationId, orgId),
        ));
        // A sold lot comes off the market (DEFECT-0181).
        await withdrawListingsForUnheldProperty(orgId, childId, "sold");

        logger.info("[SD-4] COGS realized", {
          orgId, userId, childId,
          salePriceCents: parsed.data.salePriceCents,
          cogsCents,
          gainCents,
        });

        return res.json({ allocation: updated });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Org-level lot-economics roll-up ───────────────────────────────────────
  // GET /api/lots/economics-summary — the Finance door's subdivider hero
  // (wave V2, founder ruling #11 2026-07-28). Plans on file, lots carrying a
  // share of the parent's cost, and what the sold lots brought in. A sale is
  // read from the lot itself (services/subdivision/lotSales.ts), the rule the
  // Subdivision tab uses. Customer-scoped — same isAuthenticated +
  // getOrCreateOrg chain as the rest of this file.
  app.get(
    "/api/lots/economics-summary",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        return res.json(await readLotEconomics(getOrganizationId(req)));
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // ── Project pro-forma (SD Stage 2) ─────────────────────────────────────────
  // GET /api/parcels/:id/pro-forma — the subdivider's T-12 analogue: the
  // lots' cost (COGS) + lot count + the LOCKED lot-pricing grid (gross proceeds) +
  // carry over the county timeline → net project margin (p50/p90). Everything is
  // read from REAL stored rows; the pure engine (@shared/subdivision/proForma)
  // REFUSES PER LINE on any missing input rather than assume a number. Carry
  // inputs (a monthly holding cost, optional debt/opportunity rates) arrive as
  // query params; without them the carry line — and the carry-inclusive margin —
  // is withheld, never fabricated. Org-scoped like the rest of this file.
  app.get(
    "/api/parcels/:id/pro-forma",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const parsedQuery = proFormaQuerySchema.safeParse(req.query);
        if (!parsedQuery.success) return Errors.validationFailed(res, parsedQuery.error.issues);
        const q = parsedQuery.data;

        // Parent parcel — org-scoped.
        const [parent] = await db
          .select({
            id: properties.id,
            purchasePrice: properties.purchasePrice,
            county: properties.county,
            state: properties.state,
          })
          .from(properties)
          .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
        if (!parent) return Errors.notFound(res, "Parcel");

        // The project's lots, and what they cost: the land not in a lot is not
        // sold with them, so its part of the price is not their COGS.
        const costs = await readParcelCosts(orgId, parentId);
        if (!costs) return Errors.notFound(res, "Parcel");
        const { lots, split } = costs;
        const parentPurchasePriceCents = recordedCents(parent.purchasePrice);
        const lotCount = lots.length;

        // The LOCKED pricing grid — org+parent scoped. Null until the operator locks.
        const [pricingRow] = await db
          .select({ lockedGrid: lotPricingRules.lockedGrid })
          .from(lotPricingRules)
          .where(and(
            eq(lotPricingRules.organizationId, orgId),
            eq(lotPricingRules.parentParcelId, parentId),
          ));
        // A lot deleted after the grid was locked brings in no proceeds. A lot the
        // lock left alone (sold, under contract, no acres) is still in the project
        // and in COGS, so it counts at the price it sold for or is listed at.
        const unpricedLots: string[] = [];
        let lockedGrid: ProFormaLockedGridRow[] | null = null;
        if (pricingRow?.lockedGrid) {
          const lockedPrice = new Map(pricingRow.lockedGrid.map((r) => [r.childParcelId, r.askingPriceCents]));
          const row = new Map(costs.rows.map((r) => [r.childParcelId, r]));
          lockedGrid = lots.flatMap((l) => {
            const askingPriceCents = lockedPrice.get(l.id)
              ?? (l.status === "sold" ? lotSale(l, row.get(l.id), null)?.priceCents : recordedCents(l.listPrice))
              ?? null;
            if (askingPriceCents !== null) return [{ childParcelId: l.id, askingPriceCents }];
            unpricedLots.push(lotName(l));
            return [];
          });
        }

        // County subdivision timeline — reference data keyed by (state, county),
        // not org-scoped (same as the carry-cost route).
        const [tl] = await db
          .select()
          .from(countySubdivisionTimelines)
          .where(and(
            eq(countySubdivisionTimelines.state, (parent.state ?? "").toUpperCase()),
            eq(countySubdivisionTimelines.countyName, parent.county),
          ));

        // Project carry only when a monthly holding cost was supplied; otherwise
        // the carry line refuses (no assumed carry). timelineFound still reflects
        // whether a timeline row exists at all.
        const carry =
          q.holdingCostMonthlyCents !== undefined
            ? projectCarryCost({
                p50TotalDays: tl?.p50TotalDays ?? null,
                p90TotalDays: tl?.p90TotalDays ?? null,
                inputs: {
                  holdingCostMonthlyCents: q.holdingCostMonthlyCents,
                  debtPrincipalCents: q.debtPrincipalCents ?? 0,
                  debtRateBps: q.debtRateBps ?? 0,
                  purchaseBasisCents: parentPurchasePriceCents ?? 0,
                  opportunityCostBps: q.opportunityCostBps ?? 0,
                },
              })
            : { timelineFound: !!tl, p50: null, p90: null };

        const proForma = computeProForma({
          lotsCostCents: split.lotsCostCents,
          lotsCostMissing: parentPurchasePriceCents === null ? null : split.notes.at(-1) ?? "There are no lots yet, so there is no cost to carry as COGS.",
          lotCount,
          lockedGrid,
          unpricedLots,
          carry,
        });

        return res.json({
          parcelId: parentId,
          county: parent.county,
          state: parent.state,
          timelineFound: !!tl,
          keptLand: split.keptLand,
          proForma,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
