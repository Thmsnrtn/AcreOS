/**
 * FD1 maturity gate — server-side enforcement (issue #1099; FF-02 / HYB-2 /
 * STR-2 / COM-2).
 *
 * The registry marks ten verticals `registry_only`: existing books keep
 * every surface, but the type is not offered to new signups. That rule used
 * to live only in the client — every server write path that sets an org's
 * business type accepted all fifteen types for any org:
 *   - POST /api/onboarding/provision   (routes-organization.ts)
 *   - POST /api/onboarding/complete    (routes-onboarding.ts)
 *   - PUT  /api/me/persona             (routes-persona.ts)
 *   - PUT  /api/onboarding/step        (routes-organization.ts)  ┐ PR #1121
 *   - POST /api/onboarding/complete-step (routes-organization.ts) │ audit D1:
 *   - PATCH /api/onboarding/progress   (routes-onboarding.ts)    │ merge paths
 *   - PATCH /api/organization          (routes-organization.ts)  ┘ (see below)
 *
 * THE RULE pinned here (one shared guard,
 * server/services/businessTypeMaturityGuard.ts): a route refuses to WRITE
 * a registry_only type for an org whose stored type is not already that
 * exact type. Core/beta adoptions pass; an org already on the type
 * re-confirming it passes (grandfathered operation); unknown ids stay each
 * route's own validation problem, never a maturity refusal.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";
import { organizations, teamMembers } from "@shared/schema";
import { evaluateBusinessTypeAdoption } from "../../server/services/businessTypeMaturityGuard";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ── The guard itself ────────────────────────────────────────────────────

describe("evaluateBusinessTypeAdoption — the shared FD1 rule", () => {
  it("allows a core or beta adoption from any current type", () => {
    expect(evaluateBusinessTypeAdoption(null, "land_flipper").allowed).toBe(true);
    expect(evaluateBusinessTypeAdoption(undefined, "tax_lien_deed").allowed).toBe(true);
    expect(evaluateBusinessTypeAdoption("fix_and_flip", "buy_and_hold").allowed).toBe(true);
  });

  it("refuses a registry_only adoption by an org not already on that type", () => {
    for (const id of ["fix_and_flip", "hybrid", "short_term_rental", "commercial", "subdivider"]) {
      const fresh = evaluateBusinessTypeAdoption(null, id);
      expect(fresh.allowed, id).toBe(false);
      const switching = evaluateBusinessTypeAdoption("land_flipper", id);
      expect(switching.allowed, id).toBe(false);
      if (!fresh.allowed) expect(fresh.message).toMatch(/registry-only/);
    }
  });

  it("allows an org already on the type to re-confirm it (grandfathered)", () => {
    expect(evaluateBusinessTypeAdoption("commercial", "commercial").allowed).toBe(true);
    expect(evaluateBusinessTypeAdoption("fix_and_flip", "fix_and_flip").allowed).toBe(true);
  });

  it("allows moving AWAY from a registry_only type to a launched one", () => {
    expect(evaluateBusinessTypeAdoption("hybrid", "land_flipper").allowed).toBe(true);
  });

  it("does not gate a request that names no type, and never re-labels an unknown id", () => {
    expect(evaluateBusinessTypeAdoption(null, undefined).allowed).toBe(true);
    expect(evaluateBusinessTypeAdoption(null, null).allowed).toBe(true);
    expect(evaluateBusinessTypeAdoption("land_flipper", "vacation_rental").allowed).toBe(true);
  });
});

// ── POST /api/onboarding/complete ───────────────────────────────────────

const c = vi.hoisted(() => {
  const state: { org: any } = { org: null };
  const storage = {
    getOrganization: vi.fn(async (_id: number) => state.org),
    updateOrganization: vi.fn(async (_id: number, updates: any) => {
      state.org = { ...state.org, ...updates };
      return state.org;
    }),
    createLead: vi.fn(async (d: any) => ({ id: 1, ...d })),
    createProperty: vi.fn(async (d: any) => ({ id: 1, ...d })),
    createDeal: vi.fn(async (d: any) => ({ id: 1, ...d })),
    createNote: vi.fn(async (d: any) => ({ id: 1, ...d })),
    createCampaign: vi.fn(async (d: any) => ({ id: 1, ...d })),
    getCampaigns: vi.fn(async (_orgId: number) => [] as Array<{ name: string }>),
    // Return Train composition cure (b): provisionTemplates (PR #1132) also
    // installs workflow templates via these two storage methods; the mock
    // predates that feature. Stubs mirror the campaign pair above.
    createWorkflow: vi.fn(async (d: any) => ({ id: 1, ...d })),
    getWorkflows: vi.fn(async (_orgId: number) => [] as Array<{ name: string }>),
    getLeads: vi.fn(async () => []),
    getProperties: vi.fn(async () => []),
    deleteLead: vi.fn(async () => undefined),
    deleteProperty: vi.fn(async () => undefined),
  };
  const seedSampleDataForOrg = vi.fn(
    async (_orgId: string, _businessType: string, _opts?: { userId?: string }) => ({
      seeded: true,
      counts: {},
    }),
  );
  return { state, storage, seedSampleDataForOrg };
});

vi.mock("../../server/storage", () => ({ storage: c.storage, db: {} }));
vi.mock("../../server/services/onboarding/sampleSeeder", () => ({
  seedSampleDataForOrg: c.seedSampleDataForOrg,
  clearSampleDataForOrg: vi.fn(async () => ({ cleared: {} })),
  // routes-organization's import graph (usageLimits → sampleFilters) reads
  // these two constants off the seeder module.
  SAMPLE_APN_PREFIX: "SAMPLE-",
  SAMPLE_LEAD_SOURCE: "sample_data",
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));

import onboardingRouter from "../../server/routes-onboarding";

function completeApp() {
  const a = express();
  a.use(express.json());
  a.use(
    "/api/onboarding",
    (req, _res, next) => {
      (req as any).user = { id: "user-1", email: "u@example.com", firstName: "Test" };
      (req as any).organization = c.state.org;
      (req as any).organizationId = c.state.org?.id;
      next();
    },
    onboardingRouter,
  );
  return a;
}

function freshOrg(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    name: "Test Org",
    onboardingCompleted: false,
    onboardingStep: 0,
    onboardingData: null,
    settings: {},
    ownerId: "user-1",
    ...overrides,
  };
}

describe("POST /api/onboarding/complete — registry_only cannot be completed into", () => {
  beforeEach(() => {
    c.state.org = freshOrg();
    vi.clearAllMocks();
  });

  it("(a) refuses a registry_only type for a fresh org, with a clear error and no writes", async () => {
    const res = await request(completeApp())
      .post("/api/onboarding/complete")
      .send({ businessType: "commercial", seedSampleData: false });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
    expect(c.state.org.onboardingCompleted).toBe(false);
    expect(c.seedSampleDataForOrg).not.toHaveBeenCalled();
  });

  it("(a) refuses SWITCHING an existing org into a registry_only type", async () => {
    c.state.org = freshOrg({ onboardingData: { businessType: "land_flipper" } });
    const res = await request(completeApp())
      .post("/api/onboarding/complete")
      .send({ businessType: "hybrid", seedSampleData: false });
    expect(res.status).toBe(422);
    expect(c.state.org.onboardingData?.businessType).toBe("land_flipper");
  });

  it("(b) a core type still completes fine", async () => {
    const res = await request(completeApp())
      .post("/api/onboarding/complete")
      .send({ businessType: "buy_and_hold", seedSampleData: false });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(c.state.org.onboardingData?.businessType).toBe("buy_and_hold");
    expect(c.state.org.onboardingCompleted).toBe(true);
  });

  it("(c) an org already on a registry_only type completes with its own type", async () => {
    c.state.org = freshOrg({ onboardingData: { businessType: "short_term_rental" } });
    const res = await request(completeApp())
      .post("/api/onboarding/complete")
      .send({ businessType: "short_term_rental", seedSampleData: false });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(c.state.org.onboardingData?.businessType).toBe("short_term_rental");
  });
});

// ── PUT /api/me/persona ─────────────────────────────────────────────────

const p = vi.hoisted(() => ({
  org: { onboardingData: { businessType: "land_flipper" }, ownerId: "u_owner" } as Record<string, unknown>,
  role: null as null | string,
  orgUpdates: [] as any[],
  userUpdates: 0,
}));

const v = vi.hoisted(() => ({
  org: { id: 5 } as any,
  user: null as null | { id: string; clerkUserId: string },
}));

vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => {
    req.organization = v.org;
    req.organizationId = v.org?.id;
    next();
  },
}));

// routes-organization's module-load surface (same mock set as
// teamInviteRoutes.test.ts, which loads the same registrar).
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: "user-1", firstName: "Pat", lastName: "Owner", email: "pat@example.com", ...(v.user ?? {}) };
    next();
  },
}));
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: true, limit: 100, retryAfterSeconds: 60 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));
vi.mock("../../server/services/teamInviteEmail", () => ({
  sendTeamInviteEmails: async () => [],
}));
vi.mock("../../server/utils/auditLog", async () => {
  const actual = await vi.importActual<Record<string, any>>("../../server/utils/auditLog");
  return { ...actual, auditFromRequest: async () => undefined, auditLog: async () => undefined };
});
vi.mock("../../server/utils/customerAudit", async () => {
  const actual = await vi.importActual<Record<string, any>>("../../server/utils/customerAudit");
  return { ...actual, customerAuditFromRequest: async () => undefined };
});

// Persona + provision both ride on server/db; the mock is keyed by table.
// (The provision suite below mocks this module too — one shared mock.)
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: (t: unknown) => ({
        where: () => ({
          limit: async () =>
            t === organizations ? [p.org] : t === teamMembers ? (p.role ? [{ role: p.role }] : []) : [],
        }),
      }),
    }),
    update: (t: unknown) => ({
      set: (v: unknown) => ({
        where: async () => {
          if (t === organizations) p.orgUpdates.push(v);
          else p.userUpdates++;
        },
      }),
    }),
  },
}));

async function personaApp(userId: string, clerkUserId?: string) {
  const { default: router } = await import("../../server/routes-persona");
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: { id: string; clerkUserId?: string } }).user = { id: userId, clerkUserId };
    next();
  });
  a.use("/api/me/persona", router);
  return a;
}

describe("PUT /api/me/persona — registry_only cannot be persona-switched into", () => {
  beforeEach(() => {
    p.org = { onboardingData: { businessType: "land_flipper" }, ownerId: "u_owner" };
    p.role = null;
    p.orgUpdates = [];
    p.userUpdates = 0;
  });

  it("(a) refuses an explicit registry_only businessType for a new adoption — nothing is written", async () => {
    const r = await request(await personaApp("u_owner"))
      .put("/api/me/persona")
      .send({ persona: "fix_flipper", businessType: "fix_and_flip" });
    expect(r.status).toBe(422);
    expect(r.body.message).toMatch(/registry-only/);
    expect(p.userUpdates).toBe(0);
    expect(p.orgUpdates).toEqual([]);
  });

  it("(a) a persona-only switch does not move the org into the persona's registry_only type", async () => {
    const r = await request(await personaApp("u_owner")).put("/api/me/persona").send({ persona: "fix_flipper" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ persona: "fix_flipper", organizationUpdated: false });
    expect(p.userUpdates).toBe(1);
    expect(p.orgUpdates).toEqual([]);
  });

  it("(b) an explicit core businessType still switches the org", async () => {
    const r = await request(await personaApp("u_owner"))
      .put("/api/me/persona")
      .send({ persona: "tax_delinquent", businessType: "tax_lien_deed" });
    expect(r.status).toBe(200);
    expect(r.body.organizationUpdated).toBe(true);
    expect(p.orgUpdates).toHaveLength(1);
    expect((p.orgUpdates[0].onboardingData as any).businessType).toBe("tax_lien_deed");
  });

  it("(c) an org already on a registry_only type re-confirms it, explicitly and by persona", async () => {
    p.org = { onboardingData: { businessType: "fix_and_flip" }, ownerId: "u_owner" };
    const explicit = await request(await personaApp("u_owner"))
      .put("/api/me/persona")
      .send({ persona: "fix_flipper", businessType: "fix_and_flip" });
    expect(explicit.status).toBe(200);
    expect(explicit.body.organizationUpdated).toBe(true);

    p.orgUpdates = [];
    const byPersona = await request(await personaApp("u_owner")).put("/api/me/persona").send({ persona: "fix_flipper" });
    expect(byPersona.status).toBe(200);
    expect(byPersona.body.organizationUpdated).toBe(true);
  });
});

describe("PUT /api/me/persona — staging walk-org exception (founder decision 2026-12-07 #2)", () => {
  const TOKEN = "unit-test-staging-walk-token-not-a-secret";
  const saved = { fly: process.env.FLY_APP_NAME, token: process.env.E2E_TEST_AUTH_TOKEN };
  const WALK_ID = "e2e_persona_walk_fix_and_flip_20261207_abc123";

  beforeEach(() => {
    p.org = { onboardingData: {}, ownerId: "u_owner", onboardingCompleted: false };
    p.role = null;
    p.orgUpdates = [];
    p.userUpdates = 0;
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
  });
  afterEach(() => {
    if (saved.fly === undefined) delete process.env.FLY_APP_NAME;
    else process.env.FLY_APP_NAME = saved.fly;
    if (saved.token === undefined) delete process.env.E2E_TEST_AUTH_TOKEN;
    else process.env.E2E_TEST_AUTH_TOKEN = saved.token;
  });

  it("a fresh staging walk org's explicit registry_only type moves the org (not silently reverted by the persona fallback)", async () => {
    process.env.FLY_APP_NAME = "acreos-staging";
    const r = await request(await personaApp("u_owner", WALK_ID))
      .put("/api/me/persona")
      .set({ "x-e2e-auth-token": TOKEN, cookie: "__session=e2e-persona-walk_fix_and_flip_20261207_abc123" })
      .send({ persona: "fix_flipper", businessType: "fix_and_flip" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ organizationUpdated: true });
    expect(p.orgUpdates.length).toBeGreaterThan(0);
  });

  it("the same walk request in production is refused 422 — nothing written", async () => {
    process.env.FLY_APP_NAME = "acreos";
    const r = await request(await personaApp("u_owner", WALK_ID))
      .put("/api/me/persona")
      .set({ "x-e2e-auth-token": TOKEN, cookie: "__session=e2e-persona-walk_fix_and_flip_20261207_abc123" })
      .send({ persona: "fix_flipper", businessType: "fix_and_flip" });
    expect(r.status).toBe(422);
    expect(p.userUpdates).toBe(0);
    expect(p.orgUpdates).toEqual([]);
  });
});

// ── POST /api/onboarding/provision ──────────────────────────────────────

async function provisionApp() {
  const { registerOrganizationRoutes } = await import("../../server/routes-organization");
  const a = express();
  a.use(express.json());
  registerOrganizationRoutes(a);
  return a;
}

describe("POST /api/onboarding/provision — registry_only cannot be provisioned into", () => {
  beforeEach(() => {
    const org = {
      id: 42,
      name: "Test Org",
      onboardingCompleted: false,
      onboardingStep: 0,
      onboardingData: null as any,
      settings: {},
      ownerId: "user-1",
    };
    v.org = org;
    c.state.org = org;
    vi.clearAllMocks();
  });

  it("(a) refuses a registry_only type for a fresh org — no templates, no type written", async () => {
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .send({ businessType: "fix_and_flip" });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(c.storage.createCampaign).not.toHaveBeenCalled();
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });

  it("(b) a core type still provisions fine", async () => {
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .send({ businessType: "land_flipper" });
    expect(res.status).toBe(200);
    expect(res.body.organizationUpdated).toBe(true);
    expect(c.state.org.onboardingData?.businessType).toBe("land_flipper");
    expect(c.storage.createCampaign).toHaveBeenCalled();
  });

  it("(c) an org already on a registry_only type can re-provision its own type", async () => {
    const org = { ...v.org, onboardingData: { businessType: "commercial" } };
    v.org = org;
    c.state.org = org;
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .send({ businessType: "commercial" });
    expect(res.status).toBe(200);
    expect(res.body.organizationUpdated).toBe(true);
    expect(c.state.org.onboardingData?.businessType).toBe("commercial");
  });
});

// ── Founder decision 2026-12-07 #2: the staging walk-org exception ──────
//
// The route the staging journey driver calls (tests/journey/drivers/
// staging.ts → POST /api/onboarding/provision), driven with the walk's own
// signals: the staging token header, the persona cookie, the persona user
// owning a fresh org. The predicate's case table lives in
// fd1StagingWalkException.test.ts; these prove the route consumes it.

describe("POST /api/onboarding/provision — staging walk-org exception (founder decision 2026-12-07 #2)", () => {
  const TOKEN = "unit-test-staging-walk-token-not-a-secret";
  const saved = { fly: process.env.FLY_APP_NAME, token: process.env.E2E_TEST_AUTH_TOKEN };
  const walkHeaders = {
    "x-e2e-auth-token": TOKEN,
    cookie: "__session=e2e-persona-walk_commercial_20261207_abc123",
  };

  beforeEach(() => {
    const org = {
      id: 42,
      name: "Walk Org",
      onboardingCompleted: false,
      onboardingStep: 0,
      onboardingData: null as any,
      settings: {},
      ownerId: "user-1",
    };
    v.org = org;
    c.state.org = org;
    v.user = { id: "user-1", clerkUserId: "e2e_persona_walk_commercial_20261207_abc123" };
    process.env.E2E_TEST_AUTH_TOKEN = TOKEN;
    vi.clearAllMocks();
  });
  afterEach(() => {
    v.user = null;
    if (saved.fly === undefined) delete process.env.FLY_APP_NAME;
    else process.env.FLY_APP_NAME = saved.fly;
    if (saved.token === undefined) delete process.env.E2E_TEST_AUTH_TOKEN;
    else process.env.E2E_TEST_AUTH_TOKEN = saved.token;
  });

  it("a fresh staging walk org provisions a registry_only type", async () => {
    process.env.FLY_APP_NAME = "acreos-staging";
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .set(walkHeaders)
      .send({ businessType: "commercial" });
    expect(res.status).toBe(200);
    expect(res.body.organizationUpdated).toBe(true);
    expect(c.state.org.onboardingData?.businessType).toBe("commercial");
  });

  it("the same walk request in production is refused — nothing written", async () => {
    process.env.FLY_APP_NAME = "acreos";
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .set(walkHeaders)
      .send({ businessType: "commercial" });
    expect(res.status).toBe(422);
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
    expect(c.storage.createCampaign).not.toHaveBeenCalled();
  });

  it("a real signup on staging is refused — nothing written", async () => {
    process.env.FLY_APP_NAME = "acreos-staging";
    v.user = { id: "user-1", clerkUserId: "user_2abcRealClerkId" };
    const res = await request(await provisionApp())
      .post("/api/onboarding/provision")
      .set({ cookie: "__session=eyJhbGciOi.fake.jwt" })
      .send({ businessType: "commercial" });
    expect(res.status).toBe(422);
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });
});

// ── The D1 delta: the merge/replace paths a type can ride in on ─────────
//
// PR #1121's Tier A audit (D1): the three placements above were sound, but
// four more paths write organizations.onboardingData.businessType ungated,
// and the bypass composed end-to-end — set the type through a step payload,
// then POST /complete naming no type and it seeds sample data for the
// STORED registry_only type. The same guard now stands at each merge point.
// Each path is held to the same (a)/(b)/(c) standard: (a) a fresh
// registry_only adoption is refused 422 and stores nothing, (b) core-type
// changes and non-type updates still save, (c) an org already on the type
// re-confirming it still saves.

/** One org object shared by the getOrCreateOrg mock (v.org) and storage (c.state.org). */
function setSharedOrg(overrides: Record<string, unknown> = {}) {
  const org = {
    id: 42,
    name: "Test Org",
    onboardingCompleted: false,
    onboardingStep: 0,
    onboardingData: null as any,
    settings: {},
    ownerId: "user-1",
    ...overrides,
  };
  v.org = org;
  c.state.org = org;
  return org;
}

describe("PUT /api/onboarding/step + POST /api/onboarding/complete-step — a step payload carrying a type is a type write", () => {
  beforeEach(() => {
    setSharedOrg();
    vi.clearAllMocks();
  });

  it("(a) PUT /step refuses a registry_only type in step data — 422, nothing stored", async () => {
    const res = await request(await provisionApp())
      .put("/api/onboarding/step")
      .send({ step: 0, data: { businessType: "fix_and_flip", orgName: "Acme" } });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(c.storage.updateOrganization).not.toHaveBeenCalled();
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });

  it("(a) POST /complete-step refuses a registry_only type in step data — 422, nothing stored", async () => {
    const res = await request(await provisionApp())
      .post("/api/onboarding/complete-step")
      .send({ stepId: 0, data: { businessType: "hybrid" } });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(c.storage.updateOrganization).not.toHaveBeenCalled();
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });

  it("(a) both step routes refuse SWITCHING an existing org into a registry_only type", async () => {
    setSharedOrg({ onboardingData: { businessType: "land_flipper" } });
    const put = await request(await provisionApp())
      .put("/api/onboarding/step")
      .send({ step: 0, data: { businessType: "commercial" } });
    expect(put.status).toBe(422);
    const post = await request(await provisionApp())
      .post("/api/onboarding/complete-step")
      .send({ stepId: 0, data: { businessType: "commercial" } });
    expect(post.status).toBe(422);
    expect(c.state.org.onboardingData?.businessType).toBe("land_flipper");
  });

  it("(b) a core type in step data still saves, on both step routes", async () => {
    const put = await request(await provisionApp())
      .put("/api/onboarding/step")
      .send({ step: 0, data: { businessType: "land_flipper" } });
    expect(put.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("land_flipper");

    setSharedOrg();
    const post = await request(await provisionApp())
      .post("/api/onboarding/complete-step")
      .send({ stepId: 1, data: { businessType: "buy_and_hold" } });
    expect(post.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("buy_and_hold");
  });

  it("(b) step data naming no type still saves its other fields", async () => {
    const res = await request(await provisionApp())
      .put("/api/onboarding/step")
      .send({ step: 1, data: { importSource: "csv" } });
    expect(res.status).toBe(200);
    expect(c.state.org.onboardingData?.importSource).toBe("csv");
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });

  it("(c) an org already on a registry_only type re-confirms it through step data", async () => {
    setSharedOrg({ onboardingData: { businessType: "commercial" } });
    const put = await request(await provisionApp())
      .put("/api/onboarding/step")
      .send({ step: 0, data: { businessType: "commercial" } });
    expect(put.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("commercial");

    const post = await request(await provisionApp())
      .post("/api/onboarding/complete-step")
      .send({ stepId: 0, data: { businessType: "commercial" } });
    expect(post.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("commercial");
  });
});

describe("PATCH /api/onboarding/progress — a mover's spread payload carrying a type is a type write", () => {
  beforeEach(() => {
    c.state.org = freshOrg();
    p.orgUpdates = [];
    p.userUpdates = 0;
    vi.clearAllMocks();
  });

  it("(a) refuses a registry_only type in the progress payload — 422, no update written", async () => {
    const res = await request(completeApp())
      .patch("/api/onboarding/progress")
      .send({ step: 1, businessType: "hybrid", importSource: "csv" });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(p.orgUpdates).toEqual([]);
  });

  it("(b) a core type in the progress payload still saves", async () => {
    const res = await request(completeApp())
      .patch("/api/onboarding/progress")
      .send({ step: 1, businessType: "buy_and_hold" });
    expect(res.status).toBe(200);
    expect(res.body.saved).toBe(true);
    expect(p.orgUpdates).toHaveLength(1);
    expect((p.orgUpdates[0].onboardingData as any).businessType).toBe("buy_and_hold");
  });

  it("(b) a progress payload naming no type still saves its other fields", async () => {
    const res = await request(completeApp())
      .patch("/api/onboarding/progress")
      .send({ step: 2, importSource: "csv" });
    expect(res.status).toBe(200);
    expect(p.orgUpdates).toHaveLength(1);
    expect((p.orgUpdates[0].onboardingData as any).importSource).toBe("csv");
    expect((p.orgUpdates[0].onboardingData as any).businessType).toBeUndefined();
  });

  it("(c) an org already on a registry_only type re-confirms it through progress", async () => {
    c.state.org = freshOrg({ onboardingData: { businessType: "subdivider" } });
    const res = await request(completeApp())
      .patch("/api/onboarding/progress")
      .send({ step: 1, businessType: "subdivider" });
    expect(res.status).toBe(200);
    expect(p.orgUpdates).toHaveLength(1);
    expect((p.orgUpdates[0].onboardingData as any).businessType).toBe("subdivider");
  });
});

describe("PATCH /api/organization — a free-record onboardingData carrying a type is a type write", () => {
  beforeEach(() => {
    setSharedOrg();
    vi.clearAllMocks();
  });

  it("(a) refuses a registry_only type inside onboardingData — 422, nothing stored", async () => {
    const res = await request(await provisionApp())
      .patch("/api/organization")
      .send({ onboardingData: { businessType: "commercial", favoriteColor: "blue" } });
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/registry-only/);
    expect(c.storage.updateOrganization).not.toHaveBeenCalled();
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();
  });

  it("(a) refuses SWITCHING an existing org into a registry_only type via onboardingData", async () => {
    setSharedOrg({ onboardingData: { businessType: "land_flipper" } });
    const res = await request(await provisionApp())
      .patch("/api/organization")
      .send({ onboardingData: { businessType: "short_term_rental" } });
    expect(res.status).toBe(422);
    expect(c.storage.updateOrganization).not.toHaveBeenCalled();
    expect(c.state.org.onboardingData?.businessType).toBe("land_flipper");
  });

  it("(b) a core type inside onboardingData still saves", async () => {
    const res = await request(await provisionApp())
      .patch("/api/organization")
      .send({ onboardingData: { businessType: "tax_lien_deed" } });
    expect(res.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("tax_lien_deed");
  });

  it("(b) an onboardingData payload naming no type still saves, and so do other fields", async () => {
    const blob = await request(await provisionApp())
      .patch("/api/organization")
      .send({ onboardingData: { favoriteColor: "blue" } });
    expect(blob.status).toBe(200);
    expect(c.state.org.onboardingData?.favoriteColor).toBe("blue");
    expect(c.state.org.onboardingData?.businessType).toBeUndefined();

    const renamed = await request(await provisionApp())
      .patch("/api/organization")
      .send({ name: "Renamed Co" });
    expect(renamed.status).toBe(200);
    expect(c.state.org.name).toBe("Renamed Co");
  });

  it("(c) an org already on a registry_only type re-confirms it via onboardingData", async () => {
    setSharedOrg({ onboardingData: { businessType: "commercial" } });
    const res = await request(await provisionApp())
      .patch("/api/organization")
      .send({ onboardingData: { businessType: "commercial", favoriteColor: "blue" } });
    expect(res.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).toBe("commercial");
    expect(c.state.org.onboardingData?.favoriteColor).toBe("blue");
  });
});

describe("the D1 bypass, composed end-to-end", () => {
  beforeEach(() => {
    setSharedOrg();
    p.orgUpdates = [];
    vi.clearAllMocks();
  });

  it("side-path set attempts are refused, and a later /complete naming no type never seeds the registry_only type", async () => {
    const orgApp = await provisionApp();

    const stepAttempt = await request(orgApp)
      .put("/api/onboarding/step")
      .send({ step: 0, data: { businessType: "fix_and_flip" } });
    expect(stepAttempt.status).toBe(422);

    const progressAttempt = await request(completeApp())
      .patch("/api/onboarding/progress")
      .send({ step: 1, businessType: "fix_and_flip" });
    expect(progressAttempt.status).toBe(422);

    // The bypass's second half: complete onboarding naming NO type. Before
    // the cure this seeded for whatever type the side path had stored.
    const done = await request(completeApp()).post("/api/onboarding/complete").send({});
    expect(done.status).toBe(200);
    expect(c.state.org.onboardingData?.businessType).not.toBe("fix_and_flip");
    expect(c.seedSampleDataForOrg).toHaveBeenCalledTimes(1);
    // Seeded for the fallback type — never for the refused registry_only one.
    expect(c.seedSampleDataForOrg.mock.calls[0][1]).toBe("land_flipper");
  });
});
