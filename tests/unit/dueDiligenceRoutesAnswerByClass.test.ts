/**
 * Census slice 29 — both due-diligence request doors, and the dossier run,
 * answer a refusal by class naming the record, and a fault as a 500.
 *
 * Measured on main 804abc17a before the change:
 *   - POST /api/due-diligence/request/:propertyId caught every throw as
 *     `Errors.badRequest(res, err.message ?? "Bad request")`: a database
 *     fault was a 400 in the driver's words.
 *   - POST /api/due-diligence/:id/run answered a pod fault through
 *     `refuse(res, err, (m) => Errors.badRequest(res, m))` — the same 400 in
 *     the fault's words, behind a callback the census could not read.
 *   - refuse() named every refusal "Dossier".
 *   - POST /api/ai/due-diligence/request answered every throw as a 500 and
 *     wrote the body's `leadId` into the dossier's `requestedBy`, the
 *     team-member column.
 *
 * Auth, org and the service are faked; both routers and the refusal class
 * are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { DueDiligenceNotInOrgError } from "../../server/services/dueDiligenceRefusals";

const SENTINEL = "SENTINEL-g29d";
const LEAK = new RegExp(`${SENTINEL}|Failed query|not found in this organization`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  calls: [] as { method: string; args: unknown[] }[],
  existing: null as unknown,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _res: unknown, next: () => void) => {
    req.organization = { id: 42 };
    next();
  },
}));
vi.mock("../../server/services/tax/landExit", () => ({
  refuseRedeemableDeedSpend: async () => true,
}));
vi.mock("../../server/services/dueDiligencePods", async () => {
  const refusals = await import("../../server/services/dueDiligenceRefusals");
  const record =
    (method: string, ok: () => unknown) =>
    async (...args: unknown[]) => {
      h.calls.push({ method, args });
      if (h.fault) throw h.fault;
      return ok();
    };
  return {
    ...refusals,
    dueDiligencePodService: {
      requestDossier: record("requestDossier", () => ({ id: 77, propertyId: 5 })),
      runDossierPod: record("runDossierPod", () => ({ id: 77 })),
      getDossier: async () => h.existing,
    },
  };
});

import ddRouter from "../../server/routes-due-diligence";
import { registerAIOperationsRoutes } from "../../server/routes-ai-operations";

const app = express();
app.use(express.json());
app.use("/api/due-diligence", ddRouter);
registerAIOperationsRoutes(app as unknown as Parameters<typeof registerAIOperationsRoutes>[0]);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.calls = [];
  h.existing = null;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const FAULTS = [
  ["a database fault", () => new Error(`Failed query: insert into "due_diligence_dossiers" ${SENTINEL}`)],
  ["a thrown string", () => `boom ${SENTINEL}`],
] as const;

describe("POST /api/due-diligence/request/:propertyId", () => {
  const post = (id: string | number, body: object = {}) =>
    request(app).post(`/api/due-diligence/request/${id}`).send(body);

  it("an owned property is queued (201)", async () => {
    const res = await post(5, { priority: "high" });
    expect(res.status).toBe(201);
    expect(h.calls).toEqual([{ method: "requestDossier", args: [42, 5, "high"] }]);
  });

  it("a property outside the org is a 404 naming the Property", async () => {
    h.fault = new DueDiligenceNotInOrgError("Property", 9001);
    const res = await post(9001);
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/find that Property\b/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each(FAULTS)("%s is a 500 that never quotes it", async (_label, make) => {
    h.fault = make();
    const res = await post(5);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/due-diligence/:id/run", () => {
  const run = (id: number) => request(app).post(`/api/due-diligence/${id}/run`).send({});

  it("a dossier outside the org is a 404 naming the Dossier", async () => {
    h.fault = new DueDiligenceNotInOrgError("Dossier", 3);
    const res = await run(3);
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/find that Dossier\b/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each(FAULTS)("a pod failure (%s) is a 500 that never quotes it", async (_label, make) => {
    h.fault = make();
    const res = await run(3);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("POST /api/ai/due-diligence/request (the page's door)", () => {
  const post = (body: object) => request(app).post("/api/ai/due-diligence/request").send(body);

  it("an owned property is queued, and a leadId is never recorded as the requester", async () => {
    const res = await post({ propertyId: 5, leadId: 31, priorityLevel: "urgent" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, dossierId: 77 });
    expect(h.calls).toHaveLength(1);
    const [org, propertyId, priority, requestedBy] = h.calls[0].args;
    expect([org, propertyId, priority]).toEqual([42, 5, "urgent"]);
    expect(requestedBy).toBeUndefined();
  });

  it("a property outside the org is a 404 naming the Property, not a 500", async () => {
    h.fault = new DueDiligenceNotInOrgError("Property", 9001);
    const res = await post({ propertyId: 9001 });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/find that Property\b/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each(FAULTS)("%s is still a 500 that never quotes it", async (_label, make) => {
    h.fault = make();
    const res = await post({ propertyId: 5 });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
