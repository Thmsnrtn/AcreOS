/**
 * GET /api/stripe/subscription answers for every LIVE subscription.
 *
 * It kept only `active` / `trialing`, so a customer whose renewal failed
 * (`past_due`) got `{ subscription: null }` and the billing page lost its
 * Manage, Cancel and Update buttons on the day they were needed. It also sent
 * no period: the pinned Stripe API carries it on the items.
 *
 * Drives the REAL route and the REAL stripeService over a fake Stripe client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  subs: [] as any[],
  org: { id: 7, stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" } as any,
  permission: [] as string[],
}));

vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/db", () => ({ withTransaction: vi.fn(), db: {} }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _s: any, n: any) => { req.organization = h.org; n(); },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/services/usageLimits", () => ({ getAllUsageLimits: vi.fn(), TIER_LIMITS: {} }));
vi.mock("../../server/utils/permissions", () => ({
  requirePermission: (name: string) => (_q: any, _s: any, n: any) => { h.permission.push(name); n(); },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/stripeClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => ({ subscriptions: { list: async () => ({ data: h.subs }) } }),
}));

import { registerBillingRoutes } from "../../server/routes-billing";

type Handler = (req: any, res: any, next: () => void) => unknown;
const routes = new Map<string, Handler[]>();
const noop = () => undefined;
registerBillingRoutes({
  get: (p: string, ...hs: Handler[]) => routes.set(p, hs),
  post: noop, use: noop, put: noop, patch: noop, delete: noop,
} as any);

async function read() {
  const out = { status: 200, body: undefined as any };
  const res: any = { status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; }, setHeader: noop };
  const req: any = { headers: {}, query: {}, params: {} };
  for (const handler of routes.get("/api/stripe/subscription")!) {
    let next = false;
    await handler(req, res, () => { next = true; });
    if (!next) break;
  }
  expect(out.status, JSON.stringify(out.body)).toBe(200);
  return out.body.subscription;
}

const START = 1_790_000_000;
const END = 1_792_592_000;
const sub = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, status, cancel_at: null, cancel_at_period_end: false,
  items: { data: [{ current_period_start: START, current_period_end: END, price: { id: "p" } }] },
  ...over,
});

beforeEach(() => {
  h.subs = [];
  h.permission = [];
  h.org = { id: 7, stripeCustomerId: "cus_1", stripeSubscriptionId: "sub_1" };
});

describe("GET /api/stripe/subscription", () => {
  it.each(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"])("returns a %s subscription with its period", async (status) => {
    h.subs = [sub("sub_1", status)];
    expect(await read()).toEqual(expect.objectContaining({ id: "sub_1", status, period: { start: START, end: END }, ends_at: null }));
    expect(h.permission).toEqual(["canManageBilling"]);
  });

  it.each(["canceled", "incomplete_expired"])("a %s one is over: null", async (status) => {
    h.subs = [sub("sub_1", status)];
    expect(await read()).toBeNull();
  });

  it("the one the org runs on wins over another live one; without it, an active one wins over a failing one", async () => {
    h.subs = [sub("sub_2", "active"), sub("sub_1", "past_due")];
    expect((await read()).id).toBe("sub_1");
    h.org = { ...h.org, stripeSubscriptionId: null };
    h.subs = [sub("sub_3", "past_due"), sub("sub_2", "active")];
    expect((await read()).id).toBe("sub_2");
  });

  it("ends_at: the period end when cancelled at period end, or the date Stripe set, and null when neither is known", async () => {
    h.subs = [sub("sub_1", "active", { cancel_at_period_end: true })];
    expect((await read()).ends_at).toBe(END);
    h.subs = [sub("sub_1", "active", { cancel_at: END + 5 })];
    expect((await read()).ends_at).toBe(END + 5);
    h.subs = [sub("sub_1", "active", { cancel_at_period_end: true, items: { data: [] } })];
    expect(await read()).toEqual(expect.objectContaining({ period: null, ends_at: null }));
  });

  it("no Stripe customer: null", async () => {
    h.org = { id: 7, stripeCustomerId: null, stripeSubscriptionId: null };
    expect(await read()).toBeNull();
  });
});
