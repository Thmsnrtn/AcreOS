/**
 * Journey-proof harness — the realdb driver's job hook (CI rehearsal only).
 *
 * Some legs are not API acts: the daily rent cycle's late-rent trigger runs
 * inside `runRentCycle`, the exact function the scheduled job
 * (`rent_cycle_daily`, server/jobs/expiryDetectorJobs.ts) calls, and no
 * product route invokes it. On staging the operator runs that deployed
 * function in-machine (the step is `staging.mode: "manual"`); in the
 * rehearsal a spec reaches it through this router, which the realdb driver
 * mounts like any other `realdbRoutes` entry. A spec still imports no
 * server code: the leg is an `api` call against a path that exists only in
 * the rehearsal app.
 *
 * This is NOT a product route and is never mounted by the server. It calls
 * the real job function with no arguments (the job's own clock), so what
 * the rehearsal observes is what the daily job does — including that it is
 * a PLATFORM sweep: it visits every org with a generatable lease in the
 * rehearsal database, not only the walk org. Legs that read its effects must
 * read them org-scoped; the run totals it returns are platform totals.
 *
 * Imports are dynamic for the same reason as the driver's: this module is
 * loaded after the rehearsal test registers its mocks and points
 * DATABASE_URL at the real database.
 */
import { Router } from "express";

const router = Router();

router.post("/rent-cycle", async (_req, res) => {
  try {
    const { runRentCycle } = await import("../../../server/services/rentCycle");
    const result = await runRentCycle();
    res.json({ job: "rent_cycle_daily", entryPoint: "runRentCycle", platformTotals: result });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
