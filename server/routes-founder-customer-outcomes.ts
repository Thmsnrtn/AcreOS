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
 *
 * GET /api/founder/letter/held — what the system held for you: the founder's
 * away posture (awayStatus) and every pending decision card stamped "held for
 * the founder" (heldForFounder), rendered by the Letter, the Decisions door
 * and the briefing email through the same heldForYouLines(). A failed held
 * read is null ("not measured"), never "nothing held".
 */
import type { Express, Response } from "express";
import { isAuthenticated, requireFounder } from "./auth";
import type { AuthenticatedRequest } from "./types/request";
import { Errors } from "./utils/errors";
import { platformCustomerOutcomes } from "./services/growth/customerOutcome";
import { computeFounderWeek } from "./services/founder/founderWeek";
import { readNightlySelfTest } from "./services/founder/nightlySelfTest";
import { awayStatus, heldForFounder } from "./services/founderAway";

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

  app.get(
    "/api/founder/letter/held",
    isAuthenticated,
    requireFounder,
    async (_req: AuthenticatedRequest, res: Response) => {
      try {
        // Both readers never throw: awayStatus() errs toward away, and
        // heldForFounder() returns null on a failed read.
        const away = await awayStatus();
        const held = await heldForFounder(away.away ? away.lastActivityAt : null);
        return res.json({ away, held });
      } catch (err) {
        return Errors.internal(res, err as Error);
      }
    },
  );
}
