/**
 * Per-run cleanup for the Stripe Land smoke fixture
 * (scripts/stripe-land-smoke-fixture.mjs).
 *
 * WHY. Every run creates one fresh note in the dedicated smoke org, and
 * nothing ever removed it. The org's plan caps notes at 50, so the 51st run
 * died in fixture setup with 429 PLAN_LIMIT_REACHED before any payment
 * activity, and every run after it would too (main 51ccbc9bc, 2026-12-13).
 * A per-run org is not available, because each org needs one-time Connect
 * onboarding. So the run cleans up after itself, as the BH suite's runs
 * already do (scripts/lib/stripe-bh-smoke-cleanup.mjs).
 *
 * WHAT IT DOES, through the product's own API as the smoke user:
 *   1. GET /api/notes/:id. The note must still carry this suite's marker
 *      borrower name (FIXTURE_BORROWER_NAME, which setup also writes). A
 *      note without it is not deleted. The id comes from a file on disk,
 *      and a cleanup that deletes whatever id it is handed is a cleanup
 *      that can delete the wrong note.
 *   2. DELETE /api/notes/:id. This frees the note's plan slot.
 *
 * WHAT THAT DELETE TOUCHES. Unlike the BH cleanup, which soft-deletes, the
 * product's note delete is a HARD delete (storage.deleteNote), and the
 * note's `payments` rows go with it (payments.note_id is ON DELETE CASCADE,
 * migrations/0024_cascade_critical_fks.sql). Those rows are the test-mode
 * posting this same run created and `verify` has already read. Stripe's
 * own record of the test charge is not touched. The note's other child
 * tables are not cascades. If a background job ever writes one of them for
 * a fixture note, the delete fails, and this step reports that failure
 * rather than hiding it.
 *
 * HONESTY. Cleanup is housekeeping, not an assertion. But a cleanup that
 * silently stops working is exactly how the saturation built up unseen.
 * So every step is logged, and the result says plainly what is left behind.
 * The caller turns `complete: false` into a visible failure of the cleanup
 * STEP, which the workflow runs after, and separately from, the payment
 * verdict.
 *
 * The request function is injected so the logic is testable without a
 * network: `request(path, { method, body })` resolves `{ status, text }`.
 */

/** The borrower name setup gives every per-run fixture note. */
export const FIXTURE_BORROWER_NAME = "Stripe Land Smoke (per-run fixture)";

/** Statuses that mean "already gone" for an idempotent re-run. */
const ALREADY_DONE = new Set([404]);

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {{ noteId?: unknown }} fixture
 *   whatever the fixture file holds; the id is validated before use.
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
  const done = () => ({ complete: steps.every((s) => s.outcome !== "failed"), steps });

  const noteId = fixture?.noteId;
  if (!Number.isInteger(noteId) || noteId <= 0) {
    record("confirm fixture note", "skipped", "no note id in the fixture, so setup did not get that far");
    return done();
  }

  // 1. Confirm the note is this suite's fixture before deleting anything.
  try {
    const res = await request(`/api/notes/${noteId}`, { method: "GET" });
    if (ALREADY_DONE.has(res.status)) {
      record("confirm fixture note", "already_gone", `note ${noteId}`);
      return done();
    }
    if (res.status !== 200) {
      record("confirm fixture note", "failed", `GET note -> ${res.status}: ${String(res.text).slice(0, 200)}`);
      return done();
    }
    const json = parseJson(res.text);
    const note = json?.note ?? json;
    const name = note?.borrowerName;
    if (name !== FIXTURE_BORROWER_NAME) {
      record(
        "confirm fixture note",
        "failed",
        `note ${noteId} does not carry the fixture marker (borrowerName ${JSON.stringify(name ?? null).slice(0, 80)}), so it is not deleted`,
      );
      return done();
    }
    record("confirm fixture note", "done", `note ${noteId}`);
  } catch (err) {
    record("confirm fixture note", "failed", `GET note threw: ${String(err).slice(0, 200)}`);
    return done();
  }

  // 2. Delete it, which frees the plan slot.
  try {
    const res = await request(`/api/notes/${noteId}`, { method: "DELETE" });
    if (res.status === 200 || res.status === 204) record("delete note", "done", `note ${noteId}`);
    else if (ALREADY_DONE.has(res.status)) record("delete note", "already_gone", `note ${noteId}`);
    else record("delete note", "failed", `DELETE note -> ${res.status}: ${String(res.text).slice(0, 200)}`);
  } catch (err) {
    record("delete note", "failed", `DELETE note threw: ${String(err).slice(0, 200)}`);
  }

  return done();
}
