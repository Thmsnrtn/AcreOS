/**
 * Census slice 6 (tests/unit/caughtErrorText.baseline.json): six catches in
 * server/routes-buyer-qualification.ts answered every throw as
 * `Errors.badRequest(res, err.message ?? "Bad request")`. A missing buyer
 * profile, a database driver's text and an AI-router fault all became a 400
 * whose body was the thrown message — a server fault reported as the caller's
 * mistake, in the fault's own words.
 *
 * Now:
 * - the service names a missing qualification / buyer profile / property with
 *   a typed BuyerQualificationNotFoundError, which the routes answer 404 BY
 *   CLASS. A plain `Error("Qualification 41 not found")` is NOT matched by its
 *   text — it is a logged 500 like any other fault;
 * - every other write fault goes through answerWriteFailure (malformed value →
 *   400 fixed copy, else 500); the two reads (report, probability) answer 500;
 * - D-6a: `PATCH /:id/status` accepts only the four service-named statuses. The
 *   column is free text, so `{"status":"bogus"}` used to be stored and answered
 *   200 — and the buyer then dropped out of every listing that filters on the
 *   real values;
 * - `POST /start` refuses a non-integer or non-positive buyerProfileId before
 *   any query (Number.isFinite admitted 1.5 into an integer column).
 *
 * Driven through the real router and the REAL service with only the database
 * and the AI router faked, so each 404 is the service's own thrown class.
 * 500 assertions run under NODE_ENV=production, where Errors.internal
 * deliberately stops echoing the message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type RequestHandler } from "express";
import request from "supertest";

const SENTINEL = 'SENTINEL-thrown-text relation "buyer_qualifications" at db.internal:5432';
const LEAK = /SENTINEL|buyer_qualifications|db\.internal|Failed query|invalid input syntax/;

const ORG_ID = 42;
const QUAL_ID = 41;
const PROFILE_ID = 77;

const DB = vi.hoisted(() => {
  // Each db.select() takes the next entry: an array resolves, an Error rejects.
  const state: { selects: unknown[]; selectCalls: number; writeFault: unknown; updates: unknown[] } = {
    selects: [],
    selectCalls: 0,
    writeFault: null,
    updates: [],
  };
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return (...args: unknown[]) => {
          if (prop === "set") state.updates.push(args[0]);
          return chain(result);
        };
      },
    });
  const next = () => {
    state.selectCalls += 1;
    const v = state.selects.shift() ?? [];
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };
  const write = (rows: () => unknown) => () => (state.writeFault ? Promise.reject(state.writeFault) : Promise.resolve(rows()));
  const db = {
    select: () => chain(next),
    insert: () => chain(write(() => [{ id: 1 }])),
    update: () => chain(write(() => [{ id: 41, organizationId: 42, buyerProfileId: 77, status: "qualified" }])),
  };
  return { state, db };
});

const AI = vi.hoisted(() => ({ generateWithAutoRouting: vi.fn(async () => ({ content: "{}" })) }));

const pass: RequestHandler = (_req, _res, next) => next();

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: DB.db }));
vi.mock("../../server/services/aiRouter", () => AI);
vi.mock("../../server/auth", () => ({ isAuthenticated: pass }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: ((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: ORG_ID };
    next();
  }) as RequestHandler,
}));

const { default: router } = await import("../../server/routes-buyer-qualification");
const { BuyerQualificationNotFoundError } = await import("../../server/services/buyerQualificationTypes");

function app() {
  const a = express();
  a.use(express.json());
  a.use("/api/buyer-qualification", router);
  return a;
}

const ownedRow = { id: QUAL_ID, organizationId: ORG_ID, buyerProfileId: PROFILE_ID, status: "pending" };

beforeEach(() => {
  DB.state.selects = [];
  DB.state.selectCalls = 0;
  DB.state.writeFault = null;
  DB.state.updates = [];
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNoLeak(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(LEAK);
}

describe("POST /start", () => {
  it.each([["1.5"], [1.5], ["abc"], [0], [-3], [null]])(
    "refuses buyerProfileId %j with 400 before any query",
    async (buyerProfileId) => {
      const res = await request(app()).post("/api/buyer-qualification/start").send({ buyerProfileId });
      expect(res.status).toBe(400);
      expect(DB.state.selectCalls).toBe(0);
    },
  );

  it("answers a buyer profile missing from the org 404 by the service's class", async () => {
    DB.state.selects = [[]];
    const res = await request(app()).post("/api/buyer-qualification/start").send({ buyerProfileId: PROFILE_ID });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Buyer profile/);
    expectNoLeak(res.body);
  });

  it("answers a database fault 500 without its text (was a 400 carrying it)", async () => {
    DB.state.selects = [new Error(SENTINEL)];
    const res = await request(app()).post("/api/buyer-qualification/start").send({ buyerProfileId: PROFILE_ID });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("answers a request-shaped database fault (22P02) 400 with fixed copy", async () => {
    DB.state.selects = [[{ id: PROFILE_ID, organizationId: ORG_ID }], []];
    DB.state.writeFault = Object.assign(new Error(SENTINEL), { code: "22P02" });
    const res = await request(app()).post("/api/buyer-qualification/start").send({ buyerProfileId: PROFILE_ID });
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_value");
    expectNoLeak(res.body);
  });
});

const CHECKS = [
  ["financial", "post"],
  ["background", "post"],
  ["financing", "post"],
  ["assess", "post"],
] as const;

describe.each(CHECKS)("POST /:id/%s", (segment) => {
  const url = `/api/buyer-qualification/${QUAL_ID}/${segment}`;

  it("answers a qualification that vanished after the ownership check 404 (service's class)", async () => {
    DB.state.selects = [[ownedRow], []];
    const res = await request(app()).post(url).send({});
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Qualification/);
  });

  it("answers a missing buyer profile 404 (service's class)", async () => {
    DB.state.selects = [[ownedRow], [ownedRow], []];
    const res = await request(app()).post(url).send({});
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Buyer profile/);
  });

  it("answers a database fault 500 without its text (was a 400 carrying it)", async () => {
    DB.state.selects = [[ownedRow], new Error(SENTINEL)];
    const res = await request(app()).post(url).send({});
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("does NOT match a plain Error by its message: 'Qualification 41 not found' as text is a 500", async () => {
    DB.state.selects = [[ownedRow], new Error(`Qualification ${QUAL_ID} not found`)];
    const res = await request(app()).post(url).send({});
    expect(res.status).toBe(500);
  });
});

describe("PATCH /:id/status (D-6a)", () => {
  const url = `/api/buyer-qualification/${QUAL_ID}/status`;

  it.each([["bogus"], ["QUALIFIED"], [""], [5]])("refuses status %j with 400 invalid_fields and writes nothing", async (status) => {
    DB.state.selects = [[ownedRow]];
    const res = await request(app()).patch(url).send({ status });
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_fields");
    expect(res.body.details?.issues?.[0]?.path).toBe("status");
    expect(DB.state.updates).toHaveLength(0);
  });

  it("refuses a missing status with 400 invalid_fields", async () => {
    DB.state.selects = [[ownedRow]];
    const res = await request(app()).patch(url).send({});
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_fields");
    expect(DB.state.updates).toHaveLength(0);
  });

  it.each([["pending"], ["qualified"], ["conditionally_qualified"], ["not_qualified"]])(
    "writes the service-named status %j",
    async (status) => {
      DB.state.selects = [[ownedRow], [ownedRow]];
      const res = await request(app()).patch(url).send({ status });
      expect(res.status).toBe(200);
      expect(DB.state.updates[0]).toMatchObject({ status });
    },
  );

  it("answers an update fault 500 without its text", async () => {
    DB.state.selects = [[ownedRow], [ownedRow]];
    DB.state.writeFault = new Error(SENTINEL);
    const res = await request(app()).patch(url).send({ status: "qualified" });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("the reads", () => {
  it("probability: an unknown ?propertyId= is a 404 Property, not a 500", async () => {
    DB.state.selects = [[ownedRow], [{ id: PROFILE_ID, organizationId: ORG_ID }], []];
    const res = await request(app()).get(`/api/buyer-qualification/${QUAL_ID}/probability`).query({ propertyId: "900" });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/Property/);
  });

  it("probability: a database fault is a 500 without its text", async () => {
    DB.state.selects = [[ownedRow], new Error(SENTINEL)];
    const res = await request(app()).get(`/api/buyer-qualification/${QUAL_ID}/probability`).query({ propertyId: "900" });
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("report: a qualification that vanished after the ownership check is a 404", async () => {
    DB.state.selects = [[ownedRow], []];
    const res = await request(app()).get(`/api/buyer-qualification/${QUAL_ID}/report`);
    expect(res.status).toBe(404);
  });

  it("report: a database fault is a 500 without its text", async () => {
    DB.state.selects = [[ownedRow], new Error(SENTINEL)];
    const res = await request(app()).get(`/api/buyer-qualification/${QUAL_ID}/report`);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });
});

describe("vacuity", () => {
  it("the typed class carries the entity the 404 names", () => {
    expect(new BuyerQualificationNotFoundError("Property", 9).entity).toBe("Property");
    expect(new BuyerQualificationNotFoundError("Property", 9)).toBeInstanceOf(Error);
  });

  it("the sentinel would be caught by the leak pattern", () => {
    expect(SENTINEL).toMatch(LEAK);
  });
});
