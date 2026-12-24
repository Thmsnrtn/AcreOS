/**
 * /api/me/underwriting-defaults — org-scoped owner-finance defaults.
 *
 * Hank fix. blindOfferCalculator hardcoded 9% / 84 months. Texas land
 * standard (and the actual book of any operator writing notes today)
 * is 9.9% / 120 months / 20% down / no balloon. The hardcode meant
 * every blind-offer projection was ~30% off for the operators who
 * actually owner-finance their flips.
 *
 * The defaults live on `organizations.underwritingDefaults.ownerFinance`
 * (migration 0102). Null = legacy 9%/84mo behavior preserved.
 *
 * `targetProfitPct` lives beside them on `underwritingDefaults.landDeal`. It is
 * the profit every suggested land offer leaves room for (fairLandOffer.ts), so
 * the customer sets it here instead of the app reading it off the seller.
 */

import type { Express } from "express";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import {
  getOrganization,
  type AuthenticatedRequest,
} from "./types/request";
import { db } from "./storage";
import { organizations } from "@shared/schema";
import { eq } from "drizzle-orm";
import { logger } from "./utils/logger";
import { Errors } from "./utils/errors";
import { clock } from "./utils/clock";
import { resolveTargetProfit } from "./services/fairLandOffer";

// Default surface read by the client when the org hasn't customised
// anything yet. Texas land standard, modelled after Hank's actual book.
const TEXAS_STANDARD_OWNER_FINANCE = {
  apr: 9.9,
  termMonths: 120,
  downPaymentPct: 20,
  balloon: false,
};

const ownerFinanceSchema = z.object({
  apr: z.number().min(0).max(36),
  termMonths: z.number().int().min(12).max(480),
  downPaymentPct: z.number().min(0).max(100),
  balloon: z.boolean(),
});

const patchSchema = z
  .object({
    ownerFinance: ownerFinanceSchema.optional(),
    targetProfitPct: z.number().min(0).max(90).optional(),
  })
  .refine((b) => b.ownerFinance !== undefined || b.targetProfitPct !== undefined, {
    message: "Nothing to save",
  });

export function registerUnderwritingDefaultsRoutes(app: Express): void {
  app.get(
    "/api/me/underwriting-defaults",
    isAuthenticated,
    getOrCreateOrg,
    async (req, res) => {
      try {
        const org = getOrganization(req as AuthenticatedRequest);
        const current = (org as any).underwritingDefaults?.ownerFinance;
        // Surface the Texas standard as the suggestion when nothing is
        // saved yet — the client's labelled inputs prefill from this so
        // the operator sees a sensible default on first visit.
        res.json({
          ownerFinance: current ?? TEXAS_STANDARD_OWNER_FINANCE,
          isCustomised: !!current,
          suggested: TEXAS_STANDARD_OWNER_FINANCE,
          targetProfit: resolveTargetProfit(org.underwritingDefaults?.landDeal),
        });
      } catch (err) {
        Errors.internal(res, err as Error);
      }
    },
  );

  app.patch(
    "/api/me/underwriting-defaults",
    isAuthenticated,
    getOrCreateOrg,
    async (req, res) => {
      try {
        const org = getOrganization(req as AuthenticatedRequest);
        const parsed = patchSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return Errors.validationFailed(res, parsed.error.issues);
        }
        const { ownerFinance, targetProfitPct } = parsed.data;
        const saved = org.underwritingDefaults ?? {};
        const next = {
          ...saved,
          ...(ownerFinance && { ownerFinance }),
          ...(targetProfitPct !== undefined && {
            landDeal: { ...saved.landDeal, targetProfitPct },
          }),
        };
        await db
          .update(organizations)
          .set({ underwritingDefaults: next, updatedAt: clock.now() })
          .where(eq(organizations.id, org.id));
        logger.info("Updated org underwriting defaults", {
          orgId: org.id,
          ownerFinance,
          targetProfitPct,
        });
        res.json({ ok: true, ownerFinance: next.ownerFinance, targetProfit: resolveTargetProfit(next.landDeal) });
      } catch (err) {
        Errors.internal(res, err as Error);
      }
    },
  );
}
