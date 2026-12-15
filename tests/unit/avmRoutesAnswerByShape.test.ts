/**
 * Census slice 8 (tests/unit/caughtErrorText.baseline.json): four catches in
 * server/routes-avm.ts answered every throw as
 * `Errors.badRequest(res, error.message)`. A database driver's text, a
 * provider fault and a runtime TypeError all became a 400 whose body was the
 * thrown message — a server fault reported as the caller's mistake, in the
 * fault's own words.
 *
 * And two of those routes never read their body. `POST /generate` and
 * `POST /record-transaction` handed `req.body` to the valuation service whole,
 * so a malformed body failed deep inside it: no `location` threw a TypeError
 * reading `.state` (after a credit had been debited), and `saleDate` — a
 * string, because that is all JSON can carry — threw on `.toISOString()` on
 * EVERY record-transaction call, whatever the body said.
 *
 * Now:
 * - both bodies are parsed by a route schema before anything else runs (and,
 *   for /generate, before the pool is debited); a schema failure is a 400 with
 *   field-level issues;
 * - a land-status hold still answers 422 through handleLandStatusError;
 * - every other fault goes through answerWriteFailure (malformed value → 400
 *   fixed copy, else a logged 500); the bulk run's outer fault is a 500.
 *
 * 500 assertions run under NODE_ENV=production, where Errors.internal
 * deliberately stops echoing the message.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express, { type RequestHandler } from "express";
import request from "supertest";

const SENTINEL = 'SENTINEL-thrown-text relation "transaction_training" at db.internal:5432';
const LEAK = /SENTINEL|transaction_training|db\.internal|Cannot read propert|toISOString|is not a function/;

const ORG_ID = 42;

const DB = vi.hoisted(() => {
  const state: { selects: unknown[] } = { selects: [] };
  const chain = (result: () => Promise<unknown>): any =>
    new Proxy(function () {} as unknown as object, {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result().then(res, rej);
        return () => chain(result);
      },
    });
  const next = () => {
    const v = state.selects.shift() ?? [];
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };
  return { state, db: { select: () => chain(next) } };
});

const SVC = vi.hoisted(() => ({
  generateValuation: vi.fn(),
  recordTransactionForTraining: vi.fn(),
  generateBulkValuations: vi.fn(),
  getValuationHistory: vi.fn(async () => []),
  getTrainingDataStats: vi.fn(async () => ({})),
}));

const POOL = vi.hoisted(() => ({
  poolDebit: vi.fn(),
  refundPoolDebit: vi.fn(async () => undefined),
  poolRefusalDetails: vi.fn(() => ({})),
}));

const pass: RequestHandler = (_req, _res, next) => next();

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: DB.db }));
vi.mock("../../server/services/acreOSValuation", () => ({ acreOSValuation: SVC }));
vi.mock("../../server/services/creditPool", () => POOL);
vi.mock("../../server/middleware/responseCache", () => ({ cacheResponse: () => pass }));

const { default: router } = await import("../../server/routes-avm");
const { LandStatusBlockError } = await import("../../server/utils/landStatus");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: ORG_ID };
    next();
  });
  a.use("/api/avm", router);
  return a;
}

const validValuation = {
  propertyId: "7",
  acres: 10,
  location: { state: "TX", county: "Travis", zipCode: "78701", latitude: 30.2, longitude: -97.7 },
  characteristics: { zoning: "AG" },
};

const validTransaction = {
  propertyId: "7",
  salePrice: 50000,
  saleDate: "2026-03-01",
  acres: 10,
  pricePerAcre: 5000,
  location: { state: "TX", county: "Travis", zipCode: "78701", latitude: 30.2, longitude: -97.7 },
  characteristics: {},
};

const okValuation = { status: "ok", estimatedValue: 50000 };

function pgError(code: string): Error {
  // Drizzle wraps the driver error; answerWriteFailure reads `cause.code`.
  return Object.assign(new Error(`Failed query: ${SENTINEL}`), { cause: { code, message: SENTINEL } });
}

beforeEach(() => {
  DB.state.selects = [];
  for (const f of Object.values(SVC)) f.mockReset();
  POOL.poolDebit.mockReset();
  POOL.refundPoolDebit.mockClear();
  POOL.poolDebit.mockResolvedValue({ allowed: true, debitedCents: 12, remaining: 100, poolMonthly: 1000 });
  vi.stubEnv("NODE_ENV", "production");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNoLeak(body: unknown) {
  expect(JSON.stringify(body)).not.toMatch(LEAK);
}

describe("POST /generate", () => {
  it.each([
    ["no location", { propertyId: "7", acres: 10 }],
    ["zero acres", { ...validValuation, acres: 0 }],
    ["acres as text", { ...validValuation, acres: "10" }],
    ["blank county", { ...validValuation, location: { ...validValuation.location, county: " " } }],
    ["no propertyId", { acres: 10, location: validValuation.location }],
    ["empty body", {}],
  ])("refuses a body with %s: 400 field issues, nothing debited, the service never called", async (_label, body) => {
    const res = await request(app()).post("/api/avm/generate").send(body);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_fields");
    expect(Array.isArray(res.body.details?.issues)).toBe(true);
    expect(POOL.poolDebit).not.toHaveBeenCalled();
    expect(SVC.generateValuation).not.toHaveBeenCalled();
    expectNoLeak(res.body);
  });

  it("values a well-formed body and hands the service the parsed request (server fields dropped)", async () => {
    SVC.generateValuation.mockResolvedValue(okValuation);
    const res = await request(app())
      .post("/api/avm/generate")
      .send({ ...validValuation, propertyId: 7, organizationId: 999, id: 5 });
    expect(res.status).toBe(200);
    expect(SVC.generateValuation).toHaveBeenCalledTimes(1);
    const [orgArg, sent] = SVC.generateValuation.mock.calls[0];
    expect(orgArg).toBe(String(ORG_ID));
    expect(sent.propertyId).toBe("7");
    expect(sent).not.toHaveProperty("organizationId");
    expect(sent).not.toHaveProperty("id");
  });

  it("answers a service fault 500 without its text, and refunds the debit", async () => {
    SVC.generateValuation.mockRejectedValue(new Error(SENTINEL));
    const res = await request(app()).post("/api/avm/generate").send(validValuation);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
    expect(POOL.refundPoolDebit).toHaveBeenCalledTimes(1);
  });

  it("answers a malformed-value database fault 400 with fixed copy", async () => {
    SVC.generateValuation.mockRejectedValue(pgError("22P02"));
    const res = await request(app()).post("/api/avm/generate").send(validValuation);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_value");
    expectNoLeak(res.body);
  });

  it("still answers a land-status hold 422", async () => {
    SVC.generateValuation.mockRejectedValue(new LandStatusBlockError("valuation", "unknown"));
    const res = await request(app()).post("/api/avm/generate").send(validValuation);
    expect(res.status).toBe(422);
  });
});

describe("POST /property/:propertyId", () => {
  const property = { id: 7, organizationId: ORG_ID, sizeAcres: "10", state: "TX", county: "Travis" };

  it("answers a service fault 500 without its text, and refunds the debit", async () => {
    DB.state.selects = [[property]];
    SVC.generateValuation.mockRejectedValue(new TypeError(`Cannot read properties of undefined (reading 'state') ${SENTINEL}`));
    const res = await request(app()).post("/api/avm/property/7").send({});
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
    expect(POOL.refundPoolDebit).toHaveBeenCalledTimes(1);
  });

  it("answers a failed property read 500 without its text", async () => {
    DB.state.selects = [new Error(SENTINEL)];
    const res = await request(app()).post("/api/avm/property/7").send({});
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
    expect(POOL.poolDebit).not.toHaveBeenCalled();
  });

  it("still answers a land-status hold 422", async () => {
    DB.state.selects = [[property]];
    SVC.generateValuation.mockRejectedValue(new LandStatusBlockError("valuation", "tribal_trust"));
    const res = await request(app()).post("/api/avm/property/7").send({});
    expect(res.status).toBe(422);
  });
});

describe("POST /record-transaction", () => {
  it("accepts a JSON date string and hands the service a real Date (it used to throw on every call)", async () => {
    SVC.recordTransactionForTraining.mockResolvedValue("1");
    const res = await request(app())
      .post("/api/avm/record-transaction")
      .send({ ...validTransaction, organizationId: 999, contributorOrgId: 999 });
    expect(res.status).toBe(200);
    const [orgArg, sent] = SVC.recordTransactionForTraining.mock.calls[0];
    expect(orgArg).toBe(String(ORG_ID));
    expect(sent.saleDate).toBeInstanceOf(Date);
    expect(sent.saleDate.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(sent).not.toHaveProperty("organizationId");
    expect(sent).not.toHaveProperty("contributorOrgId");
  });

  it.each([
    ["a null saleDate (would coerce to 1970)", { ...validTransaction, saleDate: null }],
    ["an unparseable saleDate", { ...validTransaction, saleDate: "not-a-date" }],
    ["a numeric saleDate", { ...validTransaction, saleDate: 0 }],
    ["a zero salePrice", { ...validTransaction, salePrice: 0 }],
    ["no location", { ...validTransaction, location: undefined }],
    ["no pricePerAcre", { ...validTransaction, pricePerAcre: undefined }],
  ])("refuses %s: 400 field issues, nothing recorded", async (_label, body) => {
    const res = await request(app()).post("/api/avm/record-transaction").send(body);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("invalid_fields");
    expect(SVC.recordTransactionForTraining).not.toHaveBeenCalled();
    expectNoLeak(res.body);
  });

  it("answers a service fault 500 without its text", async () => {
    SVC.recordTransactionForTraining.mockRejectedValue(new Error(SENTINEL));
    const res = await request(app()).post("/api/avm/record-transaction").send(validTransaction);
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("answers an integrity violation 400 with fixed copy", async () => {
    SVC.recordTransactionForTraining.mockRejectedValue(pgError("23502"));
    const res = await request(app()).post("/api/avm/record-transaction").send(validTransaction);
    expect(res.status).toBe(400);
    expect(res.body.details?.reason).toBe("constraint_violation");
    expectNoLeak(res.body);
  });
});

describe("POST /bulk", () => {
  it("answers an outer fault 500 without its text (not the caller's 400)", async () => {
    SVC.generateBulkValuations.mockRejectedValue(new Error(SENTINEL));
    const res = await request(app()).post("/api/avm/bulk").send({});
    expect(res.status).toBe(500);
    expectNoLeak(res.body);
  });

  it("reports the counts on success", async () => {
    SVC.generateBulkValuations.mockResolvedValue({ total: 3, valuated: 1, refused: 1, skipped: 1, failed: 0 });
    const res = await request(app()).post("/api/avm/bulk").send({});
    expect(res.status).toBe(200);
    expect(res.body.valuated).toBe(1);
  });
});
