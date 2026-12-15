/**
 * POST /api/founder/dispatches/queue answers each failure by its class.
 *
 * The handler treated EVERY throw from enqueueDispatch as "user-fixable
 * validation" and returned the thrower's text as a 400 — including
 * "enqueueDispatch: insert returned no id", a conflict with no row behind it,
 * and any driver error. Now:
 *   - DispatchInputRefusal (cost, timeout, prompt rules)  → 400, the route's own copy
 *   - EnsembleCapExceededError (monthly cap tripped)       → 429, the figures, how to override
 *   - EnsembleCapReadFailedError (cap unreadable, closed)  → 503, never the read error's text
 *   - anything else                                        → 500, generic
 *
 * The four input rules are driven through the REAL enqueueDispatch too, so the
 * route's class and the queue's throw cannot drift apart. 500 assertions run
 * under NODE_ENV=production, because Errors.internal echoes the message
 * outside production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => ({ enqueue: vi.fn() }));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _s: any, n: any) => {
    req.user = { id: "founder-1" };
    n();
  },
  requireFounder: (_q: any, _s: any, n: any) => n(),
}));
// The route takes enqueueDispatch through the @acreos/solene barrel; only that
// binding is driven. The real queue module stays importable below.
vi.mock("@acreos/solene", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@acreos/solene")>()),
  enqueueDispatch: (...a: unknown[]) => H.enqueue(...a),
}));

import { registerDispatchRoutes } from "../../server/routes-dispatch";
import { DispatchInputRefusal } from "../../server/services/solene/dispatchRefusal";
import { EnsembleCapExceededError, EnsembleCapReadFailedError } from "../../server/services/solene/capitalTracker";
import { DISPATCH_MAX_COST_USD } from "@shared/schema/solene-dispatch";

function app() {
  const a = express();
  a.use(express.json());
  registerDispatchRoutes(a);
  return a;
}

const BODY = { sourceType: "founder_manual", sourceId: "founder:t", agentRole: "iris", promptText: "overnight task" };
const post = (body: object = BODY) => request(app()).post("/api/founder/dispatches/queue").send(body);

// Block bodies on purpose: a hook that RETURNS a function (mockReset returns the
// mock) has it called as a teardown, which would invoke the rejecting mock.
beforeEach(() => {
  H.enqueue.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the route answers enqueue failures by class", () => {
  it("a cost-ceiling refusal is 400 with the route's copy and rule, not the thrower's text", async () => {
    H.enqueue.mockRejectedValue(new DispatchInputRefusal("cost_over_ceiling", "enqueueDispatch: maxCostUsd=$250 exceeds ceiling"));
    const r = await post({ ...BODY, maxCostUsd: 250 });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(
      `A $250 cost cap is over the $${DISPATCH_MAX_COST_USD} per-dispatch ceiling. Lower maxCostUsd, or set founderOverride to run it.`,
    );
    expect(r.body.details).toEqual({ rule: "cost_over_ceiling" });
  });

  it.each([
    ["cost_not_positive", "maxCostUsd must be greater than $0."],
    ["timeout_not_positive", "timeoutMs must be greater than 0."],
    ["prompt_empty", "promptText must contain more than whitespace."],
  ] as const)("refusal %s is 400 with its own copy", async (rule, copy) => {
    H.enqueue.mockRejectedValue(new DispatchInputRefusal(rule, `enqueueDispatch: ${rule}`));
    const r = await post();
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(copy);
  });

  it("a tripped monthly cap is 429 with its figures and the override", async () => {
    H.enqueue.mockRejectedValue(new EnsembleCapExceededError(51.2, 45, 50));
    const r = await post();
    expect(r.status).toBe(429);
    expect(r.body.details).toMatchObject({ reason: "ensemble_monthly_cap", monthToDateUsd: 51.2, redThresholdUsd: 45, capUsd: 50 });
    expect(r.body.message).toContain("$51.20");
    expect(r.body.message).toContain("founderOverride");
  });

  it("an unreadable cap is 503 and never carries the read error's text", async () => {
    vi.stubEnv("NODE_ENV", "production");
    H.enqueue.mockRejectedValue(new EnsembleCapReadFailedError('relation "agent_spend_ledger" does not exist'));
    const r = await post();
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toContain("agent_spend_ledger");
  });

  it("any other failure is a 500 fault, never its text", async () => {
    vi.stubEnv("NODE_ENV", "production");
    H.enqueue.mockRejectedValue(new Error("enqueueDispatch: insert returned no id"));
    const r = await post();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("enqueueDispatch");
  });

  it("a plain Error carrying a refusal's wording is a fault, not a refusal (class, not text)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    H.enqueue.mockRejectedValue(new Error("enqueueDispatch: promptText must be non-empty"));
    const r = await post();
    expect(r.status).toBe(500);
  });

  it("a dispatch that enqueues is 201 with its id", async () => {
    H.enqueue.mockResolvedValue(41);
    const r = await post();
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ dispatchId: 41 });
  });
});

describe("the real enqueueDispatch throws the class the route answers", () => {
  const real = async () =>
    (await vi.importActual<typeof import("../../server/services/solene/dispatchQueue")>("../../server/services/solene/dispatchQueue"))
      .enqueueDispatch;
  const base = { sourceType: "founder_manual", sourceId: "s", agentRole: "iris", promptText: "p" } as const;

  it.each([
    ["cost_not_positive", { maxCostUsd: 0 }],
    ["cost_over_ceiling", { maxCostUsd: DISPATCH_MAX_COST_USD + 1 }],
    ["timeout_not_positive", { timeoutMs: -1 }],
    ["prompt_empty", { promptText: "   " }],
  ] as const)("%s", async (rule, over) => {
    const enqueueDispatch = await real();
    // db is {}: a refusal that let the call reach the cap read or the insert would throw a TypeError instead.
    const err = await enqueueDispatch({ ...base, ...over } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DispatchInputRefusal);
    expect((err as DispatchInputRefusal).rule).toBe(rule);
  });
});
