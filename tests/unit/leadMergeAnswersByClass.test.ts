/**
 * POST /api/leads/merge answers each refusal by its class.
 *
 * Before: the distinct-parcels refusal was recognised by its `name` string and
 * answered with the thrower's own text; a lead that is not in the org ("Lead
 * not found", a plain Error) and a legal hold on the duplicate
 * (LegalHoldViolationError) both fell to the outer catch and answered 500 — a
 * server fault for a merge the caller asked about a lead they cannot see, and
 * for the one refusal that has its own status (423).
 *
 * Now, by `instanceof`:
 *   - LeadsAreDistinctParcelsError → 400, this route's copy
 *   - MergeLeadNotFoundError       → 404 "Lead"
 *   - LegalHoldViolationError      → 423 with the hold's case ref
 *   - anything else                → 500, generic
 *
 * Driven through the REAL route graph (registerRoutes), and the real
 * storage.mergeLeads is driven separately so the class the route answers and
 * the class the repo throws cannot drift apart. 500 assertions run under
 * NODE_ENV=production, because Errors.internal echoes the message outside it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import request from "supertest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: any, _s: any, n: any) => {
    req.user = { id: "u-1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: any, _s: any, n: any) => {
    req.organization = { id: 7, name: "Org" };
    n();
  },
}));

// The real class stays (the route answers it by instanceof); the hold READ is
// a no-op here so the repo test reaches its parcel check without a database.
vi.mock("../../server/services/legalHold", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/legalHold")>()),
  assertNotUnderLegalHold: vi.fn(async () => undefined),
}));

import { storage } from "../../server/storage";
import { leadRepo } from "../../server/storage/leadRepo";
import { LeadsAreDistinctParcelsError, MergeLeadNotFoundError } from "../../server/storage/leadMergeErrors";
import { LegalHoldViolationError } from "../../server/services/legalHold";

let app: express.Express;
beforeAll(async () => {
  const { registerRoutes } = await import("../../server/routes");
  const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
  const { default: cookieParser } = await import("cookie-parser");
  app = express();
  // The two server/index.ts installs ahead of registerRoutes, in its order;
  // without the cookie parser the real CSRF guard sees no cookie and 403s.
  installBodyParsers(app);
  app.use(cookieParser());
  await registerRoutes(http.createServer(app), app);
}, 180_000);

const merge = vi.fn();
beforeEach(() => {
  merge.mockReset();
  vi.spyOn(storage, "mergeLeads").mockImplementation((...a: unknown[]) => merge(...a));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// A signed-in browser's double-submit pair, so the real CSRF guard passes.
const post = () =>
  request(app)
    .post("/api/leads/merge")
    .set("Cookie", "csrf_token=merge-test-token")
    .set("x-csrf-token", "merge-test-token")
    .send({ primaryId: 1, duplicateId: 2 });

describe("POST /api/leads/merge through the real route graph", () => {
  it("distinct parcels → 400 with the route's copy", async () => {
    merge.mockRejectedValue(new LeadsAreDistinctParcelsError());
    const r = await post();
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(
      "These leads are different parcels (different APN or county), not duplicates. Merging would delete one, so they were not merged.",
    );
    expect(merge).toHaveBeenCalledWith(7, 1, 2);
  });

  it("a lead not in the org → 404, not a server fault", async () => {
    vi.stubEnv("NODE_ENV", "production");
    merge.mockRejectedValue(new MergeLeadNotFoundError());
    const r = await post();
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("NOT_FOUND");
  });

  it("a held duplicate → 423 with the hold's case ref, nothing about the org", async () => {
    merge.mockRejectedValue(new LegalHoldViolationError(7, "lead", 2, { id: 11, caseRef: "CASE-42", scope: "lead" } as never));
    const r = await post();
    expect(r.status).toBe(423);
    expect(r.body.error).toBe("LEGAL_HOLD_ACTIVE");
    expect(r.body.details).toMatchObject({ holdId: 11, caseRef: "CASE-42", resourceType: "lead", resourceId: 2 });
    expect(r.body.message).not.toContain("for org");
  });

  it("a plain Error whose name or text looks like a refusal is a 500 fault (class, not name)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const lookalike = new Error("These leads are different parcels (different APN/county)");
    lookalike.name = "LeadsAreDistinctParcelsError";
    merge.mockRejectedValue(lookalike);
    const r = await post();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("different parcels");
  });

  it("a driver error is a 500 fault, never its text", async () => {
    vi.stubEnv("NODE_ENV", "production");
    merge.mockRejectedValue(new Error('update or delete on table "leads" violates foreign key constraint "deals_lead_id_fkey"'));
    const r = await post();
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("deals_lead_id_fkey");
  });
});

describe("the real mergeLeads throws the classes the route answers", () => {
  const lead = (id: number, apn: string) => ({ id, organizationId: 7, firstName: "Ann", lastName: "Owner", apn, county: "Travis", status: "new" });
  const self = (rows: Record<number, unknown>) => ({
    getLead: async (_org: number, id: number) => rows[id],
    updateLead: async () => {
      throw new Error("must not be reached");
    },
    deleteLead: async () => {
      throw new Error("must not be reached");
    },
  });

  it("a missing lead → MergeLeadNotFoundError", async () => {
    await expect(leadRepo.mergeLeads.call(self({ 1: lead(1, "A-1") }) as never, 7, 1, 2)).rejects.toBeInstanceOf(MergeLeadNotFoundError);
  });

  it("two different parcels → LeadsAreDistinctParcelsError", async () => {
    await expect(leadRepo.mergeLeads.call(self({ 1: lead(1, "A-1"), 2: lead(2, "B-2") }) as never, 7, 1, 2)).rejects.toBeInstanceOf(
      LeadsAreDistinctParcelsError,
    );
  });
});
