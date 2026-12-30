/**
 * Billing refusals are answered by CLASS, never by a substring of a caught
 * error's message (census slice 43).
 *
 * Before: five Stripe Connect routes answered any error whose message
 * contained "not configured" as a 503 carrying that error's own text, and
 * `POST /api/trial/start` answered any error containing "already used" as a
 * 409 the same way. A driver fault, a Stripe API error or anything else that
 * happened to use those words reached the caller verbatim. Four of the five
 * Connect sites used `sendError`, which the caught-error-text census does not
 * read, so they were never counted.
 *
 * After: the services throw `StripeNotConfiguredError` / `TrialAlreadyUsedError`
 * (server/services/billing/billingRefusals.ts) and the routes answer those by
 * `instanceof` with fixed copy. Everything else is a logged 500 whose body
 * carries none of the caught text.
 *
 * idempotent: true — storage, auth and logger are mocked; the real route
 * module, the real refusal classes and (in the last block) the real services
 * run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  StripeNotConfiguredError,
  STRIPE_NOT_CONFIGURED_COPY,
  TrialAlreadyUsedError,
  TRIAL_ALREADY_USED_COPY,
} from "../../server/services/billing/billingRefusals";

const h = vi.hoisted(() => ({
  /** What every mocked Connect service method throws; null = succeed. */
  connectThrows: null as unknown,
  /** What the mocked startTrial throws; null = succeed. */
  trialThrows: null as unknown,
  /** What the real trialService's db read resolves or rejects with. */
  trialDb: { rows: [] as unknown[], reject: null as unknown },
}));

// Words a leaked caught message would carry. None may reach a response body.
const LEAK = "relation organization_integrations is not configured: pg_internal_detail_7f3a";
const TRIAL_LEAK = "connection already used by pool client 9: pg_internal_detail_7f3a";

vi.mock("../../server/storage", () => ({
  storage: {
    getNote: async (_org: number, id: number) => ({ id, monthlyPayment: "500" }),
    getOrganizationIntegration: async () => ({ credentials: { stripeConnectAccountId: "acct_1" } }),
    createAuditLogEntry: async () => undefined,
  },
  db: {
    select: () => ({
      from: () => ({
        where: async () => {
          if (h.trialDb.reject) throw h.trialDb.reject;
          return h.trialDb.rows;
        },
      }),
    }),
  },
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _s: any, n: any) => {
    req.organization = { id: 7, name: "Mesa Land" };
    req.organizationId = 7;
    req.user = { id: "u1", email: "owner@example.test" };
    n();
  },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/services/usageLimits", () => ({ getAllUsageLimits: vi.fn(), TIER_LIMITS: {} }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/utils/auditLog", () => ({ auditFromRequest: vi.fn(), AuditActions: {} }));
vi.mock("../../server/utils/customerAudit", () => ({ customerAuditFromRequest: vi.fn(), CustomerAuditActions: {} }));
vi.mock("../../server/db", () => ({ withTransaction: vi.fn(), db: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/borrower/servicingPhase", async (orig) => ({
  ...(await orig<typeof import("../../server/services/borrower/servicingPhase")>()),
  lenderServicingPhase: async () => ({ phase: "full" }),
}));

const connectCall = async <T>(ok: T): Promise<T> => {
  if (h.connectThrows !== null) throw h.connectThrows;
  return ok;
};
vi.mock("../../server/services/stripeConnect", () => ({
  CustomerMoneyRefusedError: class extends Error {},
  stripeConnectService: {
    createConnectedAccount: () => connectCall({ accountId: "acct_new", onboardingUrl: "https://connect.stripe.com/x" }),
    createOnboardingLink: () => connectCall({ url: "https://connect.stripe.com/y" }),
    getOrganizationConnectStatus: () => connectCall({ isConnected: true }),
    updateAccountStatus: () => connectCall(undefined),
    disconnectAccount: () => connectCall({ paymentLinksStillOn: 0, paymentLinksChecked: true }),
  },
}));
// 2026-12-30: an account the organization had before is offered back here.
vi.mock("../../server/services/stripeReconnect", () => ({
  formerStripeAccountOffers: () => connectCall([]),
  reconnectStripeAccount: () =>
    connectCall({ ok: true, accountId: "acct_1", last4: "ct_1", changed: true, autopay: { on: 0, dueNow: 0, staysOff: 0 }, needsInformation: false, onboardingUrl: null }),
}));
// 2026-12-28: the payment-link route makes links through this module.
vi.mock("../../server/services/borrower/notePaymentLink", () => ({
  NotePaymentLinkRefused: class extends Error {},
  makeNotePaymentLink: () => connectCall({ url: "https://buy.stripe.com/x", paymentLinkId: "plink_1", amountCents: 50_000, reused: false }),
}));
vi.mock("../../server/services/trialService", () => ({
  trialService: {
    startTrial: async () => {
      if (h.trialThrows !== null) throw h.trialThrows;
      return { isTrialing: true };
    },
  },
}));

import { registerBillingRoutes } from "../../server/routes-billing";

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;
const routes = new Map<string, Handler[]>();
const appStub: any = {
  get: (path: string, ...handlers: Handler[]) => routes.set(`GET ${path}`, handlers),
  post: (path: string, ...handlers: Handler[]) => routes.set(`POST ${path}`, handlers),
  use: () => undefined,
  put: () => undefined,
  patch: () => undefined,
  delete: () => undefined,
};
registerBillingRoutes(appStub);

async function call(key: string, params: Record<string, string> = {}, body: unknown = {}): Promise<{ status: number; body: any }> {
  const handlers = routes.get(key);
  if (!handlers) throw new Error(`${key} not registered`);
  const req: any = { params, headers: {}, query: {}, body, ip: "127.0.0.1" };
  const out = { status: 200, body: undefined as any };
  const res: any = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(b: unknown) {
      out.body = b;
      return res;
    },
    setHeader() {},
    set() {
      return res;
    },
  };
  for (const hnd of handlers) {
    let advanced = false;
    await hnd(req, res, () => {
      advanced = true;
    });
    if (!advanced) break;
  }
  return out;
}

/** Every Stripe Connect route that called a throwing Connect service method. */
const CONNECT_ROUTES: Array<{ key: string; params?: Record<string, string>; body?: unknown }> = [
  { key: "GET /api/stripe/connect/former" },
  { key: "POST /api/stripe/connect/reconnect", body: { formerAccount: 1 } },
  { key: "POST /api/stripe/connect/link" },
  { key: "GET /api/stripe/connect/status" },
  { key: "POST /api/stripe/connect/refresh" },
  { key: "POST /api/stripe/connect/disconnect" },
  { key: "GET /api/stripe/connect/payment-link/:noteId", params: { noteId: "42" } },
];

// Errors.internal keeps the caught message outside production for local
// debugging; the leak these tests rule out is the production body.
let savedNodeEnv: string | undefined;
beforeEach(() => {
  savedNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  h.connectThrows = null;
  h.trialThrows = null;
  h.trialDb = { rows: [], reject: null };
});
afterEach(() => {
  process.env.NODE_ENV = savedNodeEnv;
});

describe("Stripe Connect routes answer 'Stripe is not configured' by class", () => {
  it("every route is registered and succeeds when the service does (vacuity floor)", async () => {
    for (const r of CONNECT_ROUTES) {
      const out = await call(r.key, r.params, r.body);
      expect(out.status, r.key).toBe(200);
    }
  });

  for (const r of CONNECT_ROUTES) {
    it(`${r.key}: StripeNotConfiguredError is a 503 with the fixed copy`, async () => {
      h.connectThrows = new StripeNotConfiguredError();
      const out = await call(r.key, r.params, r.body);
      expect(out.status).toBe(503);
      expect(out.body.error).toBe("SERVICE_UNAVAILABLE");
      expect(out.body.message).toBe(STRIPE_NOT_CONFIGURED_COPY);
    });

    it(`${r.key}: any other error saying "not configured" is a 500 that carries none of its text`, async () => {
      h.connectThrows = new Error(LEAK);
      const out = await call(r.key, r.params, r.body);
      expect(out.status).toBe(500);
      expect(JSON.stringify(out.body)).not.toContain("pg_internal_detail_7f3a");
      expect(JSON.stringify(out.body)).not.toContain("not configured");
    });
  }
});

describe("POST /api/trial/start answers 'already used' by class", () => {
  const KEY = "POST /api/trial/start";

  it("succeeds when the service does (vacuity floor)", async () => {
    expect((await call(KEY, {}, { tier: "starter" })).status).toBe(200);
  });

  it("TrialAlreadyUsedError is a 409 with the fixed copy and a reason", async () => {
    h.trialThrows = new TrialAlreadyUsedError();
    const out = await call(KEY, {}, { tier: "starter" });
    expect(out.status).toBe(409);
    expect(out.body.error).toBe("CONFLICT");
    expect(out.body.message).toBe(TRIAL_ALREADY_USED_COPY);
    expect(out.body.details).toEqual({ reason: "trial_already_used" });
  });

  it("any other error saying 'already used' is a 500 that carries none of its text", async () => {
    h.trialThrows = new Error(TRIAL_LEAK);
    const out = await call(KEY, {}, { tier: "starter" });
    expect(out.status).toBe(500);
    expect(JSON.stringify(out.body)).not.toContain("pg_internal_detail_7f3a");
    expect(JSON.stringify(out.body)).not.toContain("already used");
  });

  it("a thrown non-Error (no .message) is a 500, not a crash inside the catch", async () => {
    h.trialThrows = "boom";
    const out = await call(KEY, {}, { tier: "starter" });
    expect(out.status).toBe(500);
  });
});

describe("the real services throw the classes the routes answer", () => {
  it("stripeConnect: with no Stripe key, each Connect call throws StripeNotConfiguredError", async () => {
    const saved = process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    try {
      const real = await vi.importActual<typeof import("../../server/services/stripeConnect")>(
        "../../server/services/stripeConnect",
      );
      const svc = real.stripeConnectService;
      await expect(svc.createConnectedAccount(7, "owner@example.test", "Mesa Land")).rejects.toBeInstanceOf(
        StripeNotConfiguredError,
      );
      await expect(svc.createOnboardingLink("acct_1")).rejects.toBeInstanceOf(StripeNotConfiguredError);
    } finally {
      if (saved !== undefined) process.env.STRIPE_SECRET_KEY = saved;
    }
  });

  it("trialService: an org that has had its trial throws TrialAlreadyUsedError", async () => {
    const real = await vi.importActual<typeof import("../../server/services/trialService")>(
      "../../server/services/trialService",
    );
    h.trialDb.rows = [
      { trialStartedAt: new Date("2026-01-01"), trialEndsAt: new Date("2026-01-15"), trialUsed: true, subscriptionTier: "free", subscriptionStatus: "active" },
    ];
    await expect(real.startTrial(7, "starter")).rejects.toBeInstanceOf(TrialAlreadyUsedError);
  });

  it("trialService: a database fault is not a TrialAlreadyUsedError", async () => {
    const real = await vi.importActual<typeof import("../../server/services/trialService")>(
      "../../server/services/trialService",
    );
    h.trialDb.reject = new Error(TRIAL_LEAK);
    const err = await real.startTrial(7, "starter").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TrialAlreadyUsedError);
  });
});
