/**
 * Census slice 15 — the portfolio-optimizer routes bound their inputs, answer
 * the empty-portfolio refusal by class, answer a fault as a 500, and never
 * report a recommendation update that did not happen.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /analyze, POST /simulate and PATCH /recommendations/:id answered
 *     EVERY throw as 400 with `error.message`: a database fault came back as
 *     the caller's 400 in the driver's words.
 *   - /simulate passed `numSimulations` and `yearsForward` from the body
 *     straight into a simulation that allocates numSimulations x yearsForward
 *     values. Nothing bounded either.
 *   - PATCH stored any `status` string (the column is free text), parsed the
 *     id with parseInt and no NaN check, and answered `{ success: true }` even
 *     when no row of the caller's org matched.
 *
 * The router, the REAL PortfolioOptimizer class and its refusal class run.
 * Only the database chain, the AI client and the spend guard are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-41fe";
const LEAK = new RegExp(`${SENTINEL}|Failed query|select .* from|update\\s+"|\\$\\d`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  rows: [] as unknown[],
  updated: [{ id: 4 }] as unknown[],
  updateCalls: 0,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  // Every chain resolves to h.rows (a read) or h.updated (an update), or
  // rejects with h.fault.
  const make = (result: () => unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "from", "where", "orderBy", "limit", "innerJoin", "leftJoin", "set", "values", "returning", "groupBy"]) {
      chain[m] = () => chain;
    }
    chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
      (h.fault ? Promise.reject(h.fault) : Promise.resolve(result())).then(ok, bad);
    return chain;
  };
  return {
    db: {
      select: () => make(() => h.rows),
      update: () => {
        h.updateCalls++;
        return make(() => h.updated);
      },
      insert: () => make(() => []),
      // getPortfolioHoldings reads through the relational API.
      query: {
        properties: {
          findMany: () => (h.fault ? Promise.reject(h.fault) : Promise.resolve(h.rows)),
        },
      },
    },
  };
});
vi.mock("../../server/utils/openaiClient", () => ({ requireOpenAIClient: vi.fn() }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: vi.fn() }));

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.rows = [];
  h.updated = [{ id: 4 }];
  h.updateCalls = 0;
  vi.restoreAllMocks();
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
  const { default: router } = await import("../../server/routes-portfolio-optimizer");
  a.use("/api/portfolio-optimizer", router);
  return a;
}

async function optimizer() {
  return (await import("../../server/services/portfolioOptimizer")).portfolioOptimizer;
}

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: select "id" from "properties" where "organization_id" = $1 ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}

const HOLDING = {
  propertyId: 1,
  currentValue: 100_000,
  annualAppreciation: 0.04,
  marketRisk: 30,
};

describe("POST /api/portfolio-optimizer/analyze", () => {
  it("an empty portfolio is the fixed-copy 400, raised by the real service", async () => {
    const res = await request(await app()).post("/api/portfolio-optimizer/analyze").send({ yearsForward: 5 });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("No owned properties found in portfolio");
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).post("/api/portfolio-optimizer/analyze").send({});
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each([[0], [31], [2.5], ["ten"]])("yearsForward %j is a 400 before the service runs", async (yearsForward) => {
    const svc = await optimizer();
    const spy = vi.spyOn(svc, "runCompleteAnalysis");
    const res = await request(await app()).post("/api/portfolio-optimizer/analyze").send({ yearsForward });
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("POST /api/portfolio-optimizer/simulate", () => {
  it.each([
    [{ numSimulations: 1e9 }],
    [{ numSimulations: 99 }],
    [{ numSimulations: "lots" }],
    [{ yearsForward: 1000 }],
    [{ yearsForward: -1 }],
  ])("%j is a 400 and never reads the portfolio", async (body) => {
    const svc = await optimizer();
    const holdings = vi.spyOn(svc, "getPortfolioHoldings");
    const sim = vi.spyOn(svc, "runMonteCarloSimulation");
    const res = await request(await app()).post("/api/portfolio-optimizer/simulate").send(body);
    expect(res.status).toBe(400);
    expect(holdings).not.toHaveBeenCalled();
    expect(sim).not.toHaveBeenCalled();
  });

  it("what the page sends runs: 10,000 simulations over the chosen years", async () => {
    const svc = await optimizer();
    vi.spyOn(svc, "getPortfolioHoldings").mockResolvedValue([HOLDING] as never);
    const sim = vi.spyOn(svc, "runMonteCarloSimulation").mockResolvedValue({ ok: true } as never);
    const res = await request(await app())
      .post("/api/portfolio-optimizer/simulate")
      .send({ yearsForward: 20, numSimulations: 10000 });
    expect(res.status).toBe(200);
    expect(sim).toHaveBeenCalledWith(7, [HOLDING], 20, 10000);
  });

  it("absent inputs take the defaults (5 years, 10,000 runs)", async () => {
    const svc = await optimizer();
    vi.spyOn(svc, "getPortfolioHoldings").mockResolvedValue([HOLDING] as never);
    const sim = vi.spyOn(svc, "runMonteCarloSimulation").mockResolvedValue({ ok: true } as never);
    const res = await request(await app()).post("/api/portfolio-optimizer/simulate").send({});
    expect(res.status).toBe(200);
    expect(sim).toHaveBeenCalledWith(7, [HOLDING], 5, 10000);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app()).post("/api/portfolio-optimizer/simulate").send({});
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("PATCH /api/portfolio-optimizer/recommendations/:id", () => {
  it("a matched row of this org is a success", async () => {
    const res = await request(await app())
      .patch("/api/portfolio-optimizer/recommendations/4")
      .send({ status: "implemented" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(h.updateCalls).toBe(1);
  });

  it("no row of this org matched is a 404, not a reported success", async () => {
    h.updated = [];
    const res = await request(await app())
      .patch("/api/portfolio-optimizer/recommendations/4")
      .send({ status: "dismissed" });
    expect(res.status).toBe(404);
  });

  it.each([["archived"], [""], [undefined], [7]])("status %j is a 400 and nothing is written", async (status) => {
    const res = await request(await app())
      .patch("/api/portfolio-optimizer/recommendations/4")
      .send({ status });
    expect(res.status).toBe(400);
    expect(h.updateCalls).toBe(0);
  });

  it("a non-numeric id is a 400 and nothing is written", async () => {
    const res = await request(await app())
      .patch("/api/portfolio-optimizer/recommendations/abc")
      .send({ status: "reviewed" });
    expect(res.status).toBe(400);
    expect(h.updateCalls).toBe(0);
  });

  it("a database fault is a 500 whose text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = dbFault();
    const res = await request(await app())
      .patch("/api/portfolio-optimizer/recommendations/4")
      .send({ status: "reviewed" });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("the refusal class", () => {
  it("the real service throws it for an empty portfolio, message unchanged", async () => {
    const { PortfolioEmptyError } = await import("../../server/services/portfolioOptimizerRefusal");
    const err = await (await optimizer()).runCompleteAnalysis(7, 5).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PortfolioEmptyError);
    expect((err as Error).message).toBe("No properties in portfolio");
  });
});
