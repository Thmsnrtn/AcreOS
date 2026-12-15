/**
 * Census slice 13 — the price-optimizer recommendation routes answer a missing
 * property as a 404 and a fault as a 500, never by the thrown text.
 *
 * Measured on main 9171558d6 before the change: POST
 * /api/price-optimizer/:propertyId/acquisition, /disposition and /counter
 * answered EVERY throw as 400 with `err.message`. The service's one refusal
 * ("Property N not found": not in the caller's org, or not at all) came back
 * as a 400 rather than a 404. A database fault came back as a 400 carrying
 * the driver's text.
 *
 * The router and the REAL PriceOptimizerService run; only the database chain,
 * comps and the AI client are faked. The not-found refusal is raised by the
 * service's own org-scoped property read finding no row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-6c01";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|\\$\\d|Property \\d+ not found`, "i");

const h = vi.hoisted(() => ({ fault: null as unknown, rows: [] as unknown[] }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  // db.select().from().where() resolves to the configured rows, or rejects.
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "orderBy", "limit"]) chain[m] = () => chain;
  chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
    (h.fault ? Promise.reject(h.fault) : Promise.resolve(h.rows)).then(ok, bad);
  return { db: chain };
});
vi.mock("../../server/services/comps", () => ({
  getComparableProperties: vi.fn().mockResolvedValue({ success: false, comps: [] }),
  calculateMarketValue: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: vi.fn().mockReturnValue(null) }));

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.rows = [];
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: 7 };
    next();
  });
  const { default: router } = await import("../../server/routes-price-optimizer");
  a.use("/api/price-optimizer", router);
  return a;
}

const ROUTES: Array<[string, Record<string, unknown>]> = [
  ["acquisition", { targetMargin: 0.3 }],
  ["disposition", { quickSale: false }],
  ["counter", { currentOffer: 10000, sellerAsk: 15000 }],
];

describe.each(ROUTES)("POST /api/price-optimizer/:propertyId/%s", (action, body) => {
  it("a property not in the caller's org is a 404, not a 400 carrying the service's text", async () => {
    h.rows = []; // the org-scoped property read finds nothing
    const res = await request(await app()).post(`/api/price-optimizer/55/${action}`).send(body);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ statusCode: 404 });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = Object.assign(
      new Error(`Failed query: select "id" from "properties" where "id" = $1 ${SENTINEL}`),
      { cause: { code: "57P01" } },
    );
    const res = await request(await app()).post(`/api/price-optimizer/55/${action}`).send(body);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a non-numeric property id is still the caller's 400", async () => {
    const res = await request(await app()).post(`/api/price-optimizer/abc/${action}`).send(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Invalid propertyId");
  });
});

describe("the refusal class", () => {
  it("the service throws the typed class, with the id and the log message unchanged", async () => {
    const { PriceOptimizerService } = await import("../../server/services/priceOptimizer");
    const { PriceOptimizerPropertyNotFoundError } = await import("../../server/services/priceOptimizerErrors");
    h.rows = [];
    const svc = new PriceOptimizerService();
    for (const call of [
      () => svc.recommendAcquisitionPrice(7, 55),
      () => svc.recommendDispositionPrice(7, 55),
      () => svc.recommendCounterOffer(7, 55, 1, 2),
      () => svc.findComparables(55),
    ]) {
      const err = await call().then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(PriceOptimizerPropertyNotFoundError);
      expect((err as InstanceType<typeof PriceOptimizerPropertyNotFoundError>).propertyId).toBe(55);
      expect((err as Error).message).toBe("Property 55 not found");
    }
  });
});
