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
 * the rehearsal observes is what the daily job does.
 *
 * FOREIGN-ROW GUARD. `runRentCycle` is a PLATFORM sweep and takes no scope:
 * it generates charges for every org holding a generatable lease and flips
 * every org's past-due charges to late. The rehearsal database is shared
 * with other real-database test files running in parallel (vitest's forks
 * pool), several of which seed active leases and charges. A rehearsal must
 * never move another test's rows, so the hook REFUSES (409) while any lease
 * outside the walk org is in a generatable status — every row the cycle
 * could touch hangs off such a lease (its late scan joins active leases).
 * It waits a bounded time first, because those files remove their fixtures
 * when they finish; a lease that never goes away keeps the refusal, loudly.
 * The check-then-run window is not a lock: a lease inserted in the
 * milliseconds between the check and the sweep is not caught.
 *
 * Imports are dynamic for the same reason as the driver's: this module is
 * loaded after the rehearsal test registers its mocks and points
 * DATABASE_URL at the real database.
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";

const router = Router();

// A rehearsal makes a handful of calls; anything more is not a rehearsal.
router.use(rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: false, legacyHeaders: false }));

/** How long the hook waits for other test files' leases to clear before refusing. */
const FOREIGN_WAIT_MS = 90_000;
const FOREIGN_POLL_MS = 1_000;

async function foreignGeneratableLeases(orgId: number): Promise<number> {
  const { pool } = await import("../../../server/db");
  const { GENERATABLE_LEASE_STATUSES } = await import("@shared/rental/leaseActivation");
  const res = await pool.query(
    `SELECT count(*)::int AS n FROM rental_leases WHERE organization_id <> $1 AND status = ANY($2::text[])`,
    [orgId, [...GENERATABLE_LEASE_STATUSES]],
  );
  return Number(res.rows[0]?.n ?? 0);
}

router.post("/rent-cycle", async (req: any, res) => {
  try {
    const orgId = Number(req.organizationId);
    if (!Number.isInteger(orgId) || orgId <= 0) {
      res.status(400).json({ error: "NO_WALK_ORG", message: "the rehearsal hook needs the walk org" });
      return;
    }
    // Tests may shorten the wait (the falsification test does); never lengthen it.
    const requested = Number(req.query?.waitMs);
    const waitMs = Number.isFinite(requested) && requested >= 0 ? Math.min(requested, FOREIGN_WAIT_MS) : FOREIGN_WAIT_MS;
    const deadline = Date.now() + waitMs;
    let foreign = await foreignGeneratableLeases(orgId);
    while (foreign > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, FOREIGN_POLL_MS));
      foreign = await foreignGeneratableLeases(orgId);
    }
    if (foreign > 0) {
      res.status(409).json({
        error: "FOREIGN_GENERATABLE_LEASES",
        message: `${foreign} generatable lease(s) belong to other orgs; the rehearsal will not run the platform rent cycle over them`,
      });
      return;
    }
    const { runRentCycle } = await import("../../../server/services/rentCycle");
    const result = await runRentCycle();
    res.json({ job: "rent_cycle_daily", entryPoint: "runRentCycle", platformTotals: result });
  } catch {
    res.status(500).json({ error: "REHEARSAL_HOOK_FAILED", message: "the rehearsal hook failed; see the test output" });
  }
});

export default router;
