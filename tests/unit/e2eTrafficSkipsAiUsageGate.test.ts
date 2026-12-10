/**
 * Unit Tests: the ai_requests usage gate exempts E2E test traffic — and
 * nothing else.
 *
 * The customer-journey audit walks full Pax sessions as ONE synthetic user
 * on a free-tier fixture org (org 18, 5 ai_requests/month). By design it
 * sends far more than 5 probes a month, so the monthly cap refused the
 * audit itself (December count hit 5 during CJ2 proof runs; further sends
 * refused until the next month). The rate limiters already exempt this
 * traffic (issue #359); the usage gate now does too, identified by EXACTLY
 * the same mechanism — isE2eTestTraffic (server/auth/testAuth.ts): the
 * blanket local flag (hard-gated off on Fly) or the staging-only
 * X-E2E-Auth-Token. Production can never present either.
 *
 * Pinned here:
 *  (a) E2E-identified calls are not cap-refused even at/over the cap — the
 *      gate does not even consult the counter for them.
 *  (b) Non-E2E calls at the cap are refused exactly as before (same 429
 *      PLAN_LIMIT_REACHED envelope, same check arguments).
 *  (c) No partial signal exempts: a wrong token, the token under another
 *      header name, a valid token on the production app, a token with no
 *      secret configured, or the blanket flag on a Fly machine all refuse.
 *  (d) The exemption is ai_requests only — every other resource cap still
 *      applies to E2E-identified traffic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mock checkUsageLimit ────────────────────────────────────────────────────

const mockCheckUsageLimit = vi.fn();

vi.mock("../../server/services/usageLimits", async () => {
  const actual = await vi.importActual<any>("../../server/services/usageLimits");
  return {
    ...actual,
    checkUsageLimit: (...args: any[]) => mockCheckUsageLimit(...args),
  };
});

// ── Import after mocks ──────────────────────────────────────────────────────

import { usageLimitGate } from "../../server/middleware/usageLimitGate";

// ── Env control (same idiom as e2eTokenTrafficSkipsUserRateLimit) ──────────

const TOKEN = "unit-test-e2e-token-0123456789abcdef";
const saved = {
  token: process.env.E2E_TEST_AUTH_TOKEN,
  flag: process.env.E2E_TEST_AUTH,
  app: process.env.FLY_APP_NAME,
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.E2E_TEST_AUTH;
  delete process.env.E2E_TEST_AUTH_TOKEN;
  // The token path serves only staging and off-Fly processes (AUTH-7):
  // name the app the token actually runs on.
  process.env.FLY_APP_NAME = "acreos-staging";
  mockCheckUsageLimit.mockResolvedValue({
    allowed: false,
    current: 5,
    limit: 5,
    resourceType: "ai_requests",
    tier: "free",
  });
});

afterEach(() => {
  if (saved.token === undefined) delete process.env.E2E_TEST_AUTH_TOKEN;
  else process.env.E2E_TEST_AUTH_TOKEN = saved.token;
  if (saved.flag === undefined) delete process.env.E2E_TEST_AUTH;
  else process.env.E2E_TEST_AUTH = saved.flag;
  if (saved.app === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = saved.app;
});

// ── Test Helpers ────────────────────────────────────────────────────────────

function makeMockReq(headers: Record<string, string> = {}) {
  return { organizationId: 18, isFounder: false, headers } as any;
}

function makeMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: any) {
      res.body = data;
      return res;
    },
  };
  return res;
}

async function runGate(headers: Record<string, string>, resourceType: "ai_requests" | "leads" = "ai_requests") {
  const req = makeMockReq(headers);
  const res = makeMockRes();
  const next = vi.fn();
  await usageLimitGate(resourceType)(req, res, next);
  return { res, next };
}

function expectRefusedAtCap(res: any, next: any) {
  expect(next).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(429);
  expect(res.body.error).toBe("PLAN_LIMIT_REACHED");
  expect(res.body.details.resourceType).toBe("ai_requests");
  expect(res.body.details.currentCount).toBe(5);
  expect(res.body.details.currentLimit).toBe(5);
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("usageLimitGate ai_requests — E2E exemption", () => {
  it("(a) a request with the valid staging token is not refused at the cap — the counter is not even consulted", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({ "x-e2e-auth-token": TOKEN });
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(mockCheckUsageLimit).not.toHaveBeenCalled();
  });

  it("(a) the blanket local flag (off Fly) exempts the same way", async () => {
    delete process.env.FLY_APP_NAME;
    process.env.E2E_TEST_AUTH = "1";
    const { res, next } = await runGate({});
    expect(next).toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(mockCheckUsageLimit).not.toHaveBeenCalled();
  });

  it("(b) an ordinary request at the cap is refused exactly as before", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({});
    expectRefusedAtCap(res, next);
    expect(mockCheckUsageLimit).toHaveBeenCalledWith(18, "ai_requests", { isFounder: false });
  });

  it("(c) a wrong token (same length) does not exempt", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({ "x-e2e-auth-token": "unit-test-e2e-token-0123456789abcdeX" });
    expectRefusedAtCap(res, next);
  });

  it("(c) the token under a different header name does not exempt", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({ "x-e2e-test-auth": TOKEN });
    expectRefusedAtCap(res, next);
  });

  it("(c) on the production app, even a valid token with the secret set exempts nothing (AUTH-7)", async () => {
    process.env.FLY_APP_NAME = "acreos";
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({ "x-e2e-auth-token": TOKEN });
    expectRefusedAtCap(res, next);
  });

  it("(c) with no token configured (production), a presented token exempts nothing", async () => {
    const { res, next } = await runGate({ "x-e2e-auth-token": TOKEN });
    expectRefusedAtCap(res, next);
  });

  it("(c) the blanket flag on a Fly machine does not exempt", async () => {
    process.env.E2E_TEST_AUTH = "1";
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const { res, next } = await runGate({});
    expectRefusedAtCap(res, next);
  });

  it("(d) the exemption is ai_requests only — an E2E-identified leads request at its cap is still refused", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    mockCheckUsageLimit.mockResolvedValue({
      allowed: false,
      current: 50,
      limit: 50,
      resourceType: "leads",
      tier: "free",
    });
    const { res, next } = await runGate({ "x-e2e-auth-token": TOKEN }, "leads");
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(429);
    expect(res.body.details.resourceType).toBe("leads");
    expect(mockCheckUsageLimit).toHaveBeenCalledWith(18, "leads", { isFounder: false });
  });
});
