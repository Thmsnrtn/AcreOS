/**
 * GET /api/lots/economics-summary — the Finance door's subdivider
 * lot-economics roll-up (wave V2, founder ruling #11 2026-07-28,
 * docs/company/founder-decisions-2026-07-28.md §11).
 *
 * The subdivider persona's Finance hero (PersonaFinanceHero →
 * SubdividerLotEconomicsHero) needs an org-level aggregate over the
 * subdivision stack. The figures themselves are held to real rows in
 * lotSalesReachFinance.realdb.test.ts (2026-12-30: a lot's sale comes from the
 * lot, not from the realized columns of lot_basis_allocations, which no screen
 * writes). These tests pin the route: registration, the middleware chain, that
 * it asks for the request's own org and returns what it read, and the
 * standardized Errors.internal envelope on failure.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks for routes-lot-basis's top-level imports ────────────────────────

const state = vi.hoisted(() => ({ orgs: [] as number[], figures: {} as Record<string, unknown>, shouldThrow: false }));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/subdivision/lotSales", () => ({
  readLotEconomics: async (orgId: number) => {
    if (state.shouldThrow) throw new Error("boom");
    state.orgs.push(orgId);
    return state.figures;
  },
}));

vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "user_1", email: "brigid@example.com" };
    next();
  },
}));

vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 7, name: "Test Org" };
    req.organizationId = 7;
    next();
  },
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerLotBasisRoutes } from "../../server/routes-lot-basis";

// ── Route harness (same pattern as verticalPackCatalogRoute.test.ts) ──────

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;

const routes = new Map<string, Handler[]>();
const appStub: any = {
  get: (path: string, ...handlers: Handler[]) => routes.set(`GET ${path}`, handlers),
  post: (path: string, ...handlers: Handler[]) => routes.set(`POST ${path}`, handlers),
};
registerLotBasisRoutes(appStub);

function mockRes() {
  let resolve!: (v: { status: number; body: any }) => void;
  const done = new Promise<{ status: number; body: any }>((r) => (resolve = r));
  const res: any = {
    statusCode: 200,
    getHeader: () => undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: any) {
      resolve({ status: this.statusCode, body });
      return this;
    },
  };
  return { res, done };
}

async function callSummaryRoute(): Promise<{ status: number; body: any }> {
  const handlers = routes.get("GET /api/lots/economics-summary");
  expect(handlers, "GET /api/lots/economics-summary must be registered").toBeDefined();
  const { res, done } = mockRes();
  const req: any = { headers: {}, params: {}, query: {} };
  const next = (err?: unknown) => {
    if (err) throw err;
  };
  for (const handler of handlers!) {
    await handler(req, res, next);
  }
  return done;
}

beforeEach(() => {
  state.orgs = [];
  state.figures = {};
  state.shouldThrow = false;
});

// ── Tests ─────────────────────────────────────────────────────────────────

describe("GET /api/lots/economics-summary — registration + chain", () => {
  it("is registered with the same auth chain as the rest of the file (3 handlers: isAuthenticated, getOrCreateOrg, handler)", () => {
    const handlers = routes.get("GET /api/lots/economics-summary");
    expect(handlers).toBeDefined();
    expect(handlers!.length).toBe(3);
  });

  it("does not disturb the existing lot-basis routes", () => {
    expect(routes.has("GET /api/parcels/:id/basis-allocation")).toBe(true);
    expect(routes.has("POST /api/parcels/:id/basis-allocation")).toBe(true);
    expect(routes.has("POST /api/lots/:childId/realize-cogs")).toBe(true);
  });
});

describe("GET /api/lots/economics-summary — the request's own org", () => {
  it("reads the caller's org and returns the figures unchanged", async () => {
    state.figures = { plansCount: 2, lotsSold: 3, realizedGainCents: null };
    const { status, body } = await callSummaryRoute();
    expect(status).toBe(200);
    expect(state.orgs).toEqual([7]);
    expect(body).toEqual(state.figures);
  });
});

describe("GET /api/lots/economics-summary — failure envelope", () => {
  it("db failure → standardized Errors.internal envelope { error, message, statusCode: 500 }", async () => {
    state.shouldThrow = true;
    const { status, body } = await callSummaryRoute();
    expect(status).toBe(500);
    expect(body.statusCode).toBe(500);
    expect(typeof body.error).toBe("string");
    expect(typeof body.message).toBe("string");
  });
});
