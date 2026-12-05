/**
 * Per-run cleanup for the Stripe BH smoke fixture
 * (scripts/stripe-bh-smoke-fixture.mjs).
 *
 * WHY. Every run of the suite creates one property + one lease + its rent
 * charges inside the dedicated smoke org, and nothing ever removed them, so
 * the org accumulated a property, an active lease and open scheduled-charge
 * state per run, forever (the workflow header called this "the price of a
 * replayable fixture"). A per-run org is not available — each org needs
 * one-time Connect onboarding — so the run cleans up after itself instead.
 *
 * WHAT IT DOES, through the product's own API as the smoke user:
 *   1. PATCH /api/leases/:id {status:"ended"} — an ended lease leaves the
 *      generatable statuses, so the planner and the expiry scan stop
 *      touching it. The lease, its charges and the payment postings stay
 *      on the ledger as records.
 *   2. DELETE /api/properties/:id — the product's soft delete
 *      (status "deleted"), which stops the property counting against the
 *      org's plan limit.
 * Nothing is hard-deleted and no money record is touched.
 *
 * HONESTY. Cleanup is housekeeping, not an assertion, but a cleanup that
 * silently stops working is exactly how the accumulation came back unseen.
 * So every step is logged, a step that fails does not stop the next one
 * (a lease that will not end must not strand its property), and the result
 * says plainly what is left behind. The caller turns `complete: false`
 * into a visible failure of the cleanup STEP — which the workflow runs
 * after, and separately from, the payment verdict.
 *
 * The request function is injected so the logic is testable without a
 * network: `request(path, { method, body })` resolves `{ status, text }`.
 */

/** Statuses that mean "already gone / already ended" for an idempotent re-run. */
const ALREADY_DONE = new Set([404]);

/**
 * @param {{ leaseId?: unknown, propertyId?: unknown }} fixture
 *   whatever the fixture file holds; each id is validated before use.
 * @param {(path: string, init: { method: string, body?: string }) => Promise<{ status: number, text: string }>} request
 * @param {(line: string) => void} [log]
 * @returns {Promise<{ complete: boolean, steps: Array<{ step: string, outcome: "done" | "already_gone" | "skipped" | "failed", detail: string }> }>}
 */
export async function cleanupFixture(fixture, request, log = console.log) {
  const steps = [];
  const record = (step, outcome, detail) => {
    steps.push({ step, outcome, detail });
    log(`cleanup: ${step} -> ${outcome}${detail ? ` (${detail})` : ""}`);
  };

  const leaseId = fixture?.leaseId;
  const propertyId = fixture?.propertyId;
  const validLease = typeof leaseId === "string" && leaseId.length > 0;
  const validProperty = Number.isInteger(propertyId) && propertyId > 0;

  if (!validLease) {
    record("end lease", "skipped", "no lease id in the fixture — setup did not get that far");
  } else {
    try {
      const res = await request(`/api/leases/${encodeURIComponent(leaseId)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "ended" }),
      });
      if (res.status === 200) record("end lease", "done", `lease ${leaseId}`);
      else if (ALREADY_DONE.has(res.status)) record("end lease", "already_gone", `lease ${leaseId}`);
      else record("end lease", "failed", `PATCH lease -> ${res.status}: ${String(res.text).slice(0, 200)}`);
    } catch (err) {
      record("end lease", "failed", `PATCH lease threw: ${String(err).slice(0, 200)}`);
    }
  }

  if (!validProperty) {
    record("delete property", "skipped", "no property id in the fixture — setup did not get that far");
  } else {
    try {
      const res = await request(`/api/properties/${propertyId}`, { method: "DELETE" });
      if (res.status === 200 || res.status === 204) record("delete property", "done", `property ${propertyId}`);
      else if (ALREADY_DONE.has(res.status)) record("delete property", "already_gone", `property ${propertyId}`);
      else record("delete property", "failed", `DELETE property -> ${res.status}: ${String(res.text).slice(0, 200)}`);
    } catch (err) {
      record("delete property", "failed", `DELETE property threw: ${String(err).slice(0, 200)}`);
    }
  }

  return { complete: steps.every((s) => s.outcome !== "failed"), steps };
}
