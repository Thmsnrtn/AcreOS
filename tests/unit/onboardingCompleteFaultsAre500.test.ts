/**
 * Census slice 30 — POST /api/onboarding/complete answers a fault as a 500,
 * and keeps every refusal it means to give.
 *
 * Measured on main d0190596e before the change: the handler's outer catch was
 * `Errors.badRequest(res, err.message)`. Its own refusals (an unknown
 * businessType, the maturity gate) are all returned before it, so what
 * reached the catch was a fault — the org-type permission read, the maturity
 * read, or the durable completion write failing — and a new customer finishing
 * the wizard read a 400 in the database's words.
 *
 * Storage, db and the seeder are faked the way the sibling onboarding route
 * tests fake them; the router is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-o30c";
const LEAK = new RegExp(`${SENTINEL}|Failed query|Organization not found|connection`, "i");

const h = vi.hoisted(() => ({
  org: null as null | Record<string, unknown>,
  failOn: null as null | "getOrganization" | "completeWrite" | "maturity" | "mayMove",
  fault: null as unknown,
  seed: vi.fn(async () => ({ seeded: true, counts: {} })),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({
  db: {},
  storage: {
    getOrganization: async () => {
      if (h.failOn === "getOrganization") throw h.fault;
      return h.org;
    },
    updateOrganization: async (_id: number, updates: Record<string, unknown>) => {
      // The completion write is the one carrying onboardingCompleted.
      if (h.failOn === "completeWrite" && "onboardingCompleted" in updates) throw h.fault;
      h.org = { ...h.org, ...updates };
      return h.org;
    },
  },
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
}));
vi.mock("../../server/services/onboarding/sampleSeeder", () => ({
  seedSampleDataForOrg: h.seed,
  clearSampleDataForOrg: vi.fn(),
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/middleware/roleGuard", async (orig) => ({
  ...(await orig<object>()),
  mayChangeOrganizationType: async () => {
    if (h.failOn === "mayMove") throw h.fault;
    return true;
  },
}));
vi.mock("../../server/services/businessTypeMaturityGuard", async (orig) => ({
  ...(await orig<object>()),
  evaluateBusinessTypeAdoptionForRequest: async () => {
    if (h.failOn === "maturity") throw h.fault;
    return { allowed: true };
  },
}));

import onboardingRouter from "../../server/routes-onboarding";

const app = express();
app.use(express.json());
app.use(
  "/api/onboarding",
  (req, _res, next) => {
    const r = req as unknown as Record<string, unknown>;
    r.user = { id: "user-1", email: "u@example.com", firstName: "Test" };
    r.organization = h.org;
    r.organizationId = (h.org as { id?: number } | null)?.id;
    next();
  },
  onboardingRouter,
);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.org = { id: 42, name: "Acme", onboardingCompleted: false, onboardingData: null, settings: {}, ownerId: "user-1" };
  h.failOn = null;
  h.fault = null;
  h.seed.mockClear();
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const complete = (body: object) => request(app).post("/api/onboarding/complete").send(body);
const BODY = { formData: { businessType: "land_flipper", orgName: "Acme Land" }, seedSampleData: false };

describe("POST /api/onboarding/complete", () => {
  it("a clean completion is a 200 and the org is complete", async () => {
    const res = await complete(BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, completed: true });
    expect(h.org?.onboardingCompleted).toBe(true);
  });

  it("an unknown businessType is still the route's own 400, in its words", async () => {
    const res = await complete({ formData: { businessType: "pirate" } });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Unknown businessType: pirate");
  });

  it.each([
    ["the org-type permission read", "mayMove"],
    ["the maturity read", "maturity"],
    ["the durable completion write", "completeWrite"],
    ["the completion's org read", "getOrganization"],
  ] as const)("a fault in %s is a 500 that never quotes it", async (_label, where) => {
    h.failOn = where;
    h.fault = new Error(`Failed query: connection terminated ${SENTINEL}`);
    const res = await complete(BODY);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a thrown string is a 500 too", async () => {
    h.failOn = "completeWrite";
    h.fault = `boom ${SENTINEL}`;
    const res = await complete(BODY);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a non-fatal seed failure is still reported as incomplete, not a fault", async () => {
    h.seed.mockImplementationOnce(async () => {
      throw new Error(`seed failed ${SENTINEL}`);
    });
    const res = await complete({ ...BODY, seedSampleData: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: false, completed: true, incomplete: ["sample data"] });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
