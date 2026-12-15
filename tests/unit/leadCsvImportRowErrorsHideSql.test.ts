/**
 * POST /api/leads/csv-import — a row whose insert fails is reported by field
 * and fix, never by the driver's text (#1374 audit note N1).
 *
 * Measured on main 46827097e before the change: the per-row `errors[]` entry
 * for a failed insert was `(insertErr as Error).message`. A driver error's
 * message is the statement itself — "Failed query: insert into "leads" (…)
 * values ($1, …) params: …" — the table's column list and the row's values,
 * handed to the caller in a 200 body. Every other import path routes the same
 * failure through importRowError (G11 §P6); this one never adopted it.
 *
 * Driven through the real route, the real parcel dedupe and the real
 * importRowError. The only fake is the database boundary.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const ORG_ID = 77;
const SENTINEL = "SENTINEL-c41e";
const LEAK = new RegExp(`${SENTINEL}|Failed query|insert into|params:|\\$\\d`, "i");

const H = vi.hoisted(() => {
  const state = {
    LEADS: [] as Array<Record<string, any>>,
    nextLeadId: 1,
    /** Rows (by lastName) whose insert throws, and what it throws. */
    failFor: new Map<string, unknown>(),
  };
  const dbMock: any = {
    select: () => ({ from: () => ({ where: () => state.LEADS.map((l) => ({ ...l })) }) }),
    insert: () => ({
      values: (vals: any) => {
        const p: any = Promise.resolve(undefined);
        p.returning = () => {
          const fault = state.failFor.get(vals.lastName);
          if (fault !== undefined) return Promise.reject(fault);
          const lead = { id: state.nextLeadId++, status: "new", deletedAt: null, ...vals };
          state.LEADS.push(lead);
          return Promise.resolve([lead]);
        };
        return p;
      },
    }),
    transaction: async (fn: any) => fn(dbMock),
  };
  const storageMock = {
    getLead: vi.fn(async () => undefined),
    getOrganization: vi.fn(async () => ({ id: 77, name: "Test Land Co", settings: {} })),
    createLeadActivity: vi.fn(async () => ({ id: 1 })),
    createSystemAlert: vi.fn(async () => ({ id: 1 })),
    createAuditLogEntry: vi.fn(async () => ({ id: 1 })),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { state, dbMock, storageMock, logger };
});

vi.mock("../../server/storage", () => ({ storage: H.storageMock, db: H.dbMock }));
vi.mock("../../server/db", () => ({ db: H.dbMock }));
vi.mock("../../server/utils/logger", () => ({ logger: H.logger }));
vi.mock("../../server/services/workflow-engine", () => ({
  emitLeadEvent: vi.fn(),
  emitPropertyEvent: vi.fn(),
  emitDealEvent: vi.fn(),
  emitPaymentEvent: vi.fn(),
  emitParcelEvent: vi.fn(),
  workflowEngine: { emit: vi.fn() },
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/middleware/usageLimitGate", () => ({
  usageLimitGate: () => (_q: any, _s: any, n: any) => n(),
  aiByokThresholdGate: () => (_q: any, _s: any, n: any) => n(),
}));
vi.mock("../../server/middleware/roleScope", () => ({ requireScope: () => (_q: any, _s: any, n: any) => n() }));
vi.mock("../../server/utils/permissions", () => ({
  attachPermissionContext: () => (_q: any, _s: any, n: any) => n(),
  requirePermission: () => (_q: any, _s: any, n: any) => n(),
}));
vi.mock("../../server/utils/orgScope", () => ({ assertUserIsOrgMember: vi.fn(async () => true) }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: vi.fn(async () => ({ allowed: true, current: 0, limit: null })) }));
vi.mock("../../server/services/leadNurturer", () => ({ leadNurturerService: { calculateLeadScore: () => ({ score: 10, factors: {} }), segmentLead: () => "cold", generateFollowUp: async () => null } }));
vi.mock("../../server/services/leadScoring", () => ({ leadScoringService: { recordConversion: vi.fn(), scoreLead: vi.fn() } }));
vi.mock("../../server/services/skipTracingService", () => ({ skipTracingService: { trace: vi.fn(), isConfigured: () => false } }));
vi.mock("../../server/services/alerting", () => ({ alertingService: { send: vi.fn() } }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: { enrichLead: vi.fn(async () => null) } }));
vi.mock("../../server/services/credits", () => ({ usageMeteringService: { recordUsage: vi.fn() }, creditService: { deduct: vi.fn() } }));
vi.mock("../../server/middleware/fileUploadSecurity", () => ({
  createUploadMiddleware: () => ({ single: () => (_q: any, _s: any, n: any) => n() }),
  validateFileMiddleware: () => (_q: any, _s: any, n: any) => n(),
}));
vi.mock("../../server/utils/contractResponse", () => ({ validateResponse: (_s: any, p: any) => p }));
vi.mock("../../server/services/consentEvents", () => ({ recordConsentGranted: async () => ({}) }));

import { registerLeadRoutes } from "../../server/routes-leads";

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  req.organization = { id: ORG_ID, name: "Test Org" };
  req.organizationId = ORG_ID;
  req.user = { id: "user-1" };
  next();
});
registerLeadRoutes(app);

/** A node-postgres error as Drizzle rethrows it: the statement in the message, the PG fields on the cause. */
function driverError(code: string, column?: string): Error {
  const cause = Object.assign(new Error(`null value in column "${column}" ${SENTINEL}`), { code, column });
  return Object.assign(
    new Error(`Failed query: insert into "leads" ("id", "organization_id", "last_name", "email") values (default, $1, $2, $3)\nparams: 77,${SENTINEL},x@example.net`),
    { cause },
  );
}

const rows = [
  { lastName: "Alpha", apn: "100-01-0001", state: "AZ", county: "Cochise" },
  { lastName: "Bravo", apn: "100-01-0002", state: "AZ", county: "Cochise" },
  { lastName: "Charlie", apn: "100-01-0003", state: "AZ", county: "Cochise" },
];

async function post() {
  const res = await request(app).post("/api/leads/csv-import").send({ rows });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}

beforeEach(() => {
  H.state.LEADS = [];
  H.state.nextLeadId = 1;
  H.state.failFor = new Map();
  H.logger.warn.mockClear();
});

describe("csv-import: a failed row insert", () => {
  it("is reported by field and fix, with no statement, column list or parameters", async () => {
    H.state.failFor.set("Bravo", driverError("23502", "email"));
    const res = await post();
    expect(res.body.imported).toBe(2);
    expect(res.body.skippedInvalid).toBe(1);
    expect(res.body.errors).toEqual([
      { row: 2, message: "email: is required. Fix: fill this column in for the row." },
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("maps each driver class to its own field-level copy", async () => {
    H.state.failFor.set("Alpha", driverError("22001", "last_name"));
    H.state.failFor.set("Bravo", driverError("23505"));
    H.state.failFor.set("Charlie", driverError("XX000"));
    const res = await post();
    expect(res.body.imported).toBe(0);
    expect(res.body.errors.map((e: any) => e.message)).toEqual([
      "lastName: the value is too long. Fix: shorten it.",
      "this row duplicates a record that already exists. Fix: remove the duplicate row or change its identifying fields.",
      "this row could not be saved. Fix: check the row's values against the column guide and re-import it.",
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a SQL-bearing message with no driver code is still not passed through", async () => {
    H.state.failFor.set("Charlie", new Error(`Failed query: insert into "leads" values ($1) params: ${SENTINEL}`));
    const res = await post();
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0].row).toBe(3);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a field-level message of our own passes through unchanged", async () => {
    H.state.failFor.set("Alpha", new Error("sizeAcres: Size must be a number"));
    const res = await post();
    expect(res.body.errors).toEqual([{ row: 1, message: "sizeAcres: Size must be a number" }]);
  });

  it("keeps the driver's own text in the log, with the org and the row", async () => {
    H.state.failFor.set("Bravo", driverError("23502", "email"));
    await post();
    const call = H.logger.warn.mock.calls.find((c) => c[0] === "CSV lead import row could not be saved");
    expect(call, "the failure must be logged").toBeTruthy();
    expect(call![1]).toMatchObject({ organizationId: ORG_ID, row: 2 });
    expect(String(call![1].error)).toContain(SENTINEL);
  });
});
