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
 *   1. GET /api/notes/:id. The note must carry this suite's own fixed terms
 *      (FIXTURE_NOTE_TERMS: $53,100 / 9.5% / 120 months, which setup also
 *      creates it with). A note without them is not deleted. The id comes
 *      from a file on disk, and a cleanup that deletes whatever id it is
 *      handed is a cleanup that can delete the wrong note.
 *
 *      Why terms and not a name: this confirm first keyed on a borrower name
 *      setup sent. POST /api/notes parses its body through insertNoteSchema,
 *      which has no such field, so the name was dropped at create and no
 *      read-back could ever carry it. The confirm therefore failed on every
 *      run and the org re-accumulated one note per run (desk 7818441335,
 *      run 50140302713: "note 230 does not carry the fixture marker"). The
 *      terms are fields the product stores and serves, so the read-back can
 *      actually prove them.
 *   2. DELETE /api/notes/:id. This frees the note's plan slot.
 *
 * WHAT THAT DELETE TOUCHES. Since #1448 (founder ruling 2026-12-15, migration
 * 0330) the product's note delete is a SOFT delete: it stamps the note
 * `deleted_at` / `deleted_by`, readers stop serving it, and it no longer
 * counts against the plan's note cap. The note's `payments` rows are never
 * removed. payments.note_id is ON DELETE RESTRICT, so even a hard delete of a
 * note with payments is refused. So cleanup does not destroy this run's
 * payment evidence: the posting `verify` read stays in the ledger, and a
 * second GET of the note answers 404 (already gone). Stripe's own record of
 * the test charge is not touched.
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

/**
 * The fixed terms setup creates every per-run fixture note with: the
 * 2026-11-30 walk's ($53,100 / 9.5% / 120 months -> $687.10/mo). Setup reads
 * them from here, so the confirm and the create cannot drift apart.
 */
export const FIXTURE_NOTE_TERMS = Object.freeze({ originalPrincipal: 53100, interestRate: 9.5, termMonths: 120 });

/**
 * The exact body setup POSTs to /api/notes. Kept here, beside the confirm,
 * so a real-database test can create a note through the product's own route
 * with the body setup sends and then run this cleanup against it.
 *
 * numeric() columns are STRINGS in the canonical contract (shared/forms/
 * note.ts: originalPrincipal / interestRate are z.string(); the server
 * parses uncoerced). Sending JSON numbers 400s with "expected string,
 * received number" (first real run 47021635130, 2026-12-02). No borrower
 * name: the create schema has no such field and drops it.
 */
export function fixtureNoteCreateBody() {
  return {
    originalPrincipal: String(FIXTURE_NOTE_TERMS.originalPrincipal),
    interestRate: String(FIXTURE_NOTE_TERMS.interestRate),
    termMonths: FIXTURE_NOTE_TERMS.termMonths,
    status: "performing",
  };
}

/**
 * The body setup originates the note with, as a lender selling raw land does.
 * A created note is pending and takes no payment until it is originated, so
 * without this the payment link is refused (NOTE_NOT_TAKING_PAYMENTS, main
 * 17be338d3, 2026-12-30).
 */
export function fixtureOriginateBody() {
  return { atrExemptionCode: "raw_land" };
}

/**
 * Does a read-back note carry the fixture's terms? Numeric columns arrive as
 * strings ("53100.00"), so each is compared as a finite number; a field that
 * is missing or unparseable is a mismatch, never a pass.
 */
export function termsMismatch(note) {
  const off = [];
  for (const [field, want] of Object.entries(FIXTURE_NOTE_TERMS)) {
    const raw = note?.[field];
    const got = typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "") ? Number(raw) : NaN;
    if (!Number.isFinite(got) || got !== want) off.push(`${field} ${JSON.stringify(raw ?? null).slice(0, 40)} (want ${want})`);
  }
  return off;
}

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
    const sameId = Number(note?.id) === noteId;
    const off = termsMismatch(note);
    if (!sameId || off.length > 0) {
      const why = [sameId ? null : `id ${JSON.stringify(note?.id ?? null).slice(0, 20)} is not ${noteId}`, ...off].filter(Boolean).join("; ");
      record(
        "confirm fixture note",
        "failed",
        `note ${noteId} does not carry the fixture's terms (${why}), so it is not deleted`,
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
