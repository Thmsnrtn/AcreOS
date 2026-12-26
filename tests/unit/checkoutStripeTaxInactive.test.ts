/**
 * Stripe refuses a Checkout Session that asks for automatic tax while the
 * account's Tax settings are unfinished (code `stripe_tax_inactive`). The
 * checkout route used to answer that with the generic 500 "Something broke",
 * so neither the customer nor the founder could tell what was wrong. It now
 * answers a clear 503 CHECKOUT_UNAVAILABLE and logs the exact setting to
 * finish. Tax stays on: whether to charge it is a founder decision.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  checkoutError: null as unknown,
  org: { id: 7, name: "Mesa Land", stripeCustomerId: "cus_1", stripeSubscriptionId: null, subscriptionTier: "free", trialUsed: true } as any,
}));

vi.mock("../../server/storage", () => ({
  storage: { getPricingConfigForTier: async () => null, updateOrganization: async () => undefined },
  db: { insert: () => ({ values: async () => undefined }) },
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _s: any, n: any) => { req.organization = h.org; req.organizationId = 7; req.user = { id: "u1", email: "o@x.test" }; n(); },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/services/usageLimits", () => ({ getAllUsageLimits: vi.fn(), TIER_LIMITS: {} }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/utils/auditLog", () => ({ auditFromRequest: vi.fn(), AuditActions: {} }));
vi.mock("../../server/utils/customerAudit", () => ({ customerAuditFromRequest: vi.fn(), CustomerAuditActions: {} }));
vi.mock("../../server/db", () => ({ withTransaction: vi.fn(), db: {} }));
// The REAL logger runs here, so the test reads the line it actually prints.
// A stand-in logger once hid that an object passed as logger.error's second
// argument prints as "[object Object]".
vi.mock("../../server/routes-subscription", () => ({ recordSubscriptionHistoryEvent: async () => undefined }));
vi.mock("../../server/stripeService", () => ({
  stripeService: {
    getPrice: async () => ({ unit_amount: 4_900, currency: "usd", recurring: { interval: "month" }, metadata: { tier: "starter" } }),
    createCheckoutSession: async () => {
      if (h.checkoutError) throw h.checkoutError;
      return { url: "https://checkout.stripe.test/s" };
    },
    liveSubscriptions: async () => [],
  },
}));

import { registerBillingRoutes } from "../../server/routes-billing";
import { Errors } from "../../server/utils/errors";

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;
const routes = new Map<string, Handler[]>();
const appStub: any = {
  get: (p: string, ...hs: Handler[]) => routes.set(`GET ${p}`, hs),
  post: (p: string, ...hs: Handler[]) => routes.set(`POST ${p}`, hs),
  use: () => undefined, put: () => undefined, patch: () => undefined, delete: () => undefined,
};
registerBillingRoutes(appStub);

async function checkout() {
  const hs = routes.get("POST /api/stripe/checkout");
  if (!hs) throw new Error("POST /api/stripe/checkout not registered");
  const req: any = { body: { priceId: "price_starter_month" }, headers: {}, query: {}, params: {}, protocol: "https", get: () => "app.test", ip: "1.1.1.1", socket: {} };
  const out = { status: 200, body: undefined as any };
  const res: any = { locals: {}, status(c: number) { out.status = c; return res; }, json(b: unknown) { out.body = b; return res; }, setHeader() {}, getHeader() { return undefined; } };
  for (const hnd of hs) {
    let next = false;
    await hnd(req, res, () => { next = true; });
    if (!next) break;
  }
  return out;
}

/** The shape the Stripe Node SDK throws: a StripeInvalidRequestError carrying a code. */
function stripeError(code: string) {
  const e = new Error("Stripe refused the request.") as Error & { type: string; code: string; requestId: string };
  e.name = "StripeInvalidRequestError";
  e.type = "StripeInvalidRequestError";
  e.code = code;
  e.requestId = "req_test_1";
  return e;
}

let printed: string[] = [];
beforeEach(() => {
  h.checkoutError = null;
  printed = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(" ")); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("checkout when Stripe Tax is not set up", () => {
  it("answers 503 CHECKOUT_UNAVAILABLE with copy that says nothing was charged, not the generic 500", async () => {
    h.checkoutError = stripeError("stripe_tax_inactive");
    const r = await checkout();
    expect(r.status, JSON.stringify(r.body)).toBe(503);
    expect(r.body.error).toBe("CHECKOUT_UNAVAILABLE");
    expect(r.body.message).toMatch(/wasn't charged/);
  });

  it("logs the exact Stripe setting to finish, with Stripe's request id", async () => {
    h.checkoutError = stripeError("stripe_tax_inactive");
    await checkout();
    const line = printed.find((l) => l.includes("Stripe Tax is not set up"));
    expect(line, printed.join("\n")).toBeDefined();
    expect(line).toContain("STRIPE_TAX_INACTIVE");
    expect(line).toContain("Settings > Tax");
    expect(line).toContain("req_test_1");
    expect(line).not.toContain("[object Object]");
    expect(printed.some((l) => l.includes("Internal server error"))).toBe(false);
  });

  it("leaves any other Stripe refusal on the generic 500", async () => {
    h.checkoutError = stripeError("resource_missing");
    const r = await checkout();
    expect(r.status).toBe(500);
    expect(r.body.error).not.toBe("CHECKOUT_UNAVAILABLE");
  });

  it("a working checkout still returns the Stripe URL", async () => {
    const r = await checkout();
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.url).toBe("https://checkout.stripe.test/s");
  });
});

describe("Errors.internal matches only the stripe_tax_inactive code", () => {
  function statusFor(error: unknown) {
    const out = { status: 0 };
    const res: any = { locals: {}, status(c: number) { out.status = c; return res; }, json() { return res; }, setHeader() {}, getHeader() { return undefined; } };
    Errors.internal(res, error);
    return out.status;
  }
  it("is 503 only for that code, whatever else the error says", () => {
    expect(statusFor(stripeError("stripe_tax_inactive"))).toBe(503);
    expect(statusFor(stripeError("tax_id_invalid"))).toBe(500);
    expect(statusFor(new Error("stripe_tax_inactive"))).toBe(500);
    expect(statusFor(null)).toBe(500);
    expect(statusFor("stripe_tax_inactive")).toBe(500);
  });
});
