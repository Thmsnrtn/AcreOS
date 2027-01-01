/**
 * Subdivider vertical SD-5 — lot-by-lot pricing rules editor.
 *
 * Brigid §5: "Lots are not interchangeable. A corner lot with 200 feet of
 * road frontage and a creek view sells for $85K. The interior lot two over
 * with no view sells for $52K. The lot at the end of the cul-de-sac with
 * the great trees sells for $95K. Pricing is per-lot and the premium logic
 * is rule-based — corner +10%, road frontage > 150ft +8%, water feature
 * +15%, etc."
 *
 * Server provides:
 *   GET  /api/parcels/:id/pricing-rules         — load rules for a parent
 *   PUT  /api/parcels/:id/pricing-rules         — upsert rules (single set/parent)
 *   PUT  /api/parcels/:id/lots/:lotId/pricing-facts — record what a lot has
 *   POST /api/parcels/:id/pricing-rules/preview — what locking would do to each lot
 *   POST /api/parcels/:id/pricing-rules/lock    — freeze grid + write listPrice
 *
 * The rules match a lot's acres, its zoning, and what a person recorded about
 * it (corner, frontage, view…) in `dueDiligenceData.pricingFacts`.
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import { deals, lotPricingRules, properties } from "@shared/schema";
import {
  basePriceFrom,
  deriveBasePerAcreCents,
  lotPriceChanges,
  planLotPrices,
  LOT_FACTS,
  LOT_PRICING_ENGINE_VERSION,
  type DeriveBaseArgs,
  type LotToPrice,
  type PlannedLotPrice,
} from "@shared/subdivision/lotPricing";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganization, getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { formatCents } from "@shared/finance/cents";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { latestScenarioForSubject } from "./services/economics/scenarioStore";
import { liveProperty } from "./storage/liveBook";
import { savedData } from "./storage/paxNotes";
import { lotName, recordedCents } from "./services/subdivision/lotCosts";
import { refusedOr } from "./utils/refusedOr";

/** The engine whose scenario the lock cites: the parent parcel's feasibility read. */
const FEASIBILITY_ENGINE = "subdivision_feasibility";

/**
 * The lock's body. `reviewDueAt` is REQUIRED-nullable — the operator must answer
 * "when will you know?", and null ("no set date") is an answer. A missing key
 * is refused, never read as "never review", and there is NO default: a date the
 * operator did not choose is a manufactured one. A past date would be due the
 * instant it was recorded.
 */
const lockBodySchema = z.object({
  // A typed price of $0 or less is refused, never frozen into the grid.
  overrides: z.record(z.string(), z.number().positive("Enter a price above $0.")).optional(),
  // The changes the person was shown and agreed to. A price already on a lot is
  // replaced only when its lot, old price and new price are all in here.
  confirmed: z.array(z.object({
    lotId: z.number().int(),
    fromCents: z.number().int().nullable(),
    toCents: z.number().int(),
  })).optional(),
  reviewDueAt: z
    .string()
    .datetime()
    .nullable()
    .refine((d) => d === null || new Date(d).getTime() > clock.nowMs(), {
      message: "A review date must be in the future.",
    }),
});

/** Said in the response when the lock saved prices but recorded no decision. */
const NO_SCENARIO_WHY =
  "No feasibility scenario is on file for this parcel, so prices were saved and no decision was recorded. " +
  "A decision that cites nothing would have nothing to be graded against — run the feasibility analysis on the parent parcel, then lock again to record one.";

const ruleSchema = z.object({
  attribute: z.string().min(1).max(64),
  operator: z.enum(["==", ">", "<", ">=", "<="]),
  threshold: z.union([z.number(), z.string(), z.boolean()]).optional(),
  premiumPct: z.number(),  // signed: 0.10 = +10%, -0.10 = -10%
  label: z.string().optional(),
});

const upsertSchema = z.object({
  name: z.string().min(1).max(120),
  basePriceSource: z.enum(["avm_per_acre", "fixed_per_acre"]).default("avm_per_acre"),
  fixedPerAcreCents: z.coerce.number().int().nonnegative().nullable().optional(),
  rules: z.array(ruleSchema).default([]),
}).refine((d) => d.basePriceSource !== "fixed_per_acre" || (d.fixedPerAcreCents ?? 0) > 0, {
  path: ["fixedPerAcreCents"],
  message: "Enter the fixed price per acre.",
});

/** What a person can record about a lot. A null clears it. */
const factsSchema = z.object(Object.fromEntries(
  LOT_FACTS.map((f) => [f.key, (f.yesNo ? z.boolean() : z.number().nonnegative().max(1_000_000)).nullable().optional()]),
)).strict();

/** A lock that is refused, in words for the person locking. `plan` is what locking would do now. */
class LockRefused extends Error {
  constructor(message: string, readonly kind: "missing" | "refused" | "changed", readonly plan?: PlannedLotPrice[]) {
    super(message);
  }
}

const NO_BASE =
  "There is no price per acre to work from: this parcel has no market value or purchase price, or its acres aren't recorded. " +
  "Add them to the parcel, or choose a fixed price per acre.";

type Db = Pick<typeof db, "select">;

/**
 * The parcel's live lots: what the rules match, the price each has now, and
 * whether it may take a new one. `hold` keeps them as read until the caller's
 * transaction ends, so none is sold between reading its status and pricing it.
 */
async function loadLots(orgId: number, parentId: number, on: Db = db, hold = false): Promise<LotToPrice[]> {
  const query = on
    .select({
      id: properties.id,
      childLotNumber: properties.childLotNumber,
      apn: properties.apn,
      sizeAcres: properties.sizeAcres,
      zoning: properties.zoning,
      status: properties.status,
      listPrice: properties.listPrice,
      dd: properties.dueDiligenceData,
    })
    .from(properties)
    .where(and(
      eq(properties.organizationId, orgId),
      eq(properties.parentParcelId, parentId),
      // A deleted lot is not priced, previewed or listed.
      liveProperty(),
    ))
    .orderBy(asc(properties.childLotNumber), asc(properties.id));
  const rows = hold ? await query.for("update") : await query;
  if (rows.length === 0) return [];

  // A sale can be agreed on the deal while the lot itself still says owned or listed.
  const agreed = await on
    .select({ propertyId: deals.propertyId })
    .from(deals)
    .where(and(
      eq(deals.organizationId, orgId),
      inArray(deals.propertyId, rows.map((r) => r.id)),
      eq(deals.type, "disposition"),
      inArray(deals.status, ["accepted", "in_escrow"]),
    ));
  const saleAgreed = new Set(agreed.map((d) => d.propertyId));

  return rows.map((r) => {
    const acres = parseFloat(r.sizeAcres ?? "0") || 0;
    // pricingFacts is not part of the column's declared type, so it is read
    // through this narrow shape.
    const dd = (r.dd ?? {}) as { pricingFacts?: Record<string, number | string | boolean> };
    return {
      id: r.id,
      childLotNumber: r.childLotNumber,
      name: lotName(r),
      sizeAcres: acres,
      status: r.status,
      listPriceCents: recordedCents(r.listPrice ?? null),
      saleAgreed: saleAgreed.has(r.id),
      attributes: { acres, zoning: r.zoning ?? "", ...(dd.pricingFacts ?? {}) },
    };
  });
}

/** What the base price per acre is worked out from: the parcel's own value and acres. Null when it isn't this organization's. */
async function loadBaseArgs(
  orgId: number,
  parentId: number,
  rules: { basePriceSource: string; fixedPerAcreCents: number | null },
  on: Db = db,
): Promise<DeriveBaseArgs | null> {
  const [p] = await on
    .select({
      marketValue: properties.marketValue,
      purchasePrice: properties.purchasePrice,
      sizeAcres: properties.sizeAcres,
    })
    .from(properties)
    .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId)));
  if (!p) return null;
  return {
    source: rules.basePriceSource,
    fixedPerAcreCents: rules.fixedPerAcreCents,
    marketValueCents: recordedCents(p.marketValue ?? null),
    purchasePriceCents: recordedCents(p.purchasePrice ?? null),
    acres: parseFloat(p.sizeAcres ?? "0") || 0,
  };
}

/** A parcel's saved rules, its base price and what locking would do to each lot. Preview and lock both ask here. */
async function readPricing(orgId: number, parentId: number, overrides: Record<string, number> = {}, on: Db = db, hold = false) {
  const saved = on
    .select()
    .from(lotPricingRules)
    .where(and(
      eq(lotPricingRules.organizationId, orgId),
      eq(lotPricingRules.parentParcelId, parentId),
    ));
  const [rules] = hold ? await saved.for("update") : await saved;
  if (!rules) throw new LockRefused("Pricing rules", "missing");
  const base = await loadBaseArgs(orgId, parentId, rules, on);
  const basePerAcre = base && deriveBasePerAcreCents(base);
  if (!base || basePerAcre === null) throw new LockRefused(NO_BASE, "refused");
  const lots = await loadLots(orgId, parentId, on, hold);
  return { rules, basePerAcre, baseFrom: basePriceFrom(base), plan: planLotPrices(basePerAcre, lots, rules.rules ?? [], overrides) };
}

/** "Lot 3: Sold. Lot 5: No acres recorded." */
const leftAloneText = (plan: PlannedLotPrice[]) =>
  plan.filter((l) => l.leftAlone !== null).map((l) => `${l.name}: ${l.leftAlone}.`).join(" ");

function answerRefusal(res: Response, refusal: LockRefused): void {
  if (refusal.kind === "missing") return Errors.notFound(res, refusal.message);
  if (refusal.kind === "changed") return Errors.conflict(res, refusal.message, { grid: refusal.plan });
  return Errors.badRequest(res, refusal.message);
}

export function registerLotPricingRoutes(app: Express): void {
  // GET — load the (single, parent-scoped) ruleset.
  app.get(
    "/api/parcels/:id/pricing-rules",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const [r] = await db
          .select()
          .from(lotPricingRules)
          .where(and(
            eq(lotPricingRules.organizationId, orgId),
            eq(lotPricingRules.parentParcelId, parentId),
          ));

        const lots = await loadLots(orgId, parentId);
        const base = await loadBaseArgs(orgId, parentId, { basePriceSource: "avm_per_acre", fixedPerAcreCents: null });
        const from = base && basePriceFrom(base);
        return res.json({
          rules: r ?? null,
          // What the parcel's own value comes to per acre, and which figure that is.
          parentValue: base && from ? { perAcreCents: deriveBasePerAcreCents(base), from } : null,
          lots: lots.map((l) => ({
            id: l.id,
            name: l.name,
            sizeAcres: l.sizeAcres,
            attributes: l.attributes,
          })),
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // PUT — upsert the parent's ruleset (one ruleset per parent for v1).
  app.put(
    "/api/parcels/:id/pricing-rules",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const parsed = upsertSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        const [parent] = await db
          .select({ id: properties.id })
          .from(properties)
          .where(and(eq(properties.id, parentId), eq(properties.organizationId, orgId), liveProperty()));
        if (!parent) return Errors.notFound(res, "Parcel");

        const [existing] = await db
          .select({ id: lotPricingRules.id })
          .from(lotPricingRules)
          .where(and(
            eq(lotPricingRules.organizationId, orgId),
            eq(lotPricingRules.parentParcelId, parentId),
          ));

        if (existing) {
          const [updated] = await db
            .update(lotPricingRules)
            .set({
              name: parsed.data.name,
              basePriceSource: parsed.data.basePriceSource,
              fixedPerAcreCents: parsed.data.fixedPerAcreCents ?? null,
              rules: parsed.data.rules,
              updatedAt: clock.now(),
            })
            .where(and(eq(lotPricingRules.id, existing.id), eq(lotPricingRules.organizationId, orgId)))
            .returning();
          return res.json({ rules: updated });
        }

        const [created] = await db
          .insert(lotPricingRules)
          .values({
            organizationId: orgId,
            parentParcelId: parentId,
            name: parsed.data.name,
            basePriceSource: parsed.data.basePriceSource,
            fixedPerAcreCents: parsed.data.fixedPerAcreCents ?? null,
            rules: parsed.data.rules,
          })
          .returning();

        logger.info("[SD-5] pricing rules created", { orgId, userId, parentId });
        return res.status(201).json({ rules: created });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // PUT — record what a lot has, for the premium rules to match.
  app.put(
    "/api/parcels/:id/lots/:lotId/pricing-facts",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        const lotId = parseInt(routeParam(req.params.lotId), 10);
        if (!Number.isFinite(parentId) || !Number.isFinite(lotId)) return Errors.badRequest(res, "Invalid lot id");
        const parsed = factsSchema.safeParse(req.body);
        if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

        // One UPDATE worked out by the database from the row as it is then, so
        // notes, the checklist or another lot fact saved meanwhile all stay.
        const saved = sql`case when jsonb_typeof(${savedData} -> 'pricingFacts') = 'object' then ${savedData} -> 'pricingFacts' else '{}'::jsonb end`;
        const [lot] = await db
          .update(properties)
          .set({
            dueDiligenceData: sql`${savedData} || jsonb_build_object('pricingFacts', jsonb_strip_nulls((${saved}) || ${JSON.stringify(parsed.data)}::jsonb))`,
            updatedAt: clock.now(),
          })
          .where(and(
            eq(properties.id, lotId),
            eq(properties.organizationId, orgId),
            eq(properties.parentParcelId, parentId),
            liveProperty(),
          ))
          .returning({ id: properties.id, dd: properties.dueDiligenceData });
        if (!lot) return Errors.notFound(res, "Lot");
        return res.json({ id: lot.id, pricingFacts: (lot.dd as { pricingFacts?: unknown } | null)?.pricingFacts ?? {} });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // POST /preview — what locking would do to each lot (no DB write).
  app.post(
    "/api/parcels/:id/pricing-rules/preview",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const pricing = await refusedOr(LockRefused, readPricing(orgId, parentId));
        if (pricing instanceof LockRefused) return answerRefusal(res, pricing);

        return res.json({
          basePerAcreCents: pricing.basePerAcre,
          basePriceFrom: pricing.baseFrom,
          grid: pricing.plan,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // POST /lock — freeze the computed grid and push asking prices to listPrice.
  app.post(
    "/api/parcels/:id/pricing-rules/lock",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const userId = getUserId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const parsedBody = lockBodySchema.safeParse(req.body ?? {});
        if (!parsedBody.success) return Errors.validationFailed(res, parsedBody.error.issues);
        // Allow operator-supplied overrides — { childParcelId: askingCents }.
        const overrides = parsedBody.data.overrides ?? {};
        // The operator's answer, verbatim. Never defaulted.
        const reviewDueAt = parsedBody.data.reviewDueAt ? new Date(parsedBody.data.reviewDueAt) : null;

        const agreed = new Map((parsedBody.data.confirmed ?? []).map((c) => [c.lotId, c]));

        const locked = await refusedOr(LockRefused, db.transaction(async (tx) => {
          // Read again here, with the rows held: what the page last saw may be old.
          const pricing = await readPricing(orgId, parentId, overrides, tx, true);
          const { rules, plan } = pricing;
          const priced = plan.filter((l) => l.leftAlone === null);
          if (priced.length === 0) {
            throw new LockRefused(
              plan.length === 0
                ? "There are no lots to price yet. Add lots to this parcel first."
                : `No lot can take a price, so nothing was changed. ${leftAloneText(plan)}`,
              "refused",
            );
          }
          const changes = lotPriceChanges(plan);
          const notAgreed = changes.some((l) => {
            const c = agreed.get(l.childParcelId);
            return c ? c.fromCents !== l.currentPriceCents || c.toCents !== l.askingPriceCents : l.currentPriceCents !== null;
          });
          if (notAgreed) {
            throw new LockRefused("Locking would replace prices you haven't confirmed. Nothing was changed. Check the prices and confirm.", "changed", plan);
          }

          await tx.update(lotPricingRules).set({
            lockedGrid: priced.map((l) => ({
              childParcelId: l.childParcelId,
              basePriceCents: l.basePriceCents,
              premiumPct: l.premiumPct,
              askingPriceCents: l.askingPriceCents,
              override: l.override,
            })),
            lockedAt: clock.now(),
            updatedAt: clock.now(),
          }).where(and(eq(lotPricingRules.id, rules.id), eq(lotPricingRules.organizationId, orgId)));

          for (const row of changes) {
            await tx.update(properties).set({
              listPrice: String(row.askingPriceCents / 100),
              updatedAt: clock.now(),
            }).where(and(
              eq(properties.id, row.childParcelId),
              eq(properties.organizationId, orgId),
            ));
          }
          return { ...pricing, lockedGrid: priced, changes };
        }));
        if (locked instanceof LockRefused) return answerRefusal(res, locked);
        const { rules, basePerAcre, baseFrom, plan, lockedGrid, changes } = locked;
        const leftAlone = plan.filter((l) => l.leftAlone !== null);

        // ── Canonical loop: this lock is a DECISION, and it was unrecorded ──
        //
        // The transaction above wrote the listPrice of each lot it could. That is the
        // asking price the market sees — the moment these numbers stop being a
        // preview and become an act, which is the criterion for adoption.
        //
        // `lockedGrid` preserves the OUTPUT and none of the reasoning. `rules`
        // and `basePriceSource` sit in the SAME MUTABLE ROW this statement just
        // updated, so editing the rules tomorrow leaves the grid intact and
        // destroys the explanation for it; the derived base-per-acre and the
        // engine version were never stored anywhere. That is exactly the state
        // Decision Memory exists for, and the mirror image of the note-payoff
        // path, which must NOT adopt because it already owns its own reasoning.
        //
        // Recorded AFTER the transaction, deliberately. Recording first would
        // let a failed lock leave behind an immutable snapshot asserting a
        // price change that never happened — and a decision record is not
        // rewritable. A lock with no snapshot is a gap; a snapshot with no lock
        // is a lie. Best-effort for the same reason the offer path is: the
        // operator's pricing must not fail because the reasoning could not be
        // written, and a null link says so honestly.
        let decisionSnapshotId: number | null = null;
        let decisionWhy: string | null = null;
        try {
          const { recordDecision } = await import("./services/decisions/decisionStore");
          // The parent parcel's NEWEST feasibility scenario — same subject AND
          // same engine, both in the query. Citing another parcel's economics,
          // or a different engine's, would freeze numbers about something this
          // act did not price. With none on file NOTHING is invented: the
          // prices are already saved, and a snapshot that cites nothing is the
          // very defect this block retired.
          const feasibility = await latestScenarioForSubject(orgId, "property", parentId, FEASIBILITY_ENGINE);
          if (!feasibility) decisionWhy = NO_SCENARIO_WHY;
          else {
            const overridden = lockedGrid.filter((r) => r.override);
            const totalAskingCents = lockedGrid.reduce((n, r) => n + r.askingPriceCents, 0);

            // DEV-DEF-1 — two literal call sites, one per pack, mirroring the
            // subdivision desk (routes-subdivision-decision.ts): the branch picks
            // WHICH literal runs from the org's recorded business type; the pack
            // value itself is never computed. A developer org records under the
            // developer pack; every other org under subdivider (the desk's
            // documented fallback). The authority string is per pack so the
            // recorded act names the surface the operator was working as.
            const orgBusinessType = getOrganization(req).onboardingData?.businessType ?? null;
            const decision =
              orgBusinessType === "developer"
                ? await recordDecision(orgId, {
                  subjectType: "property",
                  subjectId: parentId,
                  // The closed DECISION_KINDS set already carries this: "price — set
                  // or change an asking/offer price". No new kind invented.
                  kind: "price",
                  choice:
                    `Lock asking prices on ${lockedGrid.length} lot(s) — ` +
                    `${formatCents(totalAskingCents)} total`,
                  rationale:
                    `Base ${formatCents(basePerAcre)}/acre from ${baseFrom}, ` +
                    `${(rules.rules ?? []).length} premium rule(s), ` +
                    `${overridden.length} operator override(s). ` +
                    `Each of these lots' listPrice was set from this grid. ` +
                    (leftAlone.length > 0 ? `Left alone: ${leftAloneText(plan)} ` : "") +
                    `Graded on the parent position: sold / abandoned — lot-level sell-through is not captured by this vocabulary.`,
                  actorType: "user",
                  actorRef: userId,
                  // The real authority: this route is reachable only behind
                  // isAuthenticated + getOrCreateOrg, and it prices the org's own
                  // parcels. Naming a generic "system" here would be false (BI72).
                  authority: "org_member:lot_pricing_lock_developer",
                  // DEV-DEF-1: a developer org's lock is credited to the pack that
                  // shaped it — the developer pack (BI91), mirroring the desk.
                  strategyPackId: "developer",
                  strategyPackVersion: null,
                  assumptions: [
                    {
                      key: "base_per_acre_cents",
                      value: basePerAcre,
                      unit: "cents",
                      // A fixed $/acre is the operator's own number; an AVM-derived
                      // one is the platform's. Flattening the two would let a
                      // platform figure read later as what the customer believed.
                      origin: rules.basePriceSource === "fixed_per_acre" ? "user" : "derived",
                      basis: `basePriceSource=${rules.basePriceSource}`,
                    },
                    {
                      key: "engine_version",
                      value: LOT_PRICING_ENGINE_VERSION,
                      origin: "platform-default",
                      basis: "shared/subdivision/lotPricing.ts",
                    },
                    // The rule set VERBATIM. It lives in a mutable column, so a copy
                    // here is the only thing that survives the operator editing it.
                    ...(rules.rules ?? []).map((r, i) => ({
                      key: `rule_${i}`,
                      value: `${r.attribute} ${r.operator} ${String(r.threshold ?? "")} → ${r.premiumPct}`,
                      origin: "user" as const,
                      basis: r.label ?? "operator premium rule",
                    })),
                  ],
                  // An override IS the option not taken, and the rules-derived price
                  // is genuinely available — which makes these real alternatives
                  // rather than the empty list most decisions honestly carry.
                  alternatives: overridden.map((r) => ({
                    choice: `Lot ${r.childParcelId} at the rules-derived ${formatCents(r.rulesPriceCents)}`,
                    reason: `Operator priced it at ${formatCents(r.askingPriceCents)} instead`,
                  })),
                  // The operator's own answer (see lockBodySchema) — never defaulted.
                  // A date is what makes the loop ASK for an outcome. The outcome
                  // vocabulary (acquired / sold / offer_accepted / offer_rejected /
                  // abandoned) is shaped for ONE position resolving, so the question
                  // is put to the PARENT position, and the rationale above says so
                  // in as many words: it is a coarse grade, not a per-lot one.
                  reviewDueAt,
                }, clock.now(), [feasibility.id])
                : await recordDecision(orgId, {
                  subjectType: "property",
                  subjectId: parentId,
                  // The closed DECISION_KINDS set already carries this: "price — set
                  // or change an asking/offer price". No new kind invented.
                  kind: "price",
                  choice:
                    `Lock asking prices on ${lockedGrid.length} lot(s) — ` +
                    `${formatCents(totalAskingCents)} total`,
                  rationale:
                    `Base ${formatCents(basePerAcre)}/acre from ${baseFrom}, ` +
                    `${(rules.rules ?? []).length} premium rule(s), ` +
                    `${overridden.length} operator override(s). ` +
                    `Each of these lots' listPrice was set from this grid. ` +
                    (leftAlone.length > 0 ? `Left alone: ${leftAloneText(plan)} ` : "") +
                    `Graded on the parent position: sold / abandoned — lot-level sell-through is not captured by this vocabulary.`,
                  actorType: "user",
                  actorRef: userId,
                  // The real authority: this route is reachable only behind
                  // isAuthenticated + getOrCreateOrg, and it prices the org's own
                  // parcels. Naming a generic "system" here would be false (BI72).
                  authority: "org_member:lot_pricing_lock",
                  // Lot pricing is the subdivider surface — that is the rule set
                  // that shaped this grid (BI91). Non-developer orgs keep this
                  // credit: the desk's documented fallback (DEV-DEF-1).
                  strategyPackId: "subdivider",
                  strategyPackVersion: null,
                  assumptions: [
                    {
                      key: "base_per_acre_cents",
                      value: basePerAcre,
                      unit: "cents",
                      // A fixed $/acre is the operator's own number; an AVM-derived
                      // one is the platform's. Flattening the two would let a
                      // platform figure read later as what the customer believed.
                      origin: rules.basePriceSource === "fixed_per_acre" ? "user" : "derived",
                      basis: `basePriceSource=${rules.basePriceSource}`,
                    },
                    {
                      key: "engine_version",
                      value: LOT_PRICING_ENGINE_VERSION,
                      origin: "platform-default",
                      basis: "shared/subdivision/lotPricing.ts",
                    },
                    // The rule set VERBATIM. It lives in a mutable column, so a copy
                    // here is the only thing that survives the operator editing it.
                    ...(rules.rules ?? []).map((r, i) => ({
                      key: `rule_${i}`,
                      value: `${r.attribute} ${r.operator} ${String(r.threshold ?? "")} → ${r.premiumPct}`,
                      origin: "user" as const,
                      basis: r.label ?? "operator premium rule",
                    })),
                  ],
                  // An override IS the option not taken, and the rules-derived price
                  // is genuinely available — which makes these real alternatives
                  // rather than the empty list most decisions honestly carry.
                  alternatives: overridden.map((r) => ({
                    choice: `Lot ${r.childParcelId} at the rules-derived ${formatCents(r.rulesPriceCents)}`,
                    reason: `Operator priced it at ${formatCents(r.askingPriceCents)} instead`,
                  })),
                  // The operator's own answer (see lockBodySchema) — never defaulted.
                  // A date is what makes the loop ASK for an outcome. The outcome
                  // vocabulary (acquired / sold / offer_accepted / offer_rejected /
                  // abandoned) is shaped for ONE position resolving, so the question
                  // is put to the PARENT position, and the rationale above says so
                  // in as many words: it is a coarse grade, not a per-lot one.
                  reviewDueAt,
                }, clock.now(), [feasibility.id]);
            decisionSnapshotId = decision.id;

            await db
              .update(lotPricingRules)
              .set({ lockedDecisionSnapshotId: decision.id })
              .where(and(
                eq(lotPricingRules.id, rules.id),
                eq(lotPricingRules.organizationId, orgId),
              ));
          }
        } catch (err) {
          decisionWhy = "Prices were saved, but the decision record could not be written.";
          logger.error(
            "[SD-5] pricing grid locked but its reasoning was NOT recorded",
            err instanceof Error ? err : undefined,
          );
        }

        logger.info("[SD-5] pricing grid locked", { orgId, userId, parentId, lotCount: lockedGrid.length, changed: changes.length });
        return res.json({
          lockedGrid,
          // What really changed: a lot already at its price is not counted.
          changed: changes,
          leftAlone,
          lockedAt: clock.now().toISOString(),
          decisionSnapshotId,
          // Said outright, so a lock that saved prices but recorded no decision
          // never reads as one that did. `decisionWhy` is null when it did.
          decisionRecorded: decisionSnapshotId !== null,
          decisionWhy,
          reviewDueAt: decisionSnapshotId !== null && reviewDueAt ? reviewDueAt.toISOString() : null,
        });
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );
}
