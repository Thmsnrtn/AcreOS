/**
 * FD1 staging walk-org exception (founder decision 2026-12-07 #2,
 * docs/company/founder-decisions-2026-12-07-bar.md):
 *
 *   "The FD1 adoption guard gets one narrow exception: a fresh dedicated walk
 *    org on staging may adopt a registry_only type. The exception must be
 *    impossible in production by construction, falsified by test, and
 *    invisible to real signups."
 *
 * The cases below pin each half of that sentence against the real guard
 * (server/services/businessTypeMaturityGuard.ts) and the real environment
 * predicate (server/utils/deployEnvironment.ts). The environment and the
 * staging token are set per case and restored after — nothing is mocked
 * except the logger and the audit write, which are observed.
 *
 *   - production (FLY_APP_NAME="acreos") refuses, even with every walk signal;
 *   - unset FLY_APP_NAME refuses (fail closed), and so does any other app;
 *   - a staging walk org (token + persona identity from this request's
 *     cookie + owner + not yet onboarded) is allowed, and leaves a trace;
 *   - a real signup on staging (a Clerk `user_…` id, no token) is refused;
 *   - every walk condition is individually load-bearing;
 *   - the grandfather clause and core adoptions are unchanged.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const spies = vi.hoisted(() => ({
  warn: vi.fn(),
  auditLog: vi.fn(async (_input: unknown) => undefined),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: spies.warn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/auditLog", () => ({ auditLog: spies.auditLog }));

import {
  evaluateBusinessTypeAdoption,
  evaluateBusinessTypeAdoptionForRequest,
  type AdoptionOrg,
  type AdoptionRequest,
} from "../../server/services/businessTypeMaturityGuard";
import { isProductionApp, isStagingApp } from "../../server/utils/deployEnvironment";
import { personaCookieValue, personaTestUserId } from "../../server/auth/testAuth";

const TOKEN = "unit-test-staging-walk-token-not-a-secret";
/** The audit action the exception writes (a permanent, grep-able name). */
const STAGING_WALK_EXCEPTION_ACTION = "org.registry_only_staging_walk_adoption";
const REGISTRY_ONLY = "fix_and_flip";
const SLUG = "walk_fix_and_flip_20261207_abc123";

function walkRequest(overrides: Partial<AdoptionRequest> = {}): AdoptionRequest {
  return {
    headers: {
      "x-e2e-auth-token": TOKEN,
      cookie: `__session=${personaCookieValue(SLUG)}; csrf_token=abc`,
    },
    user: { id: "walk-user-uuid", clerkUserId: personaTestUserId(SLUG) },
    ...overrides,
  };
}

function walkOrg(overrides: Partial<AdoptionOrg> = {}): AdoptionOrg {
  return { id: 77, ownerId: "walk-user-uuid", onboardingCompleted: false, ...overrides };
}

/** A real Clerk signup: `user_…` id, no staging token, its own cookie. */
function realSignupRequest(): AdoptionRequest {
  return {
    headers: { cookie: "__session=eyJhbGciOi.fake.jwt" },
    user: { id: "real-user-uuid", clerkUserId: "user_2abcRealClerkId" },
  };
}
const realSignupOrg: AdoptionOrg = { id: 78, ownerId: "real-user-uuid", onboardingCompleted: false };

/**
 * Whether the exception lifts a fresh registry_only adoption for this
 * request/org. The bare rule refuses (null → registry_only), so `allowed`
 * here is exactly "the walk-org exception applied".
 */
async function isStagingWalkOrg(req: AdoptionRequest, org: AdoptionOrg): Promise<boolean> {
  return (await evaluateBusinessTypeAdoptionForRequest(req, org, null, REGISTRY_ONLY, "test")).allowed;
}

const saved = {
  FLY_APP_NAME: process.env.FLY_APP_NAME,
  E2E_TEST_AUTH_TOKEN: process.env.E2E_TEST_AUTH_TOKEN,
};

/** `token: null` unsets the staging token; omitting it sets the test token. */
function setEnv(flyApp: string | undefined, token: string | null | undefined = TOKEN) {
  if (flyApp === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = flyApp;
  if (token === undefined || token === null) delete process.env.E2E_TEST_AUTH_TOKEN;
  else process.env.E2E_TEST_AUTH_TOKEN = token;
}

beforeEach(() => {
  spies.warn.mockClear();
  spies.auditLog.mockClear();
});
afterEach(() => {
  setEnv(saved.FLY_APP_NAME, saved.E2E_TEST_AUTH_TOKEN);
});

describe("deployEnvironment — positive identification, fail closed", () => {
  it("production is exactly 'acreos' and is never staging", () => {
    expect(isProductionApp({ FLY_APP_NAME: "acreos" })).toBe(true);
    expect(isStagingApp({ FLY_APP_NAME: "acreos" })).toBe(false);
  });
  it("staging is exactly 'acreos-staging'", () => {
    expect(isStagingApp({ FLY_APP_NAME: "acreos-staging" })).toBe(true);
    expect(isProductionApp({ FLY_APP_NAME: "acreos-staging" })).toBe(false);
  });
  it("unset, empty or unknown is neither", () => {
    for (const env of [{}, { FLY_APP_NAME: "" }, { FLY_APP_NAME: "acreos-staging-2" }, { FLY_APP_NAME: "ACREOS-STAGING" }]) {
      expect(isStagingApp(env)).toBe(false);
      expect(isProductionApp(env)).toBe(false);
    }
  });
});

describe("FD1 staging walk-org exception — the environment half", () => {
  it("production refuses, even with every walk signal present", async () => {
    setEnv("acreos");
    expect(await isStagingWalkOrg(walkRequest(), walkOrg())).toBe(false);
    const v = await evaluateBusinessTypeAdoptionForRequest(walkRequest(), walkOrg(), null, REGISTRY_ONLY, "test");
    expect(v.allowed).toBe(false);
    expect(spies.auditLog).not.toHaveBeenCalled();
  });

  it("an unset FLY_APP_NAME refuses (fail closed)", async () => {
    setEnv(undefined);
    const v = await evaluateBusinessTypeAdoptionForRequest(walkRequest(), walkOrg(), null, REGISTRY_ONLY, "test");
    expect(v.allowed).toBe(false);
  });

  it("any other app name refuses", async () => {
    for (const app of ["", "acreos-dev", "acreos-staging-old", "staging"]) {
      setEnv(app);
      const v = await evaluateBusinessTypeAdoptionForRequest(walkRequest(), walkOrg(), null, REGISTRY_ONLY, "test");
      expect(v.allowed, app).toBe(false);
    }
  });
});

describe("FD1 staging walk-org exception — the walk-org half", () => {
  it("a fresh dedicated staging walk org may adopt a registry_only type, and it is recorded", async () => {
    setEnv("acreos-staging");
    const v = await evaluateBusinessTypeAdoptionForRequest(
      walkRequest(),
      walkOrg(),
      null,
      REGISTRY_ONLY,
      "POST /api/onboarding/provision",
    );
    expect(v.allowed).toBe(true);
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.warn.mock.calls[0][1]).toMatchObject({
      organizationId: 77,
      businessType: REGISTRY_ONLY,
      route: "POST /api/onboarding/provision",
    });
    expect(spies.auditLog).toHaveBeenCalledTimes(1);
    expect(spies.auditLog.mock.calls[0][0]).toMatchObject({
      action: STAGING_WALK_EXCEPTION_ACTION,
      target: { type: "organization", id: 77 },
      metadata: { organizationId: 77, businessType: REGISTRY_ONLY },
    });
  });

  it("a real signup on staging is refused — and leaves no exception trace", async () => {
    setEnv("acreos-staging");
    expect(await isStagingWalkOrg(realSignupRequest(), realSignupOrg)).toBe(false);
    const v = await evaluateBusinessTypeAdoptionForRequest(realSignupRequest(), realSignupOrg, null, REGISTRY_ONLY, "test");
    expect(v.allowed).toBe(false);
    if (!v.allowed) expect(v.message).toMatch(/registry-only/);
    expect(spies.warn).not.toHaveBeenCalled();
    expect(spies.auditLog).not.toHaveBeenCalled();
  });

  it("a real signup on staging that somehow carries the token is still refused (not a persona identity)", async () => {
    setEnv("acreos-staging");
    const req = { ...realSignupRequest(), headers: { ...realSignupRequest().headers, "x-e2e-auth-token": TOKEN } };
    expect(await isStagingWalkOrg(req, realSignupOrg)).toBe(false);
  });

  it("each walk condition is load-bearing", async () => {
    setEnv("acreos-staging");
    expect(await isStagingWalkOrg(walkRequest(), walkOrg())).toBe(true);
    // (a) no token / a wrong token / the token not configured on this app
    expect(await isStagingWalkOrg(walkRequest({ headers: { cookie: walkRequest().headers.cookie } }), walkOrg())).toBe(false);
    expect(
      await isStagingWalkOrg(walkRequest({ headers: { ...walkRequest().headers, "x-e2e-auth-token": "wrong" } }), walkOrg()),
    ).toBe(false);
    setEnv("acreos-staging", null);
    expect(await isStagingWalkOrg(walkRequest(), walkOrg())).toBe(false);
    setEnv("acreos-staging");
    // (b) not a persona identity, or not the one this request's cookie names
    expect(await isStagingWalkOrg(walkRequest({ user: { id: "walk-user-uuid", clerkUserId: "e2e_test_user" } }), walkOrg())).toBe(false);
    expect(
      await isStagingWalkOrg(
        walkRequest({ headers: { "x-e2e-auth-token": TOKEN, cookie: `__session=${personaCookieValue("someone_else")}` } }),
        walkOrg(),
      ),
    ).toBe(false);
    // (b) a consistent but SHARED test identity (the default customer user,
    // the founder test user) is not a dedicated persona walk identity
    expect(
      await isStagingWalkOrg(
        walkRequest({ headers: { "x-e2e-auth-token": TOKEN, cookie: "__session=e2e" }, user: { id: "walk-user-uuid", clerkUserId: "e2e_test_user" } }),
        walkOrg(),
      ),
    ).toBe(false);
    expect(
      await isStagingWalkOrg(
        walkRequest({ headers: { "x-e2e-auth-token": TOKEN, cookie: "__session=e2e-founder" }, user: { id: "walk-user-uuid", clerkUserId: "e2e_founder_user" } }),
        walkOrg(),
      ),
    ).toBe(false);
    // (c) the persona does not own the org
    expect(await isStagingWalkOrg(walkRequest(), walkOrg({ ownerId: "another-user" }))).toBe(false);
    // (d) the org already completed onboarding — not fresh
    expect(await isStagingWalkOrg(walkRequest(), walkOrg({ onboardingCompleted: true }))).toBe(false);
  });
});

describe("FD1 — nothing else changes", () => {
  it("the grandfather clause is unchanged: an org on the type re-confirms it, in every environment", async () => {
    for (const app of [undefined, "acreos", "acreos-staging"]) {
      setEnv(app);
      expect(evaluateBusinessTypeAdoption(REGISTRY_ONLY, REGISTRY_ONLY).allowed).toBe(true);
      const v = await evaluateBusinessTypeAdoptionForRequest(realSignupRequest(), realSignupOrg, REGISTRY_ONLY, REGISTRY_ONLY, "test");
      expect(v.allowed).toBe(true);
    }
    expect(spies.auditLog).not.toHaveBeenCalled();
  });

  it("core adoptions and type-less requests pass without touching the exception", async () => {
    setEnv("acreos");
    expect((await evaluateBusinessTypeAdoptionForRequest(realSignupRequest(), realSignupOrg, null, "land_flipper", "t")).allowed).toBe(true);
    expect((await evaluateBusinessTypeAdoptionForRequest(realSignupRequest(), realSignupOrg, null, undefined, "t")).allowed).toBe(true);
    expect(spies.auditLog).not.toHaveBeenCalled();
  });

  it("the bare rule still refuses a fresh registry_only adoption", () => {
    setEnv("acreos-staging");
    expect(evaluateBusinessTypeAdoption(null, REGISTRY_ONLY).allowed).toBe(false);
  });
});

describe("personaTestUserId — the slug trim the walk-org check depends on", () => {
  /** The previous implementation, kept here as the reference behaviour. */
  function referenceId(slug: string): string {
    const clean = slug.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return clean ? `e2e_persona_${clean}` : "e2e_test_user";
  }

  it("matches the previous behaviour on edge cases", () => {
    const inputs = [
      "walk_fix_and_flip_20261207_abc123",
      "__a__", "_", "", "___", "-x-", "A B C", "  ", "a", "_a", "a_", "x!!y??", "ÜnïCödé", "a__b",
    ];
    for (const input of inputs) expect(personaTestUserId(input), JSON.stringify(input)).toBe(referenceId(input));
  });

  it("stays linear on a long run of separators", () => {
    const hostile = "_".repeat(200_000) + "!";
    const started = performance.now();
    expect(personaTestUserId(hostile)).toBe("e2e_test_user");
    expect(performance.now() - started).toBeLessThan(500);
  });
});
