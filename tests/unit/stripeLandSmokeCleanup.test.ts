/**
 * Stripe Land smoke: the run cleans up after itself.
 *
 * Every run creates one fresh note in the dedicated smoke org, and nothing
 * removed it. The org's plan caps notes at 50, so once 50 runs had gone by,
 * setup 429'd PLAN_LIMIT_REACHED on every run, before any payment activity
 * (main 51ccbc9bc, 2026-12-13). The cure is a final cleanup step that
 * deletes the run's note through the product's own API, but only once it
 * has confirmed that the note is this suite's fixture.
 *
 * Pinned here:
 *   1. behaviour: the exact requests cleanup sends, in order, and the
 *      verdicts it reaches (done / already gone / failed / skipped);
 *   2. a note without the fixture's own terms, or one that could not be
 *      read, is never deleted. (The confirm first keyed on a borrower name
 *      the create schema drops, so it could never pass; this file's mock
 *      encoded that impossible shape. The mock now carries the shape GET
 *      /api/notes/:id really serves, numeric columns as strings, and
 *      stripeLandSmokeCleanupRealRoute.realdb.test.ts runs this cleanup
 *      against the product's own routes on a real database.)
 *   3. an unvalidated id is never put in a URL;
 *   4. WIRING (the part a green module test cannot see): the workflow runs
 *      cleanup after every step that uses the fixture; it runs after a
 *      setup failure, and it is skipped only when verify FAILED (that
 *      note is kept live as evidence). The fixture's `cleanup` mode calls
 *      the module, setup creates the note with the module's own body (the
 *      terms the confirm checks), and setup writes the note id to disk
 *      before any later call that can fail. Otherwise a half-built run cannot be cleaned.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import yaml from "js-yaml";
import { stripComments as stripJsComments } from "../helpers/stripComments";
import {
  cleanupFixture,
  FIXTURE_NOTE_TERMS,
  fixtureNoteCreateBody,
  // @ts-expect-error — plain ESM script module with no type declarations
} from "../../scripts/lib/stripe-land-smoke-cleanup.mjs";

type Call = { path: string; method: string; body?: string };
type Reply = { status: number; text?: string } | Error;
type StepOut = { step: string; outcome: string; detail: string };

function fakeRequest(replies: Record<string, Reply>) {
  const calls: Call[] = [];
  const request = async (path: string, init: { method: string; body?: string }) => {
    calls.push({ path, method: init.method, body: init.body });
    const reply = replies[`${init.method} ${path}`];
    if (!reply) throw new Error(`unexpected request ${init.method} ${path}`);
    if (reply instanceof Error) throw reply;
    return { status: reply.status, text: reply.text ?? "" };
  };
  return { request, calls };
}

const quiet = () => undefined;
// The shape GET /api/notes/:id serves: the raw notes row, numeric() columns
// as strings, no borrower name (the notes table has no name column).
const fixtureRow = (extra: Record<string, unknown> = {}) => ({
  id: 9,
  originalPrincipal: "53100.00",
  interestRate: "9.50",
  termMonths: 120,
  borrowerId: null,
  status: "pending",
  ...extra,
});
const fixtureNote = (extra: Record<string, unknown> = {}) => JSON.stringify(fixtureRow(extra));

describe("cleanupFixture", () => {
  it("confirms the note is the fixture, then deletes it, and reports complete", async () => {
    const { request, calls } = fakeRequest({
      "GET /api/notes/9": { status: 200, text: fixtureNote() },
      "DELETE /api/notes/9": { status: 204 },
    });
    const out = await cleanupFixture({ noteId: 9 }, request, quiet);
    expect(calls).toEqual([
      { path: "/api/notes/9", method: "GET", body: undefined },
      { path: "/api/notes/9", method: "DELETE", body: undefined },
    ]);
    expect(out.complete).toBe(true);
    expect(out.steps.map((s: StepOut) => s.outcome)).toEqual(["done", "done"]);
  });

  it("reads the marker from either read-back shape ({ note } or the bare row)", async () => {
    const { request, calls } = fakeRequest({
      "GET /api/notes/9": { status: 200, text: JSON.stringify({ note: JSON.parse(fixtureNote()) }) },
      "DELETE /api/notes/9": { status: 204 },
    });
    const out = await cleanupFixture({ noteId: 9 }, request, quiet);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    expect(out.complete).toBe(true);
  });

  it("a note that is already gone is an idempotent re-run, not a failure, and sends no DELETE", async () => {
    const { request, calls } = fakeRequest({ "GET /api/notes/9": { status: 404 } });
    const out = await cleanupFixture({ noteId: 9 }, request, quiet);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(out.complete).toBe(true);
    expect(out.steps.map((s: StepOut) => s.outcome)).toEqual(["already_gone"]);

    const raced = fakeRequest({
      "GET /api/notes/9": { status: 200, text: fixtureNote() },
      "DELETE /api/notes/9": { status: 404 },
    });
    const out2 = await cleanupFixture({ noteId: 9 }, raced.request, quiet);
    expect(out2.complete).toBe(true);
    expect(out2.steps[1].outcome).toBe("already_gone");
  });

  it("the terms are the walk's, and setup's create body carries exactly them", () => {
    expect(FIXTURE_NOTE_TERMS).toEqual({ originalPrincipal: 53100, interestRate: 9.5, termMonths: 120 });
    expect(fixtureNoteCreateBody()).toEqual({ originalPrincipal: "53100", interestRate: "9.5", termMonths: 120, status: "performing" });
    expect(Object.isFrozen(FIXTURE_NOTE_TERMS)).toBe(true);
  });

  it("accepts the terms however the numeric columns are rendered", async () => {
    for (const row of [
      fixtureRow(),
      fixtureRow({ originalPrincipal: "53100", interestRate: "9.5" }),
      fixtureRow({ originalPrincipal: 53100, interestRate: 9.5 }),
      fixtureRow({ termMonths: "120" }),
    ]) {
      const { request, calls } = fakeRequest({
        "GET /api/notes/9": { status: 200, text: JSON.stringify(row) },
        "DELETE /api/notes/9": { status: 200 },
      });
      const out = await cleanupFixture({ noteId: 9 }, request, quiet);
      expect(calls.map((c) => c.method), JSON.stringify(row)).toEqual(["GET", "DELETE"]);
      expect(out.complete).toBe(true);
    }
  });

  it("never deletes a note that does not carry the fixture's terms, and says so as a failure", async () => {
    for (const body of [
      // a real note: different terms
      fixtureNote({ originalPrincipal: "250000.00", interestRate: "7.25", termMonths: 360 }),
      // one term off is enough
      fixtureNote({ originalPrincipal: "53100.01" }),
      fixtureNote({ interestRate: "9.49" }),
      fixtureNote({ termMonths: 121 }),
      // a term missing, null, empty or unparseable is a mismatch, never a pass
      JSON.stringify({ id: 9, interestRate: "9.50", termMonths: 120 }),
      fixtureNote({ interestRate: null }),
      fixtureNote({ originalPrincipal: "" }),
      fixtureNote({ termMonths: "one hundred twenty" }),
      // the right terms on a DIFFERENT note than the one asked for
      fixtureNote({ id: 10 }),
      JSON.stringify({ note: fixtureRow({ id: "9; DROP" }) }),
      // the old marker shape alone confirms nothing
      JSON.stringify({ id: 9, borrowerName: "Stripe Land Smoke (per-run fixture)" }),
      JSON.stringify({ id: 9 }),
      "not json",
    ]) {
      const { request, calls } = fakeRequest({ "GET /api/notes/9": { status: 200, text: body } });
      const out = await cleanupFixture({ noteId: 9 }, request, quiet);
      expect(calls.map((c) => c.method), body).toEqual(["GET"]);
      expect(out.complete).toBe(false);
      expect(out.steps[0]).toMatchObject({ step: "confirm fixture note", outcome: "failed" });
      expect(out.steps[0].detail).toContain("not deleted");
    }
  });

  it("a note it could not read (status or throw) is never deleted, and the result is NOT complete", async () => {
    for (const reply of [
      { status: 500, text: "boom" },
      { status: 403, text: "no" },
      // A non-200 whose body happens to carry the marker is still unread:
      // only a 200 read-back counts as confirmation.
      { status: 500, text: fixtureNote() },
      { status: 304, text: fixtureNote() },
      new Error("socket hang up"),
    ] as Reply[]) {
      const { request, calls } = fakeRequest({ "GET /api/notes/9": reply });
      const out = await cleanupFixture({ noteId: 9 }, request, quiet);
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
      expect(out.complete).toBe(false);
      expect(out.steps[0].outcome).toBe("failed");
    }
  });

  it("a delete that is refused or throws is a failure, never a silent pass", async () => {
    for (const reply of [{ status: 403, text: "no permission" }, { status: 500, text: "fk violation" }, new Error("reset")] as Reply[]) {
      const { request } = fakeRequest({
        "GET /api/notes/9": { status: 200, text: fixtureNote() },
        "DELETE /api/notes/9": reply,
      });
      const out = await cleanupFixture({ noteId: 9 }, request, quiet);
      expect(out.complete).toBe(false);
      expect(out.steps[1]).toMatchObject({ step: "delete note", outcome: "failed" });
    }
  });

  it("a fixture setup never wrote sends nothing and is complete", async () => {
    const none = fakeRequest({});
    const out = await cleanupFixture({}, none.request, quiet);
    expect(none.calls).toEqual([]);
    expect(out.complete).toBe(true);
    expect(out.steps[0].outcome).toBe("skipped");
  });

  it("never interpolates an unvalidated id into a URL", async () => {
    for (const bad of ["9", "9; DROP", 0, -3, 1.5, NaN, null, undefined, {}]) {
      const r = fakeRequest({});
      const out = await cleanupFixture({ noteId: bad }, r.request, quiet);
      expect(r.calls, String(bad)).toEqual([]);
      expect(out.steps.every((s: StepOut) => s.outcome === "skipped")).toBe(true);
    }
  });
});

// ── Wiring ──────────────────────────────────────────────────────────────────

const WORKFLOW = ".github/workflows/stripe-land-smoke.yml";
const FIXTURE = "scripts/stripe-land-smoke-fixture.mjs";

type Step = { name?: string; id?: string; run?: string; uses?: string; if?: string };

function steps(): Step[] {
  const doc = yaml.load(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  const job = doc.jobs["stripe-land-smoke"];
  expect(job, "the stripe-land-smoke job must exist").toBeTruthy();
  return job.steps;
}

const squash = (v: string | undefined) => (v ?? "").replace(/\s+/g, "").replace(/^\$\{\{(.*)\}\}$/, "$1");
const runs = (s: Step, mode: string) => new RegExp(`stripe-land-smoke-fixture\\.mjs\\s+${mode}\\b`).test(s.run ?? "");

describe("stripe-land-smoke cleanup wiring", () => {
  it("the workflow runs the fixture's cleanup mode under always(), skipped only when verify failed", () => {
    const s = steps();
    const cleanup = s.filter((x) => runs(x, "cleanup"));
    expect(cleanup, "exactly one workflow step must run `stripe-land-smoke-fixture.mjs cleanup`").toHaveLength(1);
    expect(squash(cleanup[0].if)).toBe("always()&&steps.verify.outcome!='failure'");
  });

  it("the ids that condition reads are the real setup and verify steps", () => {
    const s = steps();
    const setup = s.filter((x) => runs(x, "setup"));
    const verify = s.filter((x) => runs(x, "verify"));
    expect(setup).toHaveLength(1);
    expect(verify).toHaveLength(1);
    expect(setup[0].id).toBe("setup");
    expect(verify[0].id).toBe("verify");
    // No other step may take either id, or the conditions would read the wrong step.
    expect(s.filter((x) => x.id === "setup" || x.id === "verify")).toHaveLength(2);
  });

  it("verify is skipped when setup failed, so a half-built run still reaches cleanup", () => {
    // If verify ran after a failed setup it would fail on the partial
    // fixture, and cleanup (skipped when verify failed) would strand the note.
    const verify = steps().find((x) => runs(x, "verify"));
    expect(squash(verify?.if)).toBe("!cancelled()&&steps.setup.outcome=='success'");
  });

  it("cleanup runs AFTER every step that reads or pays against the fixture", () => {
    const s = steps();
    const cleanupIdx = s.findIndex((x) => runs(x, "cleanup"));
    const dependents = s
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => runs(x, "setup") || runs(x, "verify") || /playwright test/.test(x.run ?? ""));
    expect(dependents.length).toBe(3); // setup, browser payment, verify
    for (const { x, i } of dependents) {
      expect(cleanupIdx, `cleanup must come after: ${x.name ?? x.run}`).toBeGreaterThan(i);
    }
  });

  it("the fixture dispatches `cleanup` to the shared module", () => {
    const src = stripJsComments(readFileSync(FIXTURE, "utf8"));
    expect(src).toMatch(/mode === "cleanup"\)\s*await cleanup\(\)/);
    expect(src).toContain("./lib/stripe-land-smoke-cleanup.mjs");
    expect(src).toMatch(/cleanupFixture\(/);
  });

  it("setup creates the note with the module's own body, not a copy of its terms", () => {
    const src = stripJsComments(readFileSync(FIXTURE, "utf8"));
    const setupBody = src.slice(src.indexOf("async function setup()"), src.indexOf("async function verify()"));
    expect(setupBody).toMatch(/body:\s*JSON\.stringify\(fixtureNoteCreateBody\(\)\)/);
    // No hand-written copy of the terms that could drift from the confirm.
    expect(setupBody).not.toMatch(/originalPrincipal\s*:/);
    expect(setupBody).not.toMatch(/interestRate\s*:/);
    expect(setupBody).not.toMatch(/termMonths\s*:/);
    // And no field the create schema drops.
    expect(setupBody).not.toMatch(/borrowerName\s*:/);
  });

  it("setup writes the note id to disk before any later call can fail", () => {
    const src = stripJsComments(readFileSync(FIXTURE, "utf8"));
    const setupBody = src.slice(src.indexOf("async function setup()"), src.indexOf("async function verify()"));
    const create = setupBody.indexOf('"/api/notes"');
    const readBack = setupBody.indexOf("appFetch(`/api/notes/${noteId}`)");
    const link = setupBody.indexOf("payment-link/");
    expect(create).toBeGreaterThan(-1);
    expect(readBack).toBeGreaterThan(create);
    expect(link).toBeGreaterThan(create);
    // 2026-12-30: a pending note takes no payment, so setup originates it first.
    const originate = setupBody.search(/\/originate`,\s*\{\s*method: "POST",\s*body: JSON\.stringify\(fixtureOriginateBody\(\)\)/);
    expect(originate).toBeGreaterThan(create);
    expect(originate).toBeLessThan(link);
    const writes = [...setupBody.matchAll(/await writeFixture\(([^)]*)\)/g)].map((m) => ({ at: m.index ?? 0, arg: m[1] }));
    // a write carrying noteId happens after the create and before the first later API call
    expect(writes.some((w) => w.arg.includes("noteId") && w.at > create && w.at < readBack && w.at < link)).toBe(true);
    // the final fixture keeps noteId, so the last write cannot drop it
    expect(setupBody).toMatch(/const fixture = \{[^}]*noteId/);
    expect(writes.some((w) => w.arg === "fixture")).toBe(true);
  });
});
