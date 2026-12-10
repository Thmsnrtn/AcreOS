/**
 * County Supply Board — founder-only visibility.
 *
 * Runs the REAL middleware chain my routes register (isAuthenticated →
 * getOrCreateOrg → requireFounder → handler) with the platform's own
 * clerkAuth module. A customer session (authenticated, not a founder)
 * must get a 404 — the surface's existence stays hidden — and the board
 * service must never run. A founder session reaches the handler.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

// ── Controlled founder identity ─────────────────────────────────────────
const isFounderIdentityMock = vi.fn();
vi.mock("../../server/services/founder", () => ({
  isFounderIdentity: (args: unknown) => isFounderIdentityMock(args),
  isFounderEmail: () => false,
}));

// ── Clerk + DB stubs (hydrateUser finds the fake user row) ─────────────
const fakeUser = { id: "u-test", email: "person@example.com", clerkUserId: "user_test" };
vi.mock("@clerk/express", () => ({
  createClerkClient: () => ({
    users: { getUser: vi.fn() },
    sessions: { getSessionList: vi.fn(async () => ({ data: [] })) },
  }),
  clerkMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [fakeUser],
        }),
      }),
    }),
  },
}));
vi.mock("../../server/auth/testAuth", () => ({
  e2eTestAuthEnabled: () => false,
  e2eTokenAuthEnabled: () => false,
  resolveSyntheticTestProfile: () => null,
  resolveTestUserId: () => "user_test",
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization: unknown; organizationId: number }, _res: unknown, next: () => void) => {
    req.organization = { id: 1 };
    req.organizationId = 1;
    next();
  },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// ── Board service spies: the handler must not run for non-founders ──────
const boardPageMock = vi.fn((..._args: unknown[]) => ({
  rows: [],
  total: 0,
  tierCounts: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
}));
vi.mock("../../server/services/countySupply/countySupplyBoard", () => ({
  boardPage: (...args: unknown[]) => boardPageMock(...args),
  boardStates: () => ["CA"],
  countySupplyKey: (s: string, c: string) => `${s}:${c.toLowerCase()}`,
  deriveLicenceTerms: () => ({}),
  findCountyRecord: () => null,
  listOnboards: async () => [],
  needsFounderCard: () => false,
  quoteBasket: () => ({}),
  recordLicenceAndGoLive: vi.fn(),
  stageOnboard: vi.fn(),
}));
vi.mock("../../server/services/countySupply/countySupplyScores", () => ({
  COUNTY_SUPPLY_SCORES: [],
}));

import { registerFounderCountySupplyRoutes } from "../../server/routes-founder-county-supply";

interface CapturedRoute {
  method: string;
  path: string;
  handlers: Array<(req: never, res: never, next: () => void) => unknown>;
}

function captureRoutes(): CapturedRoute[] {
  const routes: CapturedRoute[] = [];
  const app = {
    get: (path: string, ...handlers: CapturedRoute["handlers"]) => routes.push({ method: "GET", path, handlers }),
    post: (path: string, ...handlers: CapturedRoute["handlers"]) => routes.push({ method: "POST", path, handlers }),
  };
  registerFounderCountySupplyRoutes(app as never);
  return routes;
}

async function runChain(route: CapturedRoute): Promise<{ status: number; body: unknown }> {
  const req = {
    auth: () => ({ userId: "user_test" }),
    headers: {},
    query: {},
    params: {},
    body: {},
    user: undefined as unknown,
    organization: undefined as unknown,
    organizationId: 0,
  };
  let status = 200;
  let body: unknown = undefined;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  };
  let i = 0;
  const next = async (err?: unknown): Promise<void> => {
    if (err) throw err instanceof Error ? err : new Error(String(err));
    const handler = route.handlers[i++];
    if (handler) await (handler as (r: unknown, s: unknown, n: unknown) => unknown)(req, res, next);
  };
  await next();
  return { status, body };
}

describe("county supply routes — founder-only", () => {
  beforeEach(() => {
    isFounderIdentityMock.mockReset();
    boardPageMock.mockClear();
  });

  it("registers the board surface", () => {
    const routes = captureRoutes();
    expect(routes.map((r) => `${r.method} ${r.path}`)).toContain("GET /api/founder/county-supply/board");
    expect(routes.length).toBeGreaterThanOrEqual(5);
  });

  it("a customer session gets a 404 and the board service never runs", async () => {
    isFounderIdentityMock.mockReturnValue(false);
    const route = captureRoutes().find((r) => r.path === "/api/founder/county-supply/board")!;
    const { status } = await runChain(route);
    expect(status).toBe(404);
    expect(boardPageMock).not.toHaveBeenCalled();
  });

  it("a founder session reaches the board handler", async () => {
    isFounderIdentityMock.mockReturnValue(true);
    const route = captureRoutes().find((r) => r.path === "/api/founder/county-supply/board")!;
    const { status, body } = await runChain(route);
    expect(status).toBe(200);
    expect(boardPageMock).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({ total: 0 });
  });

  it("the board page ships only in the founder bundle — imported solely by the founder costs hub", () => {
    const hub = fs.readFileSync(
      path.join(process.cwd(), "client/src/pages/founder/admin/costs.tsx"),
      "utf8",
    );
    expect(hub).toContain("@/pages/founder/county-supply");
    const customerApp = fs.readFileSync(path.join(process.cwd(), "client/src/App.tsx"), "utf8");
    expect(customerApp).not.toContain("county-supply");
    const founderRoutes = fs.readFileSync(path.join(process.cwd(), "client/src/founder-routes.tsx"), "utf8");
    expect(founderRoutes).not.toContain("county-supply");
  });

  it("every county-supply route 404s for a customer session", async () => {
    isFounderIdentityMock.mockReturnValue(false);
    for (const route of captureRoutes()) {
      const { status } = await runChain(route);
      expect(status, `${route.method} ${route.path}`).toBe(404);
    }
    expect(boardPageMock).not.toHaveBeenCalled();
  });
});
