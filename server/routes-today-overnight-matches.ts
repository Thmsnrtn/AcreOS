/**
 * GET /api/today/overnight-matches — last night's tax-sale matches, for the
 * caller's org only (the Today panel, client/src/components/today/
 * OvernightMatches.tsx).
 *
 * The overnight deal machine (server/jobs/autonomousDealMachine.ts) matches
 * each org's own available tax-sale listings against the buy box the org set
 * and records its top matches in the org's own slice of one platform
 * `background_jobs` row. This route reads the latest COMPLETED run row — a
 * platform row, as the 13 UTC briefing sender reads it (background_jobs has
 * no organization column) — and returns only the caller's slice through
 * `overnightMatchesForOrg`, the per-org fence. The org id comes from the
 * session (req.organization), never from the client.
 *
 * Mounted in server/routes.ts AHEAD of /api/today and WITHOUT todayGuard,
 * like the brief archive: it calls no model, so the per-org AI budget and the
 * Today burst cap must not be spent or able to refuse it.
 */

import { Router, type Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { backgroundJobs } from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId } from "./types/request";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { db } from "./db";
import { overnightMatchesForOrg } from "./services/overnightMatches";

const router = Router();

function isoOrNull(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const t = d instanceof Date ? d : new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

router.get("/", async (req: AuthenticatedRequest, res: Response) => {
  try {
    const orgId = getOrganizationId(req);
    const [run] = await db
      .select({
        result: backgroundJobs.result,
        completedAt: backgroundJobs.completedAt,
        scheduledFor: backgroundJobs.scheduledFor,
      })
      .from(backgroundJobs)
      .where(and(eq(backgroundJobs.type, "autonomous_deal_machine"), eq(backgroundJobs.status, "completed")))
      .orderBy(desc(backgroundJobs.scheduledFor))
      .limit(1);

    const view = overnightMatchesForOrg(run?.result, orgId);
    res.json({
      ...view,
      // When the run that recorded this org's slice finished. No slice, no time.
      runAt: view.state === "no_run" || !run ? null : isoOrNull(run.completedAt ?? run.scheduledFor),
    });
  } catch (error) {
    logger.error("Overnight matches read error", error instanceof Error ? error : undefined);
    Errors.internal(res, error);
  }
});

export default router;
