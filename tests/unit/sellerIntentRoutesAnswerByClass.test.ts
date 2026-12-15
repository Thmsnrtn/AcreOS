/**
 * Census slice 18 — the seller-intent routes answer a lead outside the org as
 * a 404, a fault as a 500, and check their inputs before the service runs.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /:leadId/approach, /:leadId/offer-range and /:leadId/outcome
 *     answered every throw as 400 with `err.message`. predictIntent's refusal
 *     ("Lead N not found": not in the caller's org, or not at all) came back as
 *     a 400 carrying its text; a database fault as a 400 in the driver's words.
 *   - GET /:leadId answered the same refusal as a 500.
 *   - /outcome accepted any truthy `outcome`, though the service types it as
 *     one of five values. /offer-range turned `propertyId: "abc"` into NaN.
 *
 * The router and the REAL SellerIntentPredictorService run for the refusal: it
 * is raised by the service's own org-scoped lead read finding no row. Happy
 * paths spy on the service.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-8e17";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|\\$\\d|Lead \\d+ not found`, "i");

const h = vi.hoisted(() => ({ fault: null as unknown, rows: [] as unknown[] }));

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
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7 };
    req.organizationId = 7;
    n();
  },
}));
vi.mock("../../server/db", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "orderBy", "limit", "update", "set", "insert", "values", "returning"]) {
    chain[m] = () => chain;
  }
  chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
    (h.fault ? Promise.reject(h.fault) : Promise.resolve(h.rows)).then(ok, bad);
  return { db: chain };
});
vi.mock("../../server/utils/openaiClient", () => ({ requireOpenAIClient: vi.fn(), getOpenAIClient: vi.fn() }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: vi.fn() }));

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.rows = [];
  vi.restoreAllMocks();
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  const { default: router } = await import("../../server/routes-seller-intent");
  a.use("/api/seller-intent", router);
  return a;
}

async function service() {
  return (await import("../../server/services/sellerIntentPredictor")).sellerIntentPredictorService;
}

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: select "id" from "leads" where "id" = $1 ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}

const PREDICTING: Array<[string, "get" | "post", Record<string, unknown>]> = [
  ["", "get", {}],
  ["/approach", "post", {}],
  ["/offer-range", "post", { propertyId: 3 }],
];

describe.each(PREDICTING)("%s on /api/seller-intent/:leadId", (suffix, method, body) => {
  const call = async () => request(await app())[method](`/api/seller-intent/42${suffix}`).send(body);

  it("a lead not in the caller's org is a 404, raised by the real service", async () => {
    h.rows = [];
    const res = await call();
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await call();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/seller-intent/:leadId/offer-range", () => {
  it.each([["abc"], [-1], [2.5]])("propertyId %j is a 400 and the service never runs", async (propertyId) => {
    const spy = vi.spyOn(await service(), "predictIntent");
    const res = await request(await app()).post("/api/seller-intent/42/offer-range").send({ propertyId });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a numeric-string propertyId reaches the service as a number; absent stays absent", async () => {
    const spy = vi
      .spyOn(await service(), "predictIntent")
      .mockResolvedValue({ suggestedOfferRange: { low: 1, high: 2 } } as never);
    await request(await app()).post("/api/seller-intent/42/offer-range").send({ propertyId: "3" });
    await request(await app()).post("/api/seller-intent/42/offer-range").send({});
    expect(spy.mock.calls).toEqual([[7, 42, 3], [7, 42, undefined]]);
  });
});

describe("POST /api/seller-intent/:leadId/outcome", () => {
  it.each([["won"], [""], [7], [undefined]])("outcome %j is a 400 and nothing is recorded", async (outcome) => {
    const spy = vi.spyOn(await service(), "recordOutcome");
    const res = await request(await app()).post("/api/seller-intent/42/outcome").send({ outcome });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it("a known outcome is recorded", async () => {
    const spy = vi.spyOn(await service(), "recordOutcome").mockResolvedValue(undefined);
    const res = await request(await app()).post("/api/seller-intent/42/outcome").send({ outcome: "countered" });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledWith(7, 42, "countered");
  });

  it("no prediction of this org is still a 404 (the real service)", async () => {
    h.rows = [];
    const res = await request(await app()).post("/api/seller-intent/42/outcome").send({ outcome: "accepted" });
    expect(res.status).toBe(404);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).post("/api/seller-intent/42/outcome").send({ outcome: "accepted" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("the refusal class", () => {
  it("predictIntent throws it, with the id and the log message unchanged", async () => {
    const { SellerIntentLeadNotFoundError } = await import("../../server/services/sellerIntentPredictor");
    h.rows = [];
    const err = await (await service()).predictIntent(7, 42).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SellerIntentLeadNotFoundError);
    expect((err as InstanceType<typeof SellerIntentLeadNotFoundError>).leadId).toBe(42);
    expect((err as Error).message).toBe("Lead 42 not found");
  });
});
