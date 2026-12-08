/**
 * Auto top-up settings say what they will do (risk-money audit M12, #1099).
 *
 * `POST /api/credits/auto-top-up` accepted 0 for the threshold and the amount
 * (`min(0)`), and `checkAutoTopUp` then read them with `||`, so a stored 0
 * silently became the $2.00 / $25.00 defaults — a customer who asked for
 * nothing was charged $25. Amounts under Stripe's 50¢ minimum were accepted
 * and then failed at charge time with an "action needed" email.
 *
 * The route is the real one (only auth, org and permission are stubbed), and
 * the trigger check is the real `checkAutoTopUp` over a stored row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  saved: [] as Array<Record<string, unknown>>,
  org: null as Record<string, unknown> | null,
}));

vi.mock("../../server/db", () => {
  const db = {
    query: { organizations: { findFirst: async () => h.org } },
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => {
          h.saved.push(v);
        },
      }),
    }),
  };
  return { db, withTransaction: async (fn: (tx: unknown) => unknown) => fn(db) };
});
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _s: unknown, n: () => void) => {
    req.organization = h.org ?? { id: 7 };
    req.organizationId = 7;
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/utils/auditLog", () => ({ auditFromRequest: vi.fn(), AuditActions: {} }));
vi.mock("../../server/utils/customerAudit", () => ({ customerAuditFromRequest: vi.fn(), CustomerAuditActions: {} }));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => {
    throw new Error("billing not configured in this test");
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { registerBillingRoutes } from "../../server/routes-billing";
import { usageMeteringService } from "../../server/services/credits";

type Handler = (req: any, res: any, next: (err?: unknown) => void) => unknown;
const routes = new Map<string, Handler[]>();
const appStub: any = {
  get: (p: string, ...hs: Handler[]) => routes.set(`GET ${p}`, hs),
  post: (p: string, ...hs: Handler[]) => routes.set(`POST ${p}`, hs),
  use: () => undefined,
  put: () => undefined,
  patch: () => undefined,
  delete: () => undefined,
};
registerBillingRoutes(appStub);

async function call(route: string, body: unknown) {
  const hs = routes.get(route);
  if (!hs) throw new Error(`${route} not registered`);
  const req: any = { body, headers: {}, query: {}, params: {}, get: () => undefined, ip: "1.1.1.1", socket: {} };
  const out = { status: 200, body: undefined as any };
  const res: any = {
    status(c: number) {
      out.status = c;
      return res;
    },
    json(b: unknown) {
      out.body = b;
      return res;
    },
    setHeader() {},
  };
  for (const hnd of hs) {
    let next = false;
    await hnd(req, res, () => {
      next = true;
    });
    if (!next) break;
  }
  return out;
}
const save = (body: unknown) => call("POST /api/credits/auto-top-up", body);

beforeEach(() => {
  h.saved = [];
  h.org = null;
});

describe("M12: the settings route refuses what it cannot honour", () => {
  it.each([
    ["a zero threshold", { enabled: true, thresholdCents: 0 }],
    ["a zero amount", { enabled: true, amountCents: 0 }],
    ["an amount under Stripe's 50¢ minimum", { enabled: true, amountCents: 49 }],
    ["an amount over the $500 per-action hard-stop", { enabled: true, amountCents: 50_001 }],
  ])("refuses %s and saves nothing", async (_label, body) => {
    const r = await save(body);
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(h.saved).toHaveLength(0);
  });

  it("VACUITY: a real setting is saved as given", async () => {
    const r = await save({ enabled: true, thresholdCents: 300, amountCents: 50 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(h.saved).toEqual([{ autoTopUpEnabled: true, autoTopUpThresholdCents: 300, autoTopUpAmountCents: 50 }]);
  });
});

describe("M12: a stored 0 (saved before validation) means zero, never the default", () => {
  const base = { id: 7, autoTopUpEnabled: true, creditBalance: "10" };

  it("a 0 amount does not become the $25 default", async () => {
    h.org = { ...base, autoTopUpThresholdCents: 500, autoTopUpAmountCents: 0 };
    expect(await usageMeteringService.checkAutoTopUp(7)).toEqual({ shouldTopUp: true, amountCents: 0 });
  });

  it("a 0 threshold never triggers", async () => {
    h.org = { ...base, autoTopUpThresholdCents: 0, autoTopUpAmountCents: 2500 };
    expect(await usageMeteringService.checkAutoTopUp(7)).toEqual({ shouldTopUp: false, amountCents: 0 });
  });

  it("the settings read back show a stored 0 as 0, not as the default the charge path would not use", async () => {
    h.org = { ...base, autoTopUpThresholdCents: 0, autoTopUpAmountCents: 0 };
    const r = await call("GET /api/credits/auto-top-up", undefined);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ thresholdCents: 0, amountCents: 0 });
    h.org = { ...base, autoTopUpThresholdCents: null, autoTopUpAmountCents: null };
    expect((await call("GET /api/credits/auto-top-up", undefined)).body).toMatchObject({ thresholdCents: 200, amountCents: 2500 });
  });

  it("VACUITY: unset settings still take the documented defaults", async () => {
    h.org = { ...base, autoTopUpThresholdCents: null, autoTopUpAmountCents: null };
    expect(await usageMeteringService.checkAutoTopUp(7)).toEqual({ shouldTopUp: true, amountCents: 2500 });
  });
});
