/**
 * Census slice 19 — the founder plan-proposal routes answer a decision refusal
 * by its class, never by its text, and never echo a thrown message.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /:id/approve and /:id/reject classified a throw by searching its
 *     text: `msg.includes("not found")` → 404, `msg.includes("only
 *     'proposed'")` → 400 carrying the message. ANY error whose text held
 *     "not found" — a driver fault included — was reported as a missing
 *     proposal, and the 400 returned the service's own sentence.
 *   - parseEnqueueOptions threw, and the approve route returned that thrown
 *     message as the 400, so the caller's own sourceType value came back in
 *     the response text.
 *
 * Auth, the database and the service are faked; the router and the refusal
 * class are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { PlanProposalRefusal } from "../../server/services/solene/planProposalRefusal";

const SENTINEL = "SENTINEL-p19c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|only 'proposed'|status=|proposal id=`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  approveCalls: [] as unknown[][],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
  requireFounder: (_r: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("@acreos/solene", async () => {
  const refusal = await import("../../server/services/solene/planProposalRefusal");
  return {
    PlanProposalRefusal: refusal.PlanProposalRefusal,
    approvePlan: async (...args: unknown[]) => {
      h.approveCalls.push(args);
      if (h.fault) throw h.fault;
      return { executedDispatchId: 5 };
    },
    rejectPlan: async () => {
      if (h.fault) throw h.fault;
    },
    getProposal: async () => null,
    listPendingPlans: async () => [],
  };
});

function app() {
  return import("../../server/routes-plan-proposals").then(({ registerPlanProposalRoutes }) => {
    const a = express();
    a.use(express.json());
    registerPlanProposalRoutes(a);
    return a;
  });
}

const notFound = () =>
  new PlanProposalRefusal("not_found", `approvePlan: proposal id=4 not found ${SENTINEL}`);
const notProposed = () =>
  new PlanProposalRefusal(
    "not_proposed",
    `approvePlan: proposal id=4 is status=rejected; only 'proposed' can be approved ${SENTINEL}`,
  );
// A fault whose words happen to contain both phrases the old routes searched for.
const textFault = () =>
  new Error(`Failed query: relation "plan_proposals" not found; only 'proposed' ${SENTINEL}`);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.approveCalls = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const ROUTES = [
  { name: "approve", path: "/api/founder/plan-proposals/4/approve", body: {}, verb: "approved" },
  {
    name: "reject",
    path: "/api/founder/plan-proposals/4/reject",
    body: { decisionRationale: "scope" },
    verb: "rejected",
  },
] as const;

describe("decision refusals are answered by class", () => {
  for (const r of ROUTES) {
    it(`${r.name}: not_found → 404 Plan proposal, no service text`, async () => {
      h.fault = notFound();
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: not_proposed → 409 with fixed copy, no service text`, async () => {
      h.fault = notProposed();
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`Only a proposal in status 'proposed' can be ${r.verb}.`);
      expect(res.body.details).toEqual({ code: "not_proposed" });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: a fault whose text says "not found" is a 500, not a 404`, async () => {
      h.fault = textFault();
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: success is unchanged`, async () => {
      const res = await request(await app()).post(r.path).send(r.body);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.proposalId).toBe(4);
    });
  }
});

describe("enqueueOptions refusals carry fixed copy", () => {
  const cases = [
    {
      field: "sourceType",
      opts: { sourceType: `bogus-${SENTINEL}`, sourceId: "s", promptText: "p" },
    },
    { field: "sourceId", opts: { sourceType: "__VALID__", sourceId: "  ", promptText: "p" } },
    { field: "promptText", opts: { sourceType: "__VALID__", sourceId: "s", promptText: "" } },
  ] as const;

  for (const c of cases) {
    it(`a bad ${c.field} is a 400 naming the field, never echoing the value`, async () => {
      const { DISPATCH_SOURCE_TYPES } = await import("@shared/schema/solene-dispatch");
      const opts = {
        ...c.opts,
        sourceType: c.opts.sourceType === "__VALID__" ? DISPATCH_SOURCE_TYPES[0] : c.opts.sourceType,
      };
      const res = await request(await app())
        .post("/api/founder/plan-proposals/4/approve")
        .send({ enqueueOptions: opts });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(`invalid enqueueOptions.${c.field}`);
      expect(res.body.details).toEqual({ field: c.field });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
      expect(h.approveCalls).toHaveLength(0);
    });
  }

  it("valid enqueueOptions reach approvePlan as parsed", async () => {
    const { DISPATCH_SOURCE_TYPES } = await import("@shared/schema/solene-dispatch");
    const res = await request(await app())
      .post("/api/founder/plan-proposals/4/approve")
      .send({
        enqueueOptions: {
          sourceType: DISPATCH_SOURCE_TYPES[0],
          sourceId: "s1",
          promptText: "go",
          priority: 2,
        },
      });
    expect(res.status).toBe(200);
    expect(res.body.executedDispatchId).toBe(5);
    expect(h.approveCalls[0][1]).toMatchObject({
      enqueueOptions: { sourceType: DISPATCH_SOURCE_TYPES[0], sourceId: "s1", promptText: "go", priority: 2 },
    });
  });
});

describe("the route file classifies by class, not by text", () => {
  it("has no msg.includes classification and no thrown-message echo", async () => {
    const { readFileSync } = await import("node:fs");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync("server/routes-plan-proposals.ts", "utf8"));
    expect(src).toMatch(/instanceof PlanProposalRefusal/);
    expect(src).not.toMatch(/\.includes\(\s*["'`](not found|only 'proposed')/);
    expect(src).not.toMatch(/err(or)?\.message|String\(err\)\s*\)/);
  });
});
