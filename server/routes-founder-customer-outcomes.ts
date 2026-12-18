/**
 * Founder Letter: customer outcomes across all organizations (W5b) —
 * read-only, founder-only, a section of the Letter (/founder), not a new door.
 * Aggregates only: no organization id, name or per-org row leaves the server
 * (server/services/growth/customerOutcome.ts platformCustomerOutcomes).
 *
 * GET /api/founder/letter/week — the Letter's "this week" section: measured
 * outcomes (new paying, churned, MRR change, deals closed, note payments
 * received) and FOUNDER LOAD (how many times the business needed the founder,
 * per paying customer, by cause), this week vs last week. Counts only; the
 * SAME computeFounderWeek() the 7am briefing email calls.
 *
 * GET /api/founder/letter/self-test — did the product work last night? The
 * nightly five-vertical self-test's latest verdicts (readNightlySelfTest),
 * rendered by the Letter and the briefing email through the same
 * nightlySelfTestLines(). Unreadable is "not_measured", never a pass.
 */
import type { Express, Response } from "express";
import { isAuthenticated, requireFounder } from "./auth";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import { platformCustomerOutcomes } from "./services/growth/customerOutcome";
import { computeFounderWeek } from "./services/founder/founderWeek";
import { readNightlySelfTest } from "./services/founder/nightlySelfTest";

export function registerFounderCustomerOutcomeRoutes(app: Express): void {
  app.get(
    "/api/founder/customer-outcomes",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        return res.json(await platformCustomerOutcomes());
      } catch (err) {
        return Errors.internal(res, err as Error);
      }
    },
  );

  app.get(
    "/api/founder/letter/week",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        return res.json(await computeFounderWeek());
      } catch (err) {
        return Errors.internal(res, err as Error);
      }
    },
  );

  app.get(
    "/api/founder/letter/self-test",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        return res.json(await readNightlySelfTest());
      } catch (err) {
        return Errors.internal(res, err as Error);
      }
    },
  );
}
