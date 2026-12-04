/**
 * Stripe BH smoke — the run cleans up after itself.
 *
 * Every run creates a property + lease + charges in the dedicated smoke org.
 * Nothing removed them, so the org accumulated one of each per run. The cure
 * is a final, always-run cleanup step that ends the lease and soft-deletes
 * the property through the product's own API.
 *
 * Pinned here:
 *   1. behaviour: the exact requests cleanup sends, in order, and the
 *      verdicts it reaches (done / already gone / failed / skipped);
 *   2. a failing lease step never strands the property;
 *   3. an unvalidated id is never put in a URL;
 *   4. WIRING (the part a green module test cannot see): the workflow runs
 *      the cleanup step LAST of the work steps and under `always()`, the
 *      fixture's `cleanup` mode is dispatched and calls the module, and
 *      setup writes the property id and lease id to disk before any later
 *      call that can fail — otherwise a half-built run cannot be cleaned.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import yaml from "js-yaml";
// @ts-expect-error — plain ESM script module with no type declarations
import { cleanupFixture } from "../../scripts/lib/stripe-bh-smoke-cleanup.mjs";

type Call = { path: string; method: string; body?: string };
type Reply = { status: number; text?: string } | Error;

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

describe("cleanupFixture", () => {
  it("ends the lease, then soft-deletes the property, and reports complete", async () => {
    const { request, calls } = fakeRequest({
      "PATCH /api/leases/lease-1": { status: 200 },
      "DELETE /api/properties/42": { status: 204 },
    });
    const out = await cleanupFixture({ leaseId: "lease-1", propertyId: 42 }, request, quiet);
    expect(calls).toEqual([
      { path: "/api/leases/lease-1", method: "PATCH", body: JSON.stringify({ status: "ended" }) },
      { path: "/api/properties/42", method: "DELETE", body: undefined },
    ]);
    expect(out.complete).toBe(true);
    expect(out.steps.map((s: { outcome: string }) => s.outcome)).toEqual(["done", "done"]);
  });

  it("a 404 is an idempotent re-run, not a failure", async () => {
    const { request } = fakeRequest({
      "PATCH /api/leases/lease-1": { status: 404 },
      "DELETE /api/properties/42": { status: 404 },
    });
    const out = await cleanupFixture({ leaseId: "lease-1", propertyId: 42 }, request, quiet);
    expect(out.complete).toBe(true);
    expect(out.steps.map((s: { outcome: string }) => s.outcome)).toEqual(["already_gone", "already_gone"]);
  });

  it("a lease step that fails (status or throw) still attempts the property, and the result is NOT complete", async () => {
    for (const leaseReply of [{ status: 500, text: "boom" }, new Error("socket hang up")] as Reply[]) {
      const { request, calls } = fakeRequest({
        "PATCH /api/leases/lease-1": leaseReply,
        "DELETE /api/properties/42": { status: 204 },
      });
      const out = await cleanupFixture({ leaseId: "lease-1", propertyId: 42 }, request, quiet);
      expect(calls.map((c) => c.method)).toEqual(["PATCH", "DELETE"]);
      expect(out.complete).toBe(false);
      expect(out.steps[0].outcome).toBe("failed");
      expect(out.steps[1].outcome).toBe("done");
    }
  });

  it("a property delete that is refused (e.g. 400/403) is a failure, never a silent pass", async () => {
    const { request } = fakeRequest({
      "PATCH /api/leases/lease-1": { status: 200 },
      "DELETE /api/properties/42": { status: 403, text: "no permission" },
    });
    const out = await cleanupFixture({ leaseId: "lease-1", propertyId: 42 }, request, quiet);
    expect(out.complete).toBe(false);
    expect(out.steps[1]).toMatchObject({ step: "delete property", outcome: "failed" });
    expect(out.steps[1].detail).toContain("403");
  });

  it("a fixture setup never finished sends only what it can: property-only, and empty", async () => {
    const propOnly = fakeRequest({ "DELETE /api/properties/7": { status: 204 } });
    const a = await cleanupFixture({ propertyId: 7 }, propOnly.request, quiet);
    expect(propOnly.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /api/properties/7"]);
    expect(a.complete).toBe(true);
    expect(a.steps[0].outcome).toBe("skipped");

    const none = fakeRequest({});
    const b = await cleanupFixture({}, none.request, quiet);
    expect(none.calls).toEqual([]);
    expect(b.complete).toBe(true);
  });

  it("never interpolates an unvalidated id into a URL", async () => {
    const { request, calls } = fakeRequest({});
    const out = await cleanupFixture(
      { leaseId: "", propertyId: "42; DROP" },
      request,
      quiet,
    );
    expect(calls).toEqual([]);
    expect(out.steps.every((s: { outcome: string }) => s.outcome === "skipped")).toBe(true);
    for (const bad of [0, -3, 1.5, NaN, null]) {
      const r = fakeRequest({});
      await cleanupFixture({ propertyId: bad }, r.request, quiet);
      expect(r.calls).toEqual([]);
    }
  });

  it("percent-encodes the lease id", async () => {
    const { request, calls } = fakeRequest({ "PATCH /api/leases/a%2Fb": { status: 200 } });
    await cleanupFixture({ leaseId: "a/b" }, request, quiet);
    expect(calls[0].path).toBe("/api/leases/a%2Fb");
  });
});

// ── Wiring ──────────────────────────────────────────────────────────────────

const WORKFLOW = ".github/workflows/stripe-bh-smoke.yml";
const FIXTURE = "scripts/stripe-bh-smoke-fixture.mjs";

type Step = { name?: string; run?: string; uses?: string; if?: string };

function steps(): Step[] {
  const doc = yaml.load(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  };
  const job = doc.jobs["stripe-bh-smoke"];
  expect(job, "the stripe-bh-smoke job must exist").toBeTruthy();
  return job.steps;
}

/** Source with // and /* *\/ comments removed by a scan that honours strings. */
function stripJsComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
    if (c === '"' || c === "'" || c === "`") {
      const q = c; out += c; i++;
      while (i < src.length && src[i] !== q) { if (src[i] === "\\") { out += src[i++]; } out += src[i++]; }
      out += src[i++] ?? "";
      continue;
    }
    out += c; i++;
  }
  return out;
}

describe("stripe-bh-smoke cleanup wiring", () => {
  it("the workflow has a cleanup step that runs the fixture's cleanup mode under always()", () => {
    const s = steps();
    const idx = s.findIndex((x) => /stripe-bh-smoke-fixture\.mjs\s+cleanup\b/.test(x.run ?? ""));
    expect(idx, "a workflow step must run `stripe-bh-smoke-fixture.mjs cleanup`").toBeGreaterThan(-1);
    expect(s[idx].if?.replace(/\s+/g, "")).toMatch(/^(\$\{\{)?always\(\)(\}\})?$/);
  });

  it("cleanup runs AFTER every step that reads or pays against the fixture", () => {
    const s = steps();
    const cleanupIdx = s.findIndex((x) => /fixture\.mjs\s+cleanup\b/.test(x.run ?? ""));
    const dependents = s
      .map((x, i) => ({ x, i }))
      .filter(({ x }) => /fixture\.mjs\s+(setup|verify)\b/.test(x.run ?? "") || /playwright test/.test(x.run ?? ""));
    expect(dependents.length).toBeGreaterThanOrEqual(3); // setup, browser payments, verify
    for (const { x, i } of dependents) {
      expect(cleanupIdx, `cleanup must come after: ${x.name ?? x.run}`).toBeGreaterThan(i);
    }
  });

  it("the fixture dispatches `cleanup` to the shared module", () => {
    const src = stripJsComments(readFileSync(FIXTURE, "utf8"));
    expect(src).toMatch(/mode === "cleanup"\)\s*await cleanup\(\)/);
    expect(src).toContain("./lib/stripe-bh-smoke-cleanup.mjs");
    expect(src).toMatch(/cleanupFixture\(/);
  });

  it("setup writes the property id, then the lease id, to disk before any later call can fail", () => {
    const src = stripJsComments(readFileSync(FIXTURE, "utf8"));
    const setupBody = src.slice(src.indexOf("async function setup()"), src.indexOf("async function mintB2()"));
    const writes = [...setupBody.matchAll(/await writeFixture\(([^)]*)\)/g)].map((m) => ({ at: m.index ?? 0, arg: m[1] }));
    const leaseCreate = setupBody.indexOf('"/api/leases"');
    const generate = setupBody.indexOf("generate-scheduled");
    const firstLedger = setupBody.indexOf("await ledger(");
    expect(leaseCreate).toBeGreaterThan(-1);
    // a write carrying propertyId happens before the lease is created
    expect(writes.some((w) => w.arg.includes("propertyId") && w.at < leaseCreate)).toBe(true);
    // a write carrying leaseId happens before generate-scheduled and the first ledger read
    expect(writes.some((w) => w.arg === "fixture" && w.at > leaseCreate && w.at < generate + 400 && w.at < firstLedger)).toBe(true);
    // the final fixture keeps propertyId, so later rewrites cannot drop it
    expect(setupBody).toMatch(/const fixture = \{[^}]*propertyId[^}]*leaseId/);
  });
});
