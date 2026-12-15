/**
 * Census slice 14 — the deal-pattern routes answer a fault as a 500, never by
 * its text, and never report a pattern they did not record.
 *
 * Measured on main 9171558d6 before the change:
 *   - POST /api/deal-patterns/extract/:dealId, POST /find-similar and
 *     PATCH /match/:matchId answered EVERY throw as 400 with `err.message`.
 *     The service refuses by returning null, never by throwing, so the only
 *     thing that reached those catches was a fault: a database fault came
 *     back as the caller's 400, in the driver's words.
 *   - /extract answered a null (no closed deal of this org) as
 *     `201 { pattern: null }`, reporting a record that was never written.
 *   - /find-similar passed `propertyId` from the body to the database as-is,
 *     so a malformed id was a database fault, not a refusal.
 *
 * Auth, the org middleware and the service are faked; the router is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-d7a4";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|insert into|\\$\\d`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  pattern: { id: 3 } as unknown,
  findCalls: [] as unknown[][],
  updated: { id: 9 } as unknown,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7 };
    n();
  },
}));
vi.mock("../../server/services/dealPatternCloning", () => {
  const run = async <T>(value: () => T): Promise<T> => {
    if (h.fault) throw h.fault;
    return value();
  };
  return {
    dealPatternCloningService: {
      recordPatternFromClosedDeal: () => run(() => h.pattern),
      findSimilarPatterns: (...args: unknown[]) => {
        h.findCalls.push(args);
        return run(() => []);
      },
      updateMatchOutcome: () => run(() => h.updated),
      getPatternPerformance: () => run(() => ({})),
      deriveInsightsForMatch: () => run(() => null),
    },
  };
});

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: insert into "deal_patterns" values ($1) ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.pattern = { id: 3 };
  h.findCalls = [];
  h.updated = { id: 9 };
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  const { default: router } = await import("../../server/routes-deal-patterns");
  a.use("/api/deal-patterns", router);
  return a;
}

const FAULTED: Array<[string, (a: express.Express) => request.Test]> = [
  ["POST /extract/:dealId", (a) => request(a).post("/api/deal-patterns/extract/12")],
  ["POST /find-similar", (a) => request(a).post("/api/deal-patterns/find-similar").send({ propertyId: 5 })],
  ["PATCH /match/:matchId", (a) => request(a).patch("/api/deal-patterns/match/9").send({ outcome: "won", helpedClose: true })],
];

describe.each(FAULTED)("%s", (_name, call) => {
  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await call(await app());
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("the happy path is unchanged", async () => {
    const res = await call(await app());
    expect([200, 201]).toContain(res.status);
  });
});

describe("POST /api/deal-patterns/extract/:dealId", () => {
  it("no closed deal of this org is a 404, not a 201 carrying a null pattern", async () => {
    h.pattern = null;
    const res = await request(await app()).post("/api/deal-patterns/extract/12");
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ statusCode: 404 });
    expect(res.body).not.toHaveProperty("pattern");
  });

  it("a recorded pattern is a 201 carrying it", async () => {
    const res = await request(await app()).post("/api/deal-patterns/extract/12");
    expect(res.status).toBe(201);
    expect(res.body.pattern).toEqual({ id: 3 });
  });
});

describe("POST /api/deal-patterns/find-similar", () => {
  it.each([["abc"], [-4], [2.5], [0], [""]])(
    "propertyId %j is the caller's 400 and never reaches the service",
    async (propertyId) => {
      const res = await request(await app())
        .post("/api/deal-patterns/find-similar")
        .send({ propertyId });
      expect(res.status).toBe(400);
      expect(h.findCalls).toHaveLength(0);
    },
  );

  it("a numeric-string id reaches the service as a number", async () => {
    const res = await request(await app())
      .post("/api/deal-patterns/find-similar")
      .send({ propertyId: "5", limit: 3 });
    expect(res.status).toBe(200);
    expect(h.findCalls).toEqual([[7, 5, 3]]);
  });
});

describe("PATCH /api/deal-patterns/match/:matchId", () => {
  it("a match outside this org is still a 404", async () => {
    h.updated = null;
    const res = await request(await app()).patch("/api/deal-patterns/match/9").send({ outcome: "won" });
    expect(res.status).toBe(404);
  });
});
