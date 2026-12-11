/**
 * Unit Tests: the AI cost ceiling exempts E2E test traffic — and nothing
 * else. The mirror of e2eTrafficSkipsAiUsageGate.test.ts (#1279) for the
 * OTHER Pax budget.
 *
 * #1279 exempted E2E traffic from the monthly ai_requests COUNT cap, but
 * Pax turns still write ai_telemetry_events, so their COST kept accruing
 * against the fixture org's tier cost ceiling (free: 200¢/day). On
 * 2026-12-10 a heavy cure-proof day burned ~$0.91 of org 18's $2.00 daily
 * budget before the scheduled customer-journey walk began; the walk's own
 * turns carried the rolling-24h sum over 200¢ mid-run and every later
 * turn was refused with PaxAiPausedError — no model call, no response,
 * CJ2 red (diag-cj2-recurrence-2026-12-10, first-hand measured).
 *
 * The exemption is identified by EXACTLY the mechanism #1279 used —
 * isE2eTestTraffic (server/auth/testAuth.ts): the blanket local flag
 * (hard-gated off on Fly; assertTestAuthSafe hard-exits if it is ever
 * seen there) or the token path, which the validator itself refuses on
 * every Fly app outside the staging allowlist (AUTH-7) and whose secret
 * is set on staging only. Production can never present either signal.
 * The routes compute it once per request and thread it through
 * ChatOptions into the Pax ceiling seam (enforcePaxCostCeilings →
 * assertWithinAiCostCeiling). ONLY the refusal is skipped: E2E turns
 * still write telemetry and credit reservations exactly as before, so
 * their spend stays visible in every sum the ceiling computes.
 *
 * Pinned here:
 *  (a) E2E-identified traffic is not ceiling-refused even over the
 *      ceiling — the ceiling machinery is not even consulted.
 *  (b) Non-E2E traffic at the SAME spend is refused exactly as before
 *      (AiCostCeilingExceededError, org scope, daily window, the tier
 *      ceiling) — with no opts, with empty opts, and with failClosed
 *      opts alike: the exemption exists only when the flag is present.
 *  (c) The composition production would experience: the real
 *      isE2eTestTraffic verdict under production conditions (prod app
 *      name, blanket flag on Fly, no secret configured) is false, and
 *      feeding that verdict into the ceiling refuses; under staging
 *      conditions it is true, and feeding it in passes.
 *  (d) The wiring: the routes pass their #1279 e2eExempt verdict into
 *      both Pax entry points, and the seam forwards the option — a
 *      refactor that quietly unwires any leg fails here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// ── Mock the DB layer ──────────────────────────────────────────────────────
// The ceiling reads three tables through db.select().from(t).where(...):
// overrides and organizations chains end in .limit(1); telemetry sums are
// awaited directly. The chain below serves both shapes, keyed by a marker
// on the (mocked) schema table objects, and counts every select so the
// E2E test can prove the machinery was never consulted.

const mockSelect = vi.fn();

vi.mock("../../server/db", () => ({
  db: { select: (...args: any[]) => mockSelect(...args) },
}));

vi.mock("../../server/services/aiCostAlert", () => ({
  notifyAiCeilingTrip: vi.fn(async () => undefined),
}));

vi.mock("@shared/schema", () => ({
  aiCostCeilingOverrides: { __t: "overrides", organizationId: "organization_id" },
  aiTelemetryEvents: {
    __t: "telemetry",
    estimatedCostCents: "estimated_cost_cents",
    organizationId: "organization_id",
    createdAt: "created_at",
    origin: "origin",
  },
  organizations: { __t: "organizations", id: "id", subscriptionTier: "subscription_tier" },
}));

vi.mock("drizzle-orm", () => ({
  and: (...a: any[]) => ({ and: a }),
  eq: (c: any, v: any) => ({ eq: [c, v] }),
  gte: (c: any, v: any) => ({ gte: [c, v] }),
  sql: (strings: TemplateStringsArray, ...vals: any[]) => ({ sql: strings, vals }),
}));

// ── Import after mocks ─────────────────────────────────────────────────────

import {
  assertWithinAiCostCeiling,
  AiCostCeilingExceededError,
} from "../../server/services/aiCostCeiling";
import { isE2eTestTraffic } from "../../server/auth/testAuth";

// ── Fixture spend ──────────────────────────────────────────────────────────
// Org 18 is the CJ fixture org: free tier → 200¢ daily ceiling. 250¢ of
// rolling-24h telemetry is over the org ceiling and under the platform
// floor (1500¢), so the ORG refusal is the one that fires — the exact
// shape of the 2026-12-10 recurrence (203.9¢ measured).

const ORG = 18;
let spendCents = 250;

function rowsFor(table: any) {
  if (table?.__t === "overrides") return []; // no founder override row
  if (table?.__t === "organizations") return [{ subscriptionTier: "free" }];
  return [{ sum: String(spendCents) }]; // telemetry sums
}

function chainFor(table: any) {
  const rows = rowsFor(table);
  const result: any = Promise.resolve(rows);
  result.limit = () => Promise.resolve(rows);
  return {
    where: () => result,
  };
}

// ── Env control ────────────────────────────────────────────────────────────

const TOKEN = "unit-test-e2e-token-0123456789abcdef";
const saved = {
  token: process.env.E2E_TEST_AUTH_TOKEN,
  flag: process.env.E2E_TEST_AUTH,
  app: process.env.FLY_APP_NAME,
  bypass: process.env.AI_COST_CEILING_BYPASS,
  platform: process.env.AI_PLATFORM_DAILY_CEILING_CENTS,
};

beforeEach(() => {
  vi.clearAllMocks();
  spendCents = 250;
  mockSelect.mockImplementation(() => ({ from: (table: any) => chainFor(table) }));
  delete process.env.E2E_TEST_AUTH;
  delete process.env.E2E_TEST_AUTH_TOKEN;
  delete process.env.AI_COST_CEILING_BYPASS;
  delete process.env.AI_PLATFORM_DAILY_CEILING_CENTS;
  // The token path serves staging: name the app it actually runs on.
  process.env.FLY_APP_NAME = "acreos-staging";
});

afterEach(() => {
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restore("E2E_TEST_AUTH_TOKEN", saved.token);
  restore("E2E_TEST_AUTH", saved.flag);
  restore("FLY_APP_NAME", saved.app);
  restore("AI_COST_CEILING_BYPASS", saved.bypass);
  restore("AI_PLATFORM_DAILY_CEILING_CENTS", saved.platform);
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe("assertWithinAiCostCeiling — E2E exemption", () => {
  it("(a) E2E-identified traffic passes above the ceiling — the ceiling machinery is not even consulted", async () => {
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: true }),
    ).resolves.toBeUndefined();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("(b) non-E2E traffic at the same spend is refused exactly as before", async () => {
    const err = await assertWithinAiCostCeiling(ORG).catch((e) => e);
    expect(err).toBeInstanceOf(AiCostCeilingExceededError);
    expect(err).toMatchObject({
      code: "AI_COST_CEILING_EXCEEDED",
      orgId: ORG,
      windowKey: "daily",
      currentCents: 250,
      ceilingCents: 200, // free-tier daily default
    });
  });

  it("(b) empty opts and failClosed opts refuse the same way — only the flag exempts", async () => {
    await expect(assertWithinAiCostCeiling(ORG, {})).rejects.toBeInstanceOf(
      AiCostCeilingExceededError,
    );
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: false }),
    ).rejects.toBeInstanceOf(AiCostCeilingExceededError);
  });

  it("(b) under the ceiling, non-E2E traffic passes (the refusal above is the ceiling, not the fixture)", async () => {
    spendCents = 150;
    await expect(assertWithinAiCostCeiling(ORG)).resolves.toBeUndefined();
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: true }),
    ).resolves.toBeUndefined();
  });
});

describe("the composition production would experience (real isE2eTestTraffic)", () => {
  const reqWithToken = { headers: { "x-e2e-auth-token": TOKEN } };

  it("(c) on staging, the valid token identifies the traffic and the ceiling passes it", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const identified = isE2eTestTraffic(reqWithToken);
    expect(identified).toBe(true);
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: identified }),
    ).resolves.toBeUndefined();
  });

  it("(c) on the production app, even a valid token with the secret set identifies nothing — and the ceiling refuses", async () => {
    process.env.FLY_APP_NAME = "acreos";
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const identified = isE2eTestTraffic(reqWithToken);
    expect(identified).toBe(false);
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: identified }),
    ).rejects.toBeInstanceOf(AiCostCeilingExceededError);
  });

  it("(c) with no secret configured (production), a presented token identifies nothing — and the ceiling refuses", async () => {
    delete process.env.FLY_APP_NAME;
    const identified = isE2eTestTraffic(reqWithToken);
    expect(identified).toBe(false);
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: identified }),
    ).rejects.toBeInstanceOf(AiCostCeilingExceededError);
  });

  it("(c) the blanket local flag on a Fly machine identifies nothing — and the ceiling refuses", async () => {
    process.env.E2E_TEST_AUTH = "1";
    const identified = isE2eTestTraffic({ headers: {} });
    expect(identified).toBe(false);
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: identified }),
    ).rejects.toBeInstanceOf(AiCostCeilingExceededError);
  });

  it("(c) a wrong token on staging identifies nothing — and the ceiling refuses", async () => {
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    const identified = isE2eTestTraffic({
      headers: { "x-e2e-auth-token": "unit-test-e2e-token-0123456789abcdeX" },
    });
    expect(identified).toBe(false);
    await expect(
      assertWithinAiCostCeiling(ORG, { e2eTestTraffic: identified }),
    ).rejects.toBeInstanceOf(AiCostCeilingExceededError);
  });
});

describe("the wiring (source pins)", () => {
  const root = path.resolve(__dirname, "../..");
  const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

  it("(d) the Pax seam skips the ceiling for the option, before any consultation", () => {
    const executive = read("server/ai/executive.ts");
    expect(executive).toContain("if (opts?.e2eTestTraffic) return model;");
    // Both entry points forward the turn's option into the seam.
    expect(executive.match(/e2eTestTraffic: options\.e2eTestTraffic/g)).toHaveLength(2);
  });

  it("(d) both routes thread their #1279 verdict into the Pax entry points", () => {
    const routes = read("server/routes-ai.ts");
    expect(routes.match(/e2eTestTraffic: e2eExempt/g)).toHaveLength(2);
  });

  it("(d) the ceiling itself carries the exemption at its head", () => {
    const ceiling = read("server/services/aiCostCeiling.ts");
    expect(ceiling).toContain("if (opts?.e2eTestTraffic) return;");
  });
});
