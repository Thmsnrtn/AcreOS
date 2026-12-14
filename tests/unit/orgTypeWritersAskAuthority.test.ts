/**
 * DEFECT-0237, audit of 224a5c0 — what the ORGANIZATION is (business type,
 * note role, investor type, name) moves only for its owner or an owner/admin
 * member. The rule was installed on `PUT /api/me/persona` alone while four
 * onboarding writers (/complete, /progress, /step, /complete-step, /provision)
 * let any member rewrite it.
 *
 * The population is every write route under /api/onboarding plus the persona
 * route, enumerated from the source: each must ask `mayChangeOrganizationType`
 * or be listed below with the reason it cannot write an org-level key. A new
 * onboarding write route that does neither is the thing that fails.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import request from "supertest";
import { organizations, teamMembers } from "@shared/schema";
import { stripComments } from "../helpers/stripComments";

const read = (f: string) => stripComments(readFileSync(resolve(__dirname, "../..", f), "utf8"));

/** Routes that accept no org-level key — each checked by hand, with why. */
const NO_ORG_LEVEL_KEYS: Record<string, string> = {
  "POST /api/onboarding/skip": "writes only skipped/skippedAt and marks complete",
  "POST /api/onboarding/step-entered": "telemetry only",
  "POST /api/onboarding/path-selected": "telemetry only",
  "POST /api/onboarding/tips": "reads tips; writes nothing",
  "POST /api/onboarding/reset": "resetOnboarding preserves businessType/noteRole (routes-onboarding.test.ts)",
  "POST /api/onboarding/sample-data": "seeds from the stored type; takes no body",
};

function units(): Array<{ key: string; body: string }> {
  const out: Array<{ key: string; body: string }> = [];
  const onboarding = read("server/routes-onboarding.ts");
  const regs = [...onboarding.matchAll(/router\.(post|put|patch|delete)\(\s*"([^"]+)"/g)];
  regs.forEach((m, i) => {
    const end = regs[i + 1]?.index ?? onboarding.length;
    out.push({ key: `${m[1].toUpperCase()} /api/onboarding${m[2]}`, body: onboarding.slice(m.index ?? 0, end) });
  });
  const org = read("server/routes-organization.ts");
  const orgRegs = [...org.matchAll(/api\.(post|put|patch|delete)\(\s*"(\/api\/onboarding[^"]*)"/g)];
  orgRegs.forEach((m) => {
    const start = m.index ?? 0;
    const next = org.slice(start + 10).search(/\n\s*api\.(get|post|put|patch|delete)\(/);
    out.push({ key: `${m[1].toUpperCase()} ${m[2]}`, body: org.slice(start, next < 0 ? org.length : start + 10 + next) });
  });
  const persona = read("server/routes-persona.ts");
  const p = persona.match(/router\.put\(\s*"\/"[\s\S]*/);
  if (p) out.push({ key: "PUT /api/me/persona", body: p[0] });
  return out;
}

describe("every writer of what the organization is asks who may change it", () => {
  it("each onboarding/persona write route asks mayChangeOrganizationType, or is listed with its reason", () => {
    const all = units().filter((u) => !u.key.startsWith("DELETE"));
    // Vacuity: /complete, /skip, /step-entered, /path-selected, /progress,
    // /step, /complete-step, /provision, /tips, /reset, /sample-data, persona.
    expect(all.length).toBeGreaterThanOrEqual(12);
    const unasked = all
      .filter((u) => !(u.key in NO_ORG_LEVEL_KEYS))
      .filter((u) => !/mayChangeOrganizationType\(/.test(u.body))
      .map((u) => u.key);
    expect(unasked, unasked.join("\n")).toEqual([]);
  });

  it("the exemption list names only routes that exist, and none that asks anyway", () => {
    const keys = new Map(units().map((u) => [u.key, u.body]));
    for (const k of Object.keys(NO_ORG_LEVEL_KEYS)) {
      expect(keys.has(k), `${k} no longer exists — drop it from the list`).toBe(true);
      expect(keys.get(k)).not.toMatch(/businessType|investorType|noteRole|orgName/);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
// BEHAVIOUR — the answer is USED, not just asked (DEFECT-0265 (6))
//
// The scan above proves each writer CALLS `mayChangeOrganizationType`. A
// writer that called it and ignored the answer passed. Below, every gated
// route is driven twice against ONE in-memory organization: as a plain member
// (the org's type, note role, investor type and name must not move) and as an
// admin member (they must). `GATED_ROUTES` is checked against the scanned
// population, so a new gated writer without a case here fails.
// ───────────────────────────────────────────────────────────────────────────

const w = vi.hoisted(() => ({
  org: null as any,
  role: null as null | string,
  userId: "user-member",
  campaignsCreated: 0,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** Every org write lands on `w.org`, whichever layer makes it. */
function mergeIntoOrg(patch: Record<string, unknown>) {
  w.org = { ...w.org, ...patch };
  return w.org;
}

vi.mock("../../server/storage", () => ({
  storage: {
    getOrganization: async () => w.org,
    updateOrganization: async (_id: number, patch: Record<string, unknown>) => mergeIntoOrg(patch),
    getCampaigns: async () => [],
    createCampaign: async (d: any) => {
      w.campaignsCreated++;
      return { id: w.campaignsCreated, ...d };
    },
    getWorkflows: async () => [],
    createWorkflow: async (d: any) => ({ id: 1, ...d }),
    getLeads: async () => [],
    getProperties: async () => [],
  },
  db: {},
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: (t: unknown) => ({
        where: () => ({
          limit: async () => (t === organizations ? [w.org] : t === teamMembers ? (w.role ? [{ role: w.role }] : []) : []),
        }),
      }),
    }),
    update: (t: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: async () => {
          if (t === organizations) mergeIntoOrg(patch);
        },
      }),
    }),
  },
}));

vi.mock("../../server/services/onboarding/sampleSeeder", () => ({
  seedSampleDataForOrg: vi.fn(async () => ({ seeded: false, counts: {} })),
  clearSampleDataForOrg: vi.fn(async () => ({ cleared: {} })),
  SAMPLE_APN_PREFIX: "SAMPLE-",
  SAMPLE_LEAD_SOURCE: "sample_data",
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => {
    req.organization = w.org;
    req.organizationId = w.org?.id;
    next();
  },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: w.userId, email: "m@example.com", firstName: "Mo" };
    next();
  },
}));
vi.mock("../../server/services/inviteRateLimit", () => ({
  checkInviteCreateLimit: async () => ({ allowed: true, limit: 100, retryAfterSeconds: 60 }),
  checkInviteAcceptLimit: async () => ({ allowed: true }),
}));
vi.mock("../../server/services/teamInviteEmail", () => ({ sendTeamInviteEmails: async () => [] }));
vi.mock("../../server/utils/auditLog", async () => {
  const actual = await vi.importActual<Record<string, any>>("../../server/utils/auditLog");
  return { ...actual, auditFromRequest: async () => undefined, auditLog: async () => undefined };
});
vi.mock("../../server/utils/customerAudit", async () => {
  const actual = await vi.importActual<Record<string, any>>("../../server/utils/customerAudit");
  return { ...actual, customerAuditFromRequest: async () => undefined };
});

async function appFor(): Promise<express.Express> {
  const a = express();
  a.use(express.json());
  const { default: onboardingRouter } = await import("../../server/routes-onboarding");
  a.use(
    "/api/onboarding",
    (req, _res, next) => {
      (req as any).user = { id: w.userId, email: "m@example.com", firstName: "Mo" };
      (req as any).organization = w.org;
      (req as any).organizationId = w.org?.id;
      next();
    },
    onboardingRouter,
  );
  const { registerOrganizationRoutes } = await import("../../server/routes-organization");
  registerOrganizationRoutes(a);
  const { default: personaRouter } = await import("../../server/routes-persona");
  a.use(
    "/api/me/persona",
    (req, _res, next) => {
      (req as any).user = { id: w.userId };
      next();
    },
    personaRouter,
  );
  return a;
}

/** The org-level keys a member must not move, sent with values that differ from the start. */
const MOVE = { businessType: "buy_and_hold", noteRole: "service", investorType: "both", orgName: "Renamed Org" } as const;

/** One request per gated route, carrying an org-level change. */
const GATED_ROUTES: Record<string, (a: express.Express) => Promise<request.Response>> = {
  "POST /api/onboarding/complete": (a) => request(a).post("/api/onboarding/complete").send({ ...MOVE, seedSampleData: false }),
  "PATCH /api/onboarding/progress": (a) => request(a).patch("/api/onboarding/progress").send({ step: 1, ...MOVE }),
  "PUT /api/onboarding/step": (a) => request(a).put("/api/onboarding/step").send({ step: 0, data: { ...MOVE } }),
  "POST /api/onboarding/complete-step": (a) => request(a).post("/api/onboarding/complete-step").send({ stepId: 0, data: { ...MOVE } }),
  "POST /api/onboarding/provision": (a) => request(a).post("/api/onboarding/provision").send({ businessType: MOVE.businessType }),
  "PUT /api/me/persona": (a) => request(a).put("/api/me/persona").send({ persona: "landlord", businessType: MOVE.businessType }),
};

const START = { businessType: "land_flipper", noteRole: "invest", investorType: "land", orgName: "Mesa Land" };

function orgLevel(org: any) {
  const d = org.onboardingData ?? {};
  return { businessType: d.businessType, noteRole: d.noteRole, investorType: d.investorType, orgName: d.orgName, name: org.name };
}

describe("every gated writer USES the answer (DEFECT-0265 (6))", () => {
  beforeEach(() => {
    w.org = {
      id: 42,
      name: "Mesa Land",
      ownerId: "user-owner",
      onboardingCompleted: false,
      onboardingStep: 0,
      onboardingData: { ...START },
      settings: {},
    };
    w.role = null;
    w.userId = "user-member";
    w.campaignsCreated = 0;
  });

  it("the behavioural table covers exactly the gated population the scan reads", () => {
    const gated = units()
      .filter((u) => !u.key.startsWith("DELETE"))
      .filter((u) => !(u.key in NO_ORG_LEVEL_KEYS))
      .map((u) => u.key)
      .sort();
    expect(Object.keys(GATED_ROUTES).sort()).toEqual(gated);
  });

  for (const [route, send] of Object.entries(GATED_ROUTES)) {
    it(`${route}: a plain member's request leaves what the org is untouched`, async () => {
      w.role = "member";
      const before = orgLevel(w.org);
      const res = await send(await appFor());
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(400);
      expect(orgLevel(w.org)).toEqual(before);
      expect(w.campaignsCreated).toBe(0);
    });

    it(`${route}: an admin member's same request moves the org's type`, async () => {
      w.role = "admin";
      const res = await send(await appFor());
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(400);
      if (route === "POST /api/onboarding/provision") {
        // Provision installs the type's templates rather than writing the type.
        expect(res.body.organizationUpdated).not.toBe(false);
        expect(w.campaignsCreated).toBeGreaterThan(0);
      } else {
        expect(orgLevel(w.org).businessType).toBe(MOVE.businessType);
      }
    });
  }
});
