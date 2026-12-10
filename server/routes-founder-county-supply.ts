/**
 * /api/founder/county-supply — County Supply Board (FOUNDER-ONLY).
 *
 * Ranks all dossiered counties by usability (scoring pass, 2026-12),
 * quotes baskets, and drives the onboard workflow. requireFounder
 * returns 404 to non-founders, so a customer session cannot reach — or
 * even confirm the existence of — this surface.
 *
 * Onboard actions never sign or pay: counties carrying a founder-reserved
 * step open an FD5 decision card and wait; the licence is recorded only
 * after the card reads approved (enforced in the service).
 *
 * Pattern: isAuthenticated + getOrCreateOrg + requireFounder — same gate
 * as routes-founder-coverage.ts.
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { isAuthenticated, requireFounder } from "./auth/clerkAuth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { routeParam } from "./utils/routeParams";
import {
  boardPage,
  boardStates,
  countySupplyKey,
  deriveLicenceTerms,
  findCountyRecord,
  listOnboards,
  needsFounderCard,
  quoteBasket,
  recordLicenceAndGoLive,
  stageOnboard,
  type CountySupplyFilters,
} from "./services/countySupply/countySupplyBoard";
import { COUNTY_SUPPLY_SCORES } from "./services/countySupply/countySupplyScores";

const boardQuerySchema = z.object({
  state: z.string().length(2).optional(),
  tier: z.coerce.number().int().min(1).max(5).optional(),
  classCoverage: z.enum(["internal", "display", "redistribution", "resale", "lookup"]).optional(),
  search: z.string().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const onboardBodySchema = z.object({
  state: z.string().length(2),
  county: z.string().min(1).max(80),
});

const basketBodySchema = z.object({
  keys: z.array(z.string().min(3).max(80)).min(1).max(500),
});

function actorOf(req: AuthenticatedRequest): string {
  return req.user.email ?? req.user.id ?? "founder";
}

export function registerFounderCountySupplyRoutes(app: Express) {
  app.get("/api/founder/county-supply/board", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = boardQuerySchema.safeParse(req.query);
      if (!parsed.success) return Errors.badRequest(res, "Invalid board query");
      const filters: CountySupplyFilters = parsed.data;
      const page = boardPage(filters);
      const onboards = await listOnboards();
      const onboardByKey = new Map(onboards.map((o) => [countySupplyKey(o.state, o.county), o]));
      return res.json({
        rows: page.rows.map((r) => ({
          ...r,
          key: countySupplyKey(r.state, r.county),
          needsFounderCard: needsFounderCard(r),
          onboard: onboardByKey.get(countySupplyKey(r.state, r.county)) ?? null,
        })),
        total: page.total,
        tierCounts: page.tierCounts,
        states: boardStates(),
        note: "Scores are DRAFT determinations from the county packs (attorney review pending), not counsel-cleared terms.",
      });
    } catch (error) {
      logger.error("[countySupply] board read failed", { error });
      return Errors.internal(res, error);
    }
  });

  app.get("/api/founder/county-supply/county/:state/:county", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const record = findCountyRecord(routeParam(req.params.state), routeParam(req.params.county));
      if (!record) return Errors.notFound(res, "County");
      const onboards = await listOnboards();
      const onboard = onboards.find(
        (o) => countySupplyKey(o.state, o.county) === countySupplyKey(record.state, record.county),
      );
      return res.json({
        record,
        key: countySupplyKey(record.state, record.county),
        terms: deriveLicenceTerms(record),
        needsFounderCard: needsFounderCard(record),
        onboard: onboard ?? null,
      });
    } catch (error) {
      logger.error("[countySupply] county detail failed", { error });
      return Errors.internal(res, error);
    }
  });

  app.post("/api/founder/county-supply/basket/quote", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = basketBodySchema.safeParse(req.body);
      if (!parsed.success) return Errors.badRequest(res, "Invalid basket");
      return res.json(quoteBasket(COUNTY_SUPPLY_SCORES, parsed.data.keys));
    } catch (error) {
      logger.error("[countySupply] basket quote failed", { error });
      return Errors.internal(res, error);
    }
  });

  app.post("/api/founder/county-supply/onboard", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const parsed = onboardBodySchema.safeParse(req.body);
      if (!parsed.success) return Errors.badRequest(res, "Invalid onboard request");
      const outcome = await stageOnboard(parsed.data.state, parsed.data.county, actorOf(req));
      return res.json({
        onboard: outcome.onboard,
        cardCreated: outcome.cardCreated,
        cardItemId: outcome.cardItemId,
        message: outcome.onboard.stage === "live"
          ? "Licence recorded; county is live under the recorded terms."
          : "Founder ruling required — a decision card is open in the Decisions inbox. The licence records once it reads approved.",
      });
    } catch (error) {
      logger.error("[countySupply] onboard staging failed", { error });
      return Errors.internal(res, error);
    }
  });

  app.post("/api/founder/county-supply/onboard/:id/complete", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const id = Number(routeParam(req.params.id));
      if (!Number.isInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid onboard id");
      const onboard = await recordLicenceAndGoLive(id, actorOf(req));
      return res.json({ onboard, message: "Licence recorded; county is live under the recorded terms." });
    } catch (error) {
      logger.error("[countySupply] onboard completion failed", { error });
      return Errors.internal(res, error);
    }
  });
}
