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
 *   POST /api/parcels/:id/pricing-rules/preview — compute proposed grid
 *   POST /api/parcels/:id/pricing-rules/lock    — freeze grid + write listPrice
 *
 * Per-child attributes the rules can match against come from the
 * subdivision_plan geojson (when available) and a small `pricing_facts`
 * jsonb stored in property.dueDiligenceData (operator-supplied because
 * we don't yet have a structured place for cul-de-sac / corner / view).
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, asc } from "drizzle-orm";
import { db } from "./db";
import { lotPricingRules, properties } from "@shared/schema";
import {
  deriveBasePerAcreCents as deriveBasePerAcreCentsPure,
  computeLotPricingGrid,
  LOT_PRICING_ENGINE_VERSION,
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
  overrides: z.record(z.string(), z.unknown()).optional(),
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
});

interface ChildFacts {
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
async function loadChildFacts(orgId: number, parentId: number): Promise<ChildFacts[]> {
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

// evaluateRules + the premium-grid math + the base-per-acre derivation now live
// in the pure, behaviourally-tested engine (@shared/subdivision/lotPricing).
// This route DELEGATES to it; the DB loads stay here.

async function deriveBasePerAcreCents(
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

        return res.json({ rules: r ?? null });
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
            .where(eq(lotPricingRules.id, existing.id))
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

  // POST /preview — compute the proposed asking-price grid (no DB write).
  app.post(
    "/api/parcels/:id/pricing-rules/preview",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const orgId = getOrganizationId(req);
        const parentId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(parentId)) return Errors.badRequest(res, "Invalid parcel id");

        const [rules] = await db
          .select()
          .from(lotPricingRules)
          .where(and(
            eq(lotPricingRules.organizationId, orgId),
            eq(lotPricingRules.parentParcelId, parentId),
          ));
        if (!rules) return Errors.notFound(res, "Pricing rules (PUT first)");

        const basePerAcre = await deriveBasePerAcreCents(orgId, parentId, rules);
        if (basePerAcre === null) {
          return Errors.badRequest(
            res,
            "Cannot derive base price: parent has no market value/purchase price/acreage. Set basePriceSource to fixed_per_acre + fixedPerAcreCents to override.",
          );
        }

        const facts = await loadChildFacts(orgId, parentId);
        const grid = computeLotPricingGrid(basePerAcre, facts, rules.rules ?? []);

        return res.json({
          basePerAcreCents: basePerAcre,
          basePriceSource: rules.basePriceSource,
          grid,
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
        const overrides = (parsedBody.data.overrides ?? {}) as Record<string, unknown>;
        // The operator's answer, verbatim. Never defaulted.
        const reviewDueAt = parsedBody.data.reviewDueAt ? new Date(parsedBody.data.reviewDueAt) : null;

        const [rules] = await db
          .select()
          .from(lotPricingRules)
          .where(and(
            eq(lotPricingRules.organizationId, orgId),
            eq(lotPricingRules.parentParcelId, parentId),
          ));
        if (!rules) return Errors.notFound(res, "Pricing rules");

        const basePerAcre = await deriveBasePerAcreCents(orgId, parentId, rules);
        if (basePerAcre === null) return Errors.badRequest(res, "Cannot derive base price");

        const facts = await loadChildFacts(orgId, parentId);
        const lockedGrid = computeLotPricingGrid(basePerAcre, facts, rules.rules ?? []).map((row) => {
          // The engine computes the rules-derived asking price; an operator override
          // (if supplied for this lot) wins at lock time.
          const override = overrides[String(row.childParcelId)];
          return {
            childParcelId: row.childParcelId,
            basePriceCents: row.basePriceCents,
            premiumPct: row.premiumPct,
            askingPriceCents: typeof override === "number" ? override : row.askingPriceCents,
            override: typeof override === "number",
          };
        });

        await db.transaction(async (tx) => {
          await tx.update(lotPricingRules).set({
            lockedGrid,
            lockedAt: clock.now(),
            updatedAt: clock.now(),
          }).where(eq(lotPricingRules.id, rules.id));

          for (const row of lockedGrid) {
            await tx.update(properties).set({
              listPrice: String(row.askingPriceCents / 100),
              updatedAt: clock.now(),
            }).where(and(
              eq(properties.id, row.childParcelId),
              eq(properties.organizationId, orgId),
            ));
          }
        });

        // ── Canonical loop: this lock is a DECISION, and it was unrecorded ──
        //
        // The transaction above wrote every child lot's listPrice. That is the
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
                    `Base ${formatCents(basePerAcre)}/acre from ${rules.basePriceSource}, ` +
                    `${(rules.rules ?? []).length} premium rule(s), ` +
                    `${overridden.length} operator override(s). ` +
                    `Each lot's listPrice was set from this grid. ` +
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
                  alternatives: overridden.map((r) => {
                    const derived = computeLotPricingGrid(basePerAcre, facts, rules.rules ?? [])
                      .find((g) => g.childParcelId === r.childParcelId);
                    return {
                      choice:
                        `Lot ${r.childParcelId} at the rules-derived ` +
                        `${formatCents(derived?.askingPriceCents ?? r.basePriceCents)}`,
                      reason: `Operator priced it at ${formatCents(r.askingPriceCents)} instead`,
                    };
                  }),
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
                    `Base ${formatCents(basePerAcre)}/acre from ${rules.basePriceSource}, ` +
                    `${(rules.rules ?? []).length} premium rule(s), ` +
                    `${overridden.length} operator override(s). ` +
                    `Each lot's listPrice was set from this grid. ` +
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
                  alternatives: overridden.map((r) => {
                    const derived = computeLotPricingGrid(basePerAcre, facts, rules.rules ?? [])
                      .find((g) => g.childParcelId === r.childParcelId);
                    return {
                      choice:
                        `Lot ${r.childParcelId} at the rules-derived ` +
                        `${formatCents(derived?.askingPriceCents ?? r.basePriceCents)}`,
                      reason: `Operator priced it at ${formatCents(r.askingPriceCents)} instead`,
                    };
                  }),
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

        logger.info("[SD-5] pricing grid locked", { orgId, userId, parentId, lotCount: lockedGrid.length });
        return res.json({
          lockedGrid,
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
