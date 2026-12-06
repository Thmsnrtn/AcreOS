/**
 * FD1 maturity gate — server-side enforcement (issue #1099; FF-02 / HYB-2 /
 * STR-2 / COM-2).
 *
 * The registry marks ten verticals `registry_only`: existing books keep
 * every surface, but the type is not offered to new signups. That rule used
 * to live only in the client — the three server write paths that set an
 * org's business type accepted all fifteen types for any org:
 *   - POST /api/onboarding/provision   (routes-organization.ts)
 *   - POST /api/onboarding/complete    (routes-onboarding.ts)
 *   - PUT  /api/me/persona             (routes-persona.ts)
 *
 * THE RULE pinned here (one shared guard,
 * server/services/businessTypeMaturityGuard.ts): a route refuses to WRITE
 * a registry_only type for an org whose stored type is not already that
 * exact type. Core/beta adoptions pass; an org already on the type
 * re-confirming it passes (grandfathered operation); unknown ids stay each
 * route's own validation problem, never a maturity refusal.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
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
    getLeads: vi.fn(async () => []),
    getProperties: vi.fn(async () => []),
    deleteLead: vi.fn(async () => undefined),
    deleteProperty: vi.fn(async () => undefined),
  };
  const seedSampleDataForOrg = vi.fn(async () => ({ seeded: true, counts: {} }));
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

const v = vi.hoisted(() => ({ org: { id: 5 } as any }));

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
    req.user = { id: "user-1", firstName: "Pat", lastName: "Owner", email: "pat@example.com" };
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
  return { ...actual, auditFromRequest: async () => undefined };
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

async function personaApp(userId: string) {
  const { default: router } = await import("../../server/routes-persona");
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { user: { id: string } }).user = { id: userId };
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
