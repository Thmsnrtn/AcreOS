/**
 * Statute register `fcra.permissible-purpose` (15 U.S.C. §1681b(a)(2),
 * §1681b(a)(3)(A), §1681b(a)(3)(F)) — first real tests for the permissible-purpose gate,
 * which the register recorded as a well-designed refusal with ZERO tests.
 * FCRA is the classic class-action vehicle; this gate is the defence.
 *
 * Caller paths into the sensitive writes (tenant screening fields on
 * `tenants`, `tenant_screenings` rows, skip-trace lookups):
 *
 *   1. PATCH /api/tenants/:id (server/routes-rentals.ts) — GUARDED when the
 *      body touches any screening field OR status approved/denied, via
 *      assertScreeningPermitted (annual org attestation + per-lookup
 *      tenant_screenings row < 1h old).
 *   2. POST /api/tenants/:id/adverse-action (server/routes-rentals.ts) —
 *      GUARDED via the same assertScreeningPermitted.
 *   3. POST /api/tenants/:id/attest-screening (server/routes-rentals.ts) —
 *      the per-lookup attestation WRITE, itself gated on the annual org
 *      attestation and a valid purpose enum.
 *   4. POST /api/skip-traces (server/routes-leads.ts) — GUARDED via
 *      assertSkipTracePermitted (purpose ∈ skip-trace purposes + ≥10-char
 *      justification + annual attestation).
 *   5. POST /api/skip-tracing/trace/:leadId (server/routes-skip-tracing.ts)
 *      — GUARDED (since 2026-08-01) via the same assertSkipTracePermitted;
 *      previously performed the identical consumer lookup with NO gate.
 *   6. POST /api/skip-tracing/batch (server/routes-skip-tracing.ts) —
 *      GUARDED (since 2026-08-01): gates ONCE per request and stamps the
 *      one claimed purpose + justification onto every persisted trace row.
 *   7. POST /api/tenants (create) — GUARDED (closed, audit F-15-1): gates
 *      all five screening fields plus approved/denied status via
 *      assertScreeningPermitted before the insert; the gate-before-write
 *      case below pins it. (This header called it "UNGUARDED SIBLING"
 *      until 2026-09-01, long after the gap closed.)
 *
 * What this suite pins:
 *   - every refusal is honest and named (FCRA_ATTESTATION_REQUIRED /
 *     TENANT_SCREENING_NOT_ATTESTED / SKIP_TRACE_PURPOSE_REQUIRED) with a
 *     remedy in the message — no silent fallthrough;
 *   - refusals fire BEFORE the sensitive write (nothing lands);
 *   - the attestation trail is written BEFORE screening fields may update,
 *     and the ordering is pinned at runtime via the CALLS ledger;
 *   - annual attestations expire (365d) and die on version bumps; per-lookup
 *     rows expire (1h) and are scoped to org + tenant + requesting user;
 *   - the adverse-action record never claims a send that didn't happen.
 *
 * idempotent: true — db and storage are fully mocked; the gate service
 * (server/services/fcraAttestation.ts) runs REAL.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import path from "node:path";
import { getTableColumns } from "drizzle-orm";
import { tenants as tenantsTable } from "@shared/schema";

const ORG_ID = 42;
const USER_ID = "user-1";
const TENANT_ID = "11111111-2222-3333-4444-555555555555";

const H = vi.hoisted(() => {
  /** Execution ledger — every db/storage touch in order, for ordering pins. */
  const CALLS: string[] = [];

  const state = {
    tables: {} as Record<string, any[]>,
    /** The org's leads: the /api/skip-tracing/batch path reads the untraced ones whole (skipTraceBook). */
    leadsList: [] as any[],
    /** Stored skip traces served by the GET /api/skip-traces* reads. */
    storedTraces: [] as any[],
  };

  const tableName = (t: any) => t?.[Symbol.for("drizzle:Name")] ?? "";

  // Recover (db_column, value) pairs from a drizzle eq()/and() predicate so
  // the mock filters the way SQL would (eq → [Column, chunk, Param]).
  const extractEqPairs = (
    node: any,
    pairs: Array<{ column: string; value: unknown }> = [],
  ): Array<{ column: string; value: unknown }> => {
    if (!node || typeof node !== "object") return pairs;
    const chunks: any[] = Array.isArray(node.queryChunks) ? node.queryChunks : [];
    let pendingColumn: string | null = null;
    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== "object") continue;
      if (Array.isArray(chunk.queryChunks)) {
        extractEqPairs(chunk, pairs);
        continue;
      }
      if (typeof chunk.name === "string" && chunk.table !== undefined) {
        pendingColumn = chunk.name;
        continue;
      }
      if ("encoder" in chunk && "value" in chunk) {
        if (pendingColumn !== null) {
          pairs.push({ column: pendingColumn, value: chunk.value });
          pendingColumn = null;
        }
      }
    }
    return pairs;
  };

  const snakeToCamel = (s: string) => s.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

  const rowsMatching = (rows: any[], whereArg: any): any[] => {
    if (!whereArg) return rows;
    const pairs = extractEqPairs(whereArg);
    return rows.filter((r) => pairs.every((p) => r[snakeToCamel(p.column)] === p.value));
  };

  const rowDefaults = (name: string): Record<string, unknown> => {
    if (name === "tenant_screenings" || name === "fcra_attestations") {
      return { attestedAt: new Date() };
    }
    return {};
  };

  const dbMock: any = {
    select: (_proj?: unknown) => ({
      from: (table: any) => {
        const name = tableName(table);
        const ctx = { where: undefined as any };
        const make = (): any => ({
          where: (w: any) => {
            ctx.where = w;
            return make();
          },
          orderBy: () => make(),
          limit: () => make(),
          groupBy: () => make(),
          then: (onF: any, onR: any) => {
            CALLS.push(`select:${name}`);
            const rows = rowsMatching(state.tables[name] ?? [], ctx.where).map((r) => ({ ...r }));
            const sortKey = ["attestedAt", "consentedAt"].find(
              (k) => rows[0]?.[k] instanceof Date,
            );
            if (sortKey) rows.sort((a, b) => b[sortKey].getTime() - a[sortKey].getTime());
            return Promise.resolve(rows).then(onF, onR);
          },
        });
        return make();
      },
    }),
    insert: (table: any) => ({
      values: (v: any) => {
        const name = tableName(table);
        const arr = (state.tables[name] ??= []);
        // A multi-row values([...]) inserts each row, as SQL does.
        const rows = (Array.isArray(v) ? v : [v]).map((one: any) => {
          const row = { id: `${name}-${arr.length + 1}`, ...rowDefaults(name), ...one };
          arr.push(row);
          return row;
        });
        CALLS.push(`insert:${name}`);
        const p: any = Promise.resolve(rows.map((r: any) => ({ ...r })));
        p.returning = () => Promise.resolve(rows.map((r: any) => ({ ...r })));
        return p;
      },
    }),
    update: (table: any) => ({
      set: (patch: any) => ({
        where: (w: any) => {
          const name = tableName(table);
          CALLS.push(`update:${name}`);
          const matched = rowsMatching(state.tables[name] ?? [], w);
          // 2026-12-31: a value the database works out (sql`…`) can't be worked out
          // here, so the row keeps its own. consentStaysWithItsNumber.realdb covers
          // the one a tenant's new phone number sets.
          const plain = Object.fromEntries(Object.entries(patch).filter(([, v]) => !(v as any)?.queryChunks));
          for (const row of matched) Object.assign(row, plain);
          const p: any = Promise.resolve(matched.map((r) => ({ ...r })));
          p.returning = () => Promise.resolve(matched.map((r) => ({ ...r })));
          return p;
        },
      }),
    }),
    delete: (table: any) => ({
      where: (_w: any) => {
        const name = tableName(table);
        const p: any = Promise.resolve([]);
        p.returning = () => Promise.resolve([]);
        return p;
      },
    }),
  };

  const storageMock = {
    getLead: vi.fn(async (_orgId: number, id: number) => ({
      id,
      firstName: "Dana",
      lastName: "Reyes",
      phone: null,
      email: null,
      address: "1 A St",
      city: null,
      state: null,
      zip: null,
    })),
    getLeads: vi.fn(async () => state.leadsList),
    getSkipTraces: vi.fn(async () => state.storedTraces),
    getSkipTrace: vi.fn(async (_orgId: number, id: number) => state.storedTraces.find((t: any) => t.id === id)),
    getSkipTraceByLead: vi.fn(async (_orgId: number, leadId: number) => state.storedTraces.find((t: any) => t.leadId === leadId)),
    createSkipTrace: vi.fn(async (data: any) => {
      CALLS.push("storage.createSkipTrace");
      return { id: 1, ...data };
    }),
    updateSkipTrace: vi.fn(async (id: number, updates: any) => ({ id, ...updates })),
    updateLead: vi.fn(async (id: number, updates: any) => ({ id, ...updates })),
  };

  // Credit-pool doubles for the routes-skip-tracing endpoints — the gate
  // must refuse BEFORE any debit, so refusal tests assert zero calls here.
  const poolDebitMock = vi.fn(async ({ units }: { units: number }) => ({
    allowed: true,
    debitedCents: units * 20,
    remaining: 10_000,
    poolMonthly: 20_000,
  }));
  const refundPoolDebitMock = vi.fn(async () => ({}));

  // Skip-trace provider double with per-test behavior. Default: honest
  // "no provider" failure (matches isConfigured() === false below). Tests
  // that need a hit set `traceState.impl`.
  const traceState = { impl: null as null | (() => Promise<any>), configured: false };
  const traceMock = vi.fn(async (..._args: any[]) =>
    traceState.impl
      ? traceState.impl()
      : { success: false, source: "none", contacts: [], error: "No skip tracing provider configured." },
  );

  return { CALLS, state, dbMock, storageMock, poolDebitMock, refundPoolDebitMock, traceState, traceMock };
});

// The caller here sees every lead; the assigned-only rule has its own suites (paxAssignedOnlyLeads and assignedOnlyLeadRoutes, realdb).
vi.mock("../../server/utils/assignedLeadScope", () => ({ assignedLeadScopeForRequest: vi.fn(async () => undefined) }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({
  db: H.dbMock,
  // D2e Option B: skipTraceFunding runs the debit + purpose rows through one
  // transaction; the stand-in hands the same db double to the callback.
  withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(H.dbMock),
}));
vi.mock("../../server/storage", () => ({ storage: H.storageMock, db: H.dbMock }));
// The batch reads untraced leads over the whole book (DEFECT-0171,
// server/storage/skipTraceBook.ts): the same leads, less any with a
// finished trace, newest first as the list gave them.
vi.mock("../../server/storage/skipTraceBook", () => ({
  untracedLeadsForSkipTrace: vi.fn(async (_orgId: number, cap: number) => {
    const finished = new Set(
      H.state.storedTraces.filter((t: any) => t.status === "completed" || t.status === "no_results").map((t: any) => t.leadId),
    );
    const untraced = H.state.leadsList.filter((l: any) => !finished.has(l.id));
    return { batch: untraced.slice(0, cap), untracedTotal: untraced.length };
  }),
  skipTraceLeadCounts: vi.fn(async () => ({ totalLeads: H.state.leadsList.length, tracedCount: 0, foundCount: 0 })),
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/middleware/usageLimitGate", () => ({
  usageLimitGate: () => (_req: any, _res: any, next: any) => next(),
  aiByokThresholdGate: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/middleware/roleScope", () => ({
  requireScope: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/utils/permissions", () => ({
  attachPermissionContext: () => (_req: any, _res: any, next: any) => next(),
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/utils/orgScope", () => ({
  assertUserIsOrgMember: vi.fn(async () => true),
}));
vi.mock("../../server/services/usageLimits", () => ({
  checkUsageLimit: vi.fn(async () => ({ allowed: true, current: 0, limit: null })),
}));
vi.mock("../../server/services/leadNurturer", () => ({
  leadNurturerService: {
    calculateLeadScore: () => ({ score: 10, factors: {} }),
    segmentLead: () => "cold",
    generateFollowUp: async () => null,
  },
}));
vi.mock("../../server/services/leadScoring", () => ({
  leadScoringService: { recordConversion: vi.fn(async () => ({})), scoreLead: vi.fn(async () => ({})) },
}));
// No skip-trace provider configured by default: after the gate passes, the
// routes-leads path must answer an honest "unavailable" — never fabricate
// PII, never charge. The routes-skip-tracing endpoints call trace() directly;
// tests that exercise their success path set H.traceState.impl to a hit.
vi.mock("../../server/services/skipTracingService", () => ({
  skipTracingService: { trace: H.traceMock, isConfigured: () => H.traceState.configured, isConfiguredForOrg: async () => H.traceState.configured },
}));
vi.mock("../../server/middleware/rateLimit", () => ({
  createRateLimiter: () => (_req: any, _res: any, next: any) => next(),
  aiLimiter: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/services/creditPool", () => ({
  poolDebit: (...args: any[]) => H.poolDebitMock(...(args as [any])),
  refundPoolDebit: (...args: any[]) => H.refundPoolDebitMock(...(args as [any])),
  poolRefusalDetails: () => ({ reason: "pool_exhausted" }),
}));
vi.mock("../../server/services/alerting", () => ({ alertingService: { send: vi.fn() } }));
vi.mock("../../server/services/propertyEnrichment", () => ({
  propertyEnrichmentService: { enrichLead: vi.fn(async () => null) },
}));
vi.mock("../../server/services/credits", () => ({
  usageMeteringService: { recordUsage: vi.fn(async () => ({ insufficientCredits: false })) },
  creditService: { deduct: vi.fn() },
}));
vi.mock("../../server/middleware/fileUploadSecurity", () => ({
  createUploadMiddleware: () => ({ single: () => (_req: any, _res: any, next: any) => next() }),
  validateFileMiddleware: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/utils/contractResponse", () => ({
  validateResponse: (_schema: any, payload: any) => payload,
}));
vi.mock("../../server/services/workflow-engine", () => ({
  emitLeadEvent: vi.fn(),
  emitPropertyEvent: vi.fn(),
  emitDealEvent: vi.fn(),
  emitPaymentEvent: vi.fn(),
  emitParcelEvent: vi.fn(),
  workflowEngine: { emit: vi.fn() },
}));

// The gate itself runs REAL — that is the point of the suite.
import {
  assertScreeningPermitted,
  assertSkipTracePermitted,
  getCurrentAttestation,
  CURRENT_FCRA_ATTESTATION_VERSION,
  FcraAttestationStaleError,
  SkipTracePurposeRequiredError,
  TenantScreeningNotAttestedError,
} from "../../server/services/fcraAttestation";
import { registerRentalRoutes } from "../../server/routes-rentals";
import { registerLeadRoutes } from "../../server/routes-leads";
import skipTracingRouter from "../../server/routes-skip-tracing";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

// THIS FILE SWEEPS THE WHOLE REPOSITORY. Stripping comments correctly means
// parsing, ~2.7ms a file, and under the coverage run's instrumentation a
// sweep does not fit the suite's 30s default. Killing it does not make the
// suite faster — it makes this gate stop reporting. Declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: USER_ID };
    req.organization = { id: ORG_ID, name: "Test Org" };
    req.organizationId = ORG_ID;
    next();
  });
  registerRentalRoutes(app);
  registerLeadRoutes(app);
  // Same mount path as server/routes.ts:1432 (isAuthenticated + getOrCreateOrg
  // are emulated by the middleware above).
  app.use("/api/skip-tracing", skipTracingRouter);
  return app;
}
const app = makeApp();

const DAY_MS = 24 * 60 * 60 * 1000;

function seedAnnualAttestation(opts: { ageDays?: number; version?: string; userId?: string } = {}) {
  const row = {
    id: `att-${(H.state.tables["fcra_attestations"]?.length ?? 0) + 1}`,
    organizationId: ORG_ID,
    userId: opts.userId ?? USER_ID,
    attestationVersion: opts.version ?? CURRENT_FCRA_ATTESTATION_VERSION,
    attestedAt: new Date(Date.now() - (opts.ageDays ?? 0) * DAY_MS),
  };
  (H.state.tables["fcra_attestations"] ??= []).push(row);
  return row;
}

function seedScreeningRow(opts: { ageMinutes?: number; userId?: string; tenantId?: string } = {}) {
  const row = {
    id: `scr-${(H.state.tables["tenant_screenings"]?.length ?? 0) + 1}`,
    organizationId: ORG_ID,
    tenantId: opts.tenantId ?? TENANT_ID,
    requestingUserId: opts.userId ?? USER_ID,
    purposeOfUse: "tenant_screening",
    purposeJustification: null,
    attestationVersion: CURRENT_FCRA_ATTESTATION_VERSION,
    attestedAt: new Date(Date.now() - (opts.ageMinutes ?? 5) * 60_000),
  };
  (H.state.tables["tenant_screenings"] ??= []).push(row);
  return row;
}

function seedTenant() {
  const row = {
    id: TENANT_ID,
    organizationId: ORG_ID,
    firstName: "Ada",
    lastName: "Applicant",
    status: "applicant",
  };
  (H.state.tables["tenants"] ??= []).push(row);
  return row;
}

/** Successful provider result for the routes-skip-tracing success paths. */
function skipTraceProviderHit() {
  return {
    success: true,
    source: "batch_skip_tracing",
    contacts: [
      { type: "phone", value: "512-555-0100", confidence: 0.8, isPrimary: true, lineType: "mobile" },
      { type: "email", value: "owner@example.com", confidence: 0.7, isPrimary: true },
    ],
    creditsUsed: 1,
  };
}

/** Lead rows served by storage.getLeads for the /api/skip-tracing/batch path. */
function batchLead(id: number) {
  return {
    id,
    firstName: "Lead",
    lastName: `Number${id}`,
    phone: null,
    email: null,
    address: `${id} Main St`,
    city: null,
    state: null,
    zip: null,
  };
}

beforeEach(() => {
  H.CALLS.length = 0;
  H.state.tables = {};
  H.state.leadsList = [];
  H.state.storedTraces = [];
  H.traceState.impl = null;
  H.traceState.configured = false;
  vi.clearAllMocks();
});

// ═══════════════════════════════════════════════════════════════════════════
describe("PATCH /api/tenants/:id — screening writes refuse without the attestation trail", () => {
  it("no annual attestation → 422 FCRA_ATTESTATION_REQUIRED with a remedy; the tenant row never updates", async () => {
    seedTenant();

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED"); // named refusal
    expect(res.body.message).toContain(CURRENT_FCRA_ATTESTATION_VERSION);
    expect(res.body.message).toContain("/account/fcra-attestation"); // remedy, not a dead end
    expect(H.CALLS).not.toContain("update:tenants"); // refusal BEFORE the write
  });

  it("an annual attestation older than 365 days is dead → 422", async () => {
    seedTenant();
    seedAnnualAttestation({ ageDays: 366 });

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("an annual attestation at a superseded version is dead → 422", async () => {
    seedTenant();
    seedAnnualAttestation({ version: "2020-01-01-v0" });

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("annual attestation but NO per-lookup row → 422 TENANT_SCREENING_NOT_ATTESTED naming the attest endpoint + 1h expiry", async () => {
    seedTenant();
    seedAnnualAttestation();

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("TENANT_SCREENING_NOT_ATTESTED");
    expect(res.body.message).toContain("attest-screening");
    expect(res.body.message).toContain("1 hour");
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("a per-lookup row older than 1 hour has expired → 422", async () => {
    seedTenant();
    seedAnnualAttestation();
    seedScreeningRow({ ageMinutes: 90 });

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("TENANT_SCREENING_NOT_ATTESTED");
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("a per-lookup row attested by a DIFFERENT user does not cover this operator → 422", async () => {
    seedTenant();
    seedAnnualAttestation();
    seedScreeningRow({ userId: "user-2" });

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640 });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("TENANT_SCREENING_NOT_ATTESTED");
  });

  it("status → 'approved' and 'denied' are screening outcomes and hit the same gate", async () => {
    seedTenant();

    for (const status of ["approved", "denied"]) {
      const res = await request(app).patch(`/api/tenants/${TENANT_ID}`).send({ status });
      expect(res.status).toBe(422);
      expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    }
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("a NON-screening update (phone) is not gated and proceeds — pins the gate's scope", async () => {
    seedTenant();

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ phone: "5551234567" });

    expect(res.status).toBe(200);
    expect(H.CALLS).not.toContain("select:fcra_attestations"); // gate never invoked
    expect(H.CALLS).toContain("update:tenants");
  });

  it("with the full trail (annual + fresh per-lookup) the write lands, and the gate reads precede it", async () => {
    seedTenant();
    seedAnnualAttestation();
    seedScreeningRow({ ageMinutes: 5 });

    const res = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 640, screeningCriteriaMet: true });

    expect(res.status).toBe(200);
    expect(res.body.tenant.screeningCreditScore).toBe(640);
    const updateIdx = H.CALLS.indexOf("update:tenants");
    expect(updateIdx).toBeGreaterThan(H.CALLS.indexOf("select:fcra_attestations"));
    expect(updateIdx).toBeGreaterThan(H.CALLS.indexOf("select:tenant_screenings"));
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/tenants/:id/attest-screening — the per-lookup attestation write", () => {
  it("refuses without the annual attestation → 422 FCRA_ATTESTATION_REQUIRED; no row written", async () => {
    const res = await request(app)
      .post(`/api/tenants/${TENANT_ID}/attest-screening`)
      .send({ purposeOfUse: "tenant_screening" });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(H.CALLS).not.toContain("insert:tenant_screenings");
  });

  it("refuses an invalid purpose BEFORE any lookup — no attestation read, no row", async () => {
    seedAnnualAttestation();

    const res = await request(app)
      .post(`/api/tenants/${TENANT_ID}/attest-screening`)
      .send({ purposeOfUse: "curiosity" });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain("purposeOfUse must be one of");
    expect(H.CALLS).not.toContain("select:fcra_attestations"); // validated before touching the db
    expect(H.CALLS).not.toContain("insert:tenant_screenings");
  });

  it("legitimate_business_need without a ≥30-char justification is refused", async () => {
    seedAnnualAttestation();

    const res = await request(app)
      .post(`/api/tenants/${TENANT_ID}/attest-screening`)
      .send({ purposeOfUse: "legitimate_business_need", justification: "too short" });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain("justification");
    expect(H.CALLS).not.toContain("insert:tenant_screenings");
  });

  it("records the per-lookup row with purpose, requesting user, and the CURRENT attestation version", async () => {
    seedAnnualAttestation();

    const res = await request(app)
      .post(`/api/tenants/${TENANT_ID}/attest-screening`)
      .send({ purposeOfUse: "tenant_screening" });

    expect(res.status).toBe(201);
    expect(res.body.screening).toMatchObject({
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      purposeOfUse: "tenant_screening",
      requestingUserId: USER_ID,
      attestationVersion: CURRENT_FCRA_ATTESTATION_VERSION,
    });
  });

  it("full flow: attest-screening THEN the screening write — the attestation row lands strictly first", async () => {
    seedTenant();
    seedAnnualAttestation();

    const attest = await request(app)
      .post(`/api/tenants/${TENANT_ID}/attest-screening`)
      .send({ purposeOfUse: "tenant_screening" });
    expect(attest.status).toBe(201);

    const patch = await request(app)
      .patch(`/api/tenants/${TENANT_ID}`)
      .send({ screeningCreditScore: 612, screeningHasPriorEviction: true });
    expect(patch.status).toBe(200);

    // Ordering pin: the purpose attestation is persisted BEFORE the
    // screening fields update — the §1681b sequence a court would look for.
    const attestIdx = H.CALLS.indexOf("insert:tenant_screenings");
    const writeIdx = H.CALLS.indexOf("update:tenants");
    expect(attestIdx).toBeGreaterThanOrEqual(0);
    expect(writeIdx).toBeGreaterThan(attestIdx);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/tenants/:id/adverse-action — gated, and never claims a send", () => {
  it("refuses without the per-lookup trail → 422; neither the screening row nor the tenant is touched", async () => {
    seedTenant();
    seedAnnualAttestation();

    const res = await request(app).post(`/api/tenants/${TENANT_ID}/adverse-action`).send({});

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("TENANT_SCREENING_NOT_ATTESTED");
    expect(H.CALLS).not.toContain("update:tenant_screenings");
    expect(H.CALLS).not.toContain("update:tenants");
  });

  it("with the trail: records the denial as 'recorded' — adverseActionNoticeSentAt stays unset (nothing lies)", async () => {
    seedTenant();
    seedAnnualAttestation();
    seedScreeningRow();

    const res = await request(app).post(`/api/tenants/${TENANT_ID}/adverse-action`).send({});

    expect(res.status).toBe(201);
    expect(res.body.deliveryStatus).toBe("recorded");
    expect(res.body.message).toContain("manually"); // honest: no send rail exists
    const screening = H.state.tables["tenant_screenings"][0];
    expect(screening.outcome).toBe("denied");
    expect(screening.adverseActionDeliveryStatus).toBe("recorded");
    expect(screening.adverseActionNoticeSentAt).toBeUndefined(); // never stamped without a real send
    expect(H.state.tables["tenants"][0].status).toBe("denied");
    expect(H.state.tables["tenants"][0].adverseActionNoticeSentAt).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/skip-traces — §1681b(a)(2)/(a)(3) purpose gate on consumer-report-adjacent lookups", () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    leadId: 9,
    purposeOfUse: "collection",
    justification: "Locating debtor for collection of delinquent note #123",
    ...extra,
  });

  it("no purpose → 400 with SKIP_TRACE_PURPOSE_REQUIRED and the statute named; no trace row", async () => {
    const res = await request(app).post("/api/skip-traces").send(body({ purposeOfUse: undefined }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(res.body.message).toContain("1681b");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("'tenant_screening' is NOT a permissible skip-trace purpose → 400", async () => {
    const res = await request(app)
      .post("/api/skip-traces")
      .send(body({ purposeOfUse: "tenant_screening" }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("a justification under 10 chars is refused — the audit trail must say WHY", async () => {
    const res = await request(app).post("/api/skip-traces").send(body({ justification: "because" }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(res.body.message).toContain("justification");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("valid purpose + justification but NO annual attestation → 403 FCRA_ATTESTATION_REQUIRED; no trace row", async () => {
    const res = await request(app).post("/api/skip-traces").send(body());

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(res.body.message).toContain("/account/fcra-attestation");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("with the attestation the gate opens — and with no provider the route answers honestly, fabricating nothing", async () => {
    seedAnnualAttestation();

    const res = await request(app).post("/api/skip-traces").send(body());

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("unavailable"); // past the gate, honest about the missing vendor
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled(); // no row, no cost, no fake PII
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/skip-traces — the paid vendor call is debited to the customer (P0, 2026-10-25)", () => {
  const body = { leadId: 9, purposeOfUse: "collection", justification: "Locating debtor for collection of delinquent note #123" };

  it("with a provider configured, ONE skip-trace unit is debited in the purpose-ledger transaction BEFORE the vendor call", async () => {
    seedAnnualAttestation();
    H.traceState.configured = true;
    H.traceState.impl = async () => {
      // The debit must already exist when the vendor is called.
      expect(H.poolDebitMock).toHaveBeenCalledTimes(1);
      return { success: true, source: "batch_skip_tracing", contacts: [{ type: "phone", value: "512-555-0100", confidence: 0.8, isPrimary: true }], creditsUsed: 1 };
    };
    const res = await request(app).post("/api/skip-traces").send(body);
    expect(res.status).toBe(200);
    expect(H.poolDebitMock).toHaveBeenCalledTimes(1);
    expect(H.poolDebitMock.mock.calls[0][0]).toMatchObject({ organizationId: ORG_ID, action: "skip_trace", units: 1 });
    expect(H.traceMock).toHaveBeenCalledTimes(1);
    expect(H.state.tables["purpose_ledger"]).toHaveLength(1);
    expect(H.refundPoolDebitMock).not.toHaveBeenCalled();
  });

  it("a refused debit means no vendor call and no purpose row", async () => {
    seedAnnualAttestation();
    H.traceState.configured = true;
    H.poolDebitMock.mockResolvedValueOnce({ allowed: false, debitedCents: 0, remaining: 0, poolMonthly: 20_000, reason: "pool_exhausted" } as never);
    const res = await request(app).post("/api/skip-traces").send(body);
    expect(res.status).toBe(429);
    expect(H.traceMock).not.toHaveBeenCalled();
    expect(H.state.tables["purpose_ledger"] ?? []).toHaveLength(0);
  });

  it("a lookup that returns nothing gives the credit back", async () => {
    seedAnnualAttestation();
    H.traceState.configured = true;
    const res = await request(app).post("/api/skip-traces").send(body);
    expect(res.status).toBe(200);
    expect(H.poolDebitMock).toHaveBeenCalledTimes(1);
    expect(H.refundPoolDebitMock).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("GET /api/skip-traces* — stored results are released only under a recorded purpose, and the release is ledgered (D2e)", () => {
  const RESULTS = { phones: [{ number: "512-555-0100", type: "mobile", verified: false }] };
  const withPurpose = { id: 1, leadId: 10, results: RESULTS, purposeOfUse: "collection", justification: "collecting note #123 from the borrower", attestationVersion: "v1" };
  const noPurpose = { id: 2, leadId: 11, results: RESULTS, purposeOfUse: null };
  const ledger = () => H.state.tables["purpose_ledger"] ?? [];

  it("GET /api/skip-traces: the purposed trace's results are served and ledgered; the unpurposed one is withheld", async () => {
    H.state.storedTraces = [withPurpose, noPurpose];
    const res = await request(app).get("/api/skip-traces");
    expect(res.status).toBe(200);
    expect(res.body[0].results).toEqual(RESULTS);
    expect(res.body[1].results).toBeNull();
    expect(res.body[1].resultsWithheld).toMatch(/no permissible purpose was recorded/);
    expect(ledger()).toHaveLength(1);
  });

  it("GET /api/skip-traces/:id withholds a trace with no recorded purpose and writes nothing", async () => {
    H.state.storedTraces = [noPurpose];
    const res = await request(app).get("/api/skip-traces/2");
    expect(res.status).toBe(200);
    expect(res.body.results).toBeNull();
    expect(res.body.resultsWithheld).toMatch(/no permissible purpose/);
    expect(ledger()).toHaveLength(0);
  });

  it("GET /api/skip-traces/lead/:leadId serves a purposed trace and writes exactly one skip_trace_result_read row", async () => {
    H.state.storedTraces = [withPurpose];
    const res = await request(app).get("/api/skip-traces/lead/10");
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual(RESULTS);
    expect(ledger()).toEqual([expect.objectContaining({ surface: "skip_trace_result_read", purposeCode: "collection", skipTraceId: 1, leadId: 10, organizationId: ORG_ID })]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/skip-tracing/trace/:leadId — same §1681b gate as /api/skip-traces (ungated until 2026-08-01)", () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    purposeOfUse: "collection",
    justification: "Locating debtor for collection of delinquent note #123",
    ...extra,
  });

  it("no purpose → 400 SKIP_TRACE_PURPOSE_REQUIRED citing §1681b; nothing debited, no lookup, no trace row", async () => {
    seedAnnualAttestation(); // even a fully attested org must claim a purpose per request

    const res = await request(app)
      .post("/api/skip-tracing/trace/9")
      .send(body({ purposeOfUse: undefined }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(res.body.message).toContain("1681b");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
    expect(H.traceMock).not.toHaveBeenCalled(); // no consumer lookup happened
    expect(H.poolDebitMock).not.toHaveBeenCalled(); // refusal costs nothing
  });

  it("a justification under 10 chars is refused — the audit trail must say WHY", async () => {
    seedAnnualAttestation();

    const res = await request(app)
      .post("/api/skip-tracing/trace/9")
      .send(body({ justification: "because" }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(res.body.message).toContain("justification");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
    expect(H.traceMock).not.toHaveBeenCalled();
  });

  it("valid purpose + justification but NO annual attestation → 403 FCRA_ATTESTATION_REQUIRED with the remedy; no trace row", async () => {
    const res = await request(app).post("/api/skip-tracing/trace/9").send(body());

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(res.body.message).toContain("/account/fcra-attestation");
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
    expect(H.traceMock).not.toHaveBeenCalled();
    expect(H.poolDebitMock).not.toHaveBeenCalled();
  });

  it("with the full trail the trace runs and the §1681b audit fields land on the persisted row", async () => {
    seedAnnualAttestation();
    H.traceState.impl = async () => skipTraceProviderHit();

    const res = await request(app).post("/api/skip-tracing/trace/9").send(body());

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(H.storageMock.createSkipTrace).toHaveBeenCalledTimes(1);
    expect(H.storageMock.createSkipTrace.mock.calls[0][0]).toMatchObject({
      organizationId: ORG_ID,
      leadId: 9,
      purposeOfUse: "collection",
      justification: "Locating debtor for collection of delinquent note #123",
      attestingUserId: USER_ID,
      attestationVersion: CURRENT_FCRA_ATTESTATION_VERSION,
    });
    // The gate read the attestation BEFORE the row was written.
    expect(H.CALLS.indexOf("select:fcra_attestations")).toBeGreaterThan(-1);
    expect(H.CALLS.indexOf("select:fcra_attestations")).toBeLessThan(
      H.CALLS.indexOf("storage.createSkipTrace"),
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("POST /api/skip-tracing/batch — gates ONCE, one purpose stamped on every row (ungated until 2026-08-01)", () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    purposeOfUse: "collection",
    justification: "Locating debtors for collection of delinquent notes",
    ...extra,
  });

  it("no purpose → 400 SKIP_TRACE_PURPOSE_REQUIRED; refused before leads are even enumerated", async () => {
    seedAnnualAttestation();
    H.state.leadsList = [batchLead(1), batchLead(2)];

    const res = await request(app)
      .post("/api/skip-tracing/batch")
      .send(body({ purposeOfUse: undefined }));

    expect(res.status).toBe(400);
    expect(res.body.details?.code).toBe("SKIP_TRACE_PURPOSE_REQUIRED");
    expect(res.body.message).toContain("1681b");
    expect(H.storageMock.getLeads).not.toHaveBeenCalled(); // gate precedes selection
    expect(H.poolDebitMock).not.toHaveBeenCalled();
    expect(H.traceMock).not.toHaveBeenCalled();
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("no annual attestation → 403 FCRA_ATTESTATION_REQUIRED; N untraced leads waiting changes nothing", async () => {
    H.state.leadsList = [batchLead(1), batchLead(2)];

    const res = await request(app).post("/api/skip-tracing/batch").send(body());

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("FCRA_ATTESTATION_REQUIRED");
    expect(res.body.message).toContain("/account/fcra-attestation");
    expect(H.poolDebitMock).not.toHaveBeenCalled();
    expect(H.traceMock).not.toHaveBeenCalled();
    expect(H.storageMock.createSkipTrace).not.toHaveBeenCalled();
  });

  it("full trail: ONE gate check covers the batch and EVERY persisted row carries the claimed purpose", async () => {
    seedAnnualAttestation();
    H.state.leadsList = [batchLead(1), batchLead(2)];
    H.traceState.impl = async () => skipTraceProviderHit();

    const res = await request(app).post("/api/skip-tracing/batch").send(body());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 2, traced: 2, failed: 0 });

    // Gate consulted exactly once for the whole batch…
    expect(H.CALLS.filter((c) => c === "select:fcra_attestations")).toHaveLength(1);

    // …and its ONE claimed purpose is stamped on BOTH rows — never N silent
    // lookups under an attestation made for a different purpose.
    expect(H.storageMock.createSkipTrace).toHaveBeenCalledTimes(2);
    for (const [row] of H.storageMock.createSkipTrace.mock.calls) {
      expect(row).toMatchObject({
        organizationId: ORG_ID,
        purposeOfUse: "collection",
        justification: "Locating debtors for collection of delinquent notes",
        attestingUserId: USER_ID,
        attestationVersion: CURRENT_FCRA_ATTESTATION_VERSION,
      });
    }

    // The debits happened after the gate — one unit per attempted lead, each
    // in that lead's own transaction (D2e batch shape 2A).
    expect(H.poolDebitMock).toHaveBeenCalledTimes(2);
    expect(H.poolDebitMock.mock.calls.map((c: Array<{ units: number }>) => c[0].units)).toEqual([1, 1]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe("gate service internals (real fcraAttestation.ts)", () => {
  it("assertSkipTracePermitted validates purpose BEFORE any db read", async () => {
    await expect(
      assertSkipTracePermitted({
        organizationId: ORG_ID,
        userId: USER_ID,
        purposeOfUse: null,
        justification: "a perfectly long justification",
      }),
    ).rejects.toBeInstanceOf(SkipTracePurposeRequiredError);
    expect(H.CALLS).toHaveLength(0); // refused without touching the db
  });

  it("assertSkipTracePermitted returns the live attestation version on success", async () => {
    seedAnnualAttestation();
    const out = await assertSkipTracePermitted({
      organizationId: ORG_ID,
      userId: USER_ID,
      purposeOfUse: "account_review",
      justification: "annual account review of borrower",
    });
    expect(out.attestationVersion).toBe(CURRENT_FCRA_ATTESTATION_VERSION);
  });

  it("getCurrentAttestation: fresh row returned; >365d old or version-superseded → null", async () => {
    seedAnnualAttestation();
    expect(await getCurrentAttestation(ORG_ID, USER_ID)).not.toBeNull();

    H.state.tables = {};
    seedAnnualAttestation({ ageDays: 366 });
    expect(await getCurrentAttestation(ORG_ID, USER_ID)).toBeNull();

    H.state.tables = {};
    seedAnnualAttestation({ version: "2020-01-01-v0" });
    expect(await getCurrentAttestation(ORG_ID, USER_ID)).toBeNull();
  });

  it("assertScreeningPermitted throws typed, coded errors — never a silent pass", async () => {
    await expect(
      assertScreeningPermitted({ organizationId: ORG_ID, userId: USER_ID, tenantId: TENANT_ID }),
    ).rejects.toBeInstanceOf(FcraAttestationStaleError);

    seedAnnualAttestation();
    await expect(
      assertScreeningPermitted({ organizationId: ORG_ID, userId: USER_ID, tenantId: TENANT_ID }),
    ).rejects.toBeInstanceOf(TenantScreeningNotAttestedError);
  });

  it("requirePerLookupRow:false (read-only endpoints) needs only the annual attestation", async () => {
    seedAnnualAttestation();
    await expect(
      assertScreeningPermitted({
        organizationId: ORG_ID,
        userId: USER_ID,
        tenantId: TENANT_ID,
        requirePerLookupRow: false,
      }),
    ).resolves.toBeUndefined();
    expect(H.CALLS).not.toContain("select:tenant_screenings");
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Source-level pins — enumerate every WRITER of the sensitive data so an
// unguarded sibling cannot appear silently (this repo's repeated defect).
// The enumeration is anchored on the ACTION (the persisted write), never on
// the gate: a ratchet that scans callers of assert*Permitted is structurally
// blind to a new writer that simply never calls the gate — exactly how the
// /api/skip-tracing endpoints shipped ungated. Comments are stripped before
// matching.
// ═══════════════════════════════════════════════════════════════════════════

const ROOT = path.resolve(__dirname, "../..");

function serverFilesMatching(re: RegExp): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        if (re.test(stripComments(fs.readFileSync(full, "utf8")))) {
          hits.push(path.relative(ROOT, full));
        }
      }
    }
  };
  walk(path.join(ROOT, "server"));
  return hits.sort();
}

describe("writer enumeration for consumer-report rows (action-anchored ratchet)", () => {
  // INVERTED 2026-08-01: the previous version of this test enumerated callers
  // of the GATE (/assert(?:Screening|SkipTrace)Permitted\(/), which passed
  // green while server/routes-skip-tracing.ts wrote consumer-report rows with
  // no gate at all — the enumeration could not see a writer that never called
  // it. These pins enumerate writers of storage.createSkipTrace (the ACTION),
  // so a new ungated writer FAILS here instead of sailing past.
  it("storage.createSkipTrace is written from exactly the two known route files", () => {
    expect(
      serverFilesMatching(/storage\.createSkipTrace\(/),
      "The set of files persisting skip-trace rows changed. A writer ADDED performs " +
        "consumer-report lookups (15 U.S.C. §1681b) — it must call assertSkipTracePermitted " +
        "BEFORE the write, and this suite must cover its refusal + success paths. A writer " +
        "REMOVED: verify the endpoint is gone, not merely its persistence.",
    ).toEqual(["server/routes-leads.ts", "server/routes-skip-tracing.ts"]);
  });

  it("every file that writes a skip-trace row calls the §1681b gate", () => {
    const writers = serverFilesMatching(/storage\.createSkipTrace\(/);
    expect(writers.length).toBeGreaterThan(0);
    for (const writer of writers) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, writer), "utf8"));
      expect(
        src.includes("assertSkipTracePermitted"),
        `${writer} persists consumer-report rows but never calls assertSkipTracePermitted — ` +
          "an FCRA §1681b lookup with no permissible-purpose gate. Gate it before the write.",
      ).toBe(true);
    }
  });

  it("routes-skip-tracing: both POST handlers gate before debiting or persisting", () => {
    const src = stripComments(
      fs.readFileSync(path.join(ROOT, "server/routes-skip-tracing.ts"), "utf8"),
    );
    const traceStart = src.indexOf('router.post("/trace/:leadId"');
    const batchStart = src.indexOf('router.post("/batch"');
    const statsStart = src.indexOf('router.get("/stats"');
    expect(traceStart).toBeGreaterThan(-1);
    expect(batchStart).toBeGreaterThan(traceStart);
    expect(statsStart).toBeGreaterThan(batchStart);
    for (const handler of [src.slice(traceStart, batchStart), src.slice(batchStart, statsStart)]) {
      const gateIdx = handler.indexOf("gateSkipTracePermitted");
      // The debit is taken inside fundSkipTraceLookups (D2e Option B: debit +
      // purpose rows in one transaction), so the gate must precede that call.
      const debitIdx = handler.indexOf("fundSkipTraceLookups(");
      const persistIdx = handler.indexOf("persistTraceResult");
      expect(gateIdx).toBeGreaterThan(-1);
      expect(debitIdx).toBeGreaterThan(-1);
      expect(persistIdx).toBeGreaterThan(-1);
      expect(gateIdx).toBeLessThan(debitIdx); // a refusal never costs a credit
      expect(gateIdx).toBeLessThan(persistIdx); // …and never lands a row
    }
  });

  // Rewritten 2026-12-21 (Cure 3, PR #1593): DSAR erasure of a rental tenant
  // (server/services/gdprService.ts) now CLEARS the tenant row's screening
  // result once its retention window lapses. Clearing is not a consumer-report
  // write, so it needs no §1681b gate — but only if clearing is ALL it does.
  // The population stays enumerated, and the second file is pinned to
  // null-only assignments, so a value written there still fails here.
  const SCREENING_SETTERS = ["server/routes-rentals.ts"];
  const SCREENING_CLEARERS = ["server/services/gdprService.ts"];

  it("tenant screening columns are named by exactly the gated writer and the erasure clearer", () => {
    expect(
      serverFilesMatching(/screeningCreditScore/),
      "A NEW server file touches tenant screening fields. Every write to screening data must go " +
        "through assertScreeningPermitted BEFORE the write (15 U.S.C. §1681b) — gate it and extend this suite.",
    ).toEqual([...SCREENING_SETTERS, ...SCREENING_CLEARERS].sort());
  });

  it("the erasure clearer only ever assigns null to a screening column", () => {
    for (const file of SCREENING_CLEARERS) {
      const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
      // The population is the schema's own screening columns on `tenants`,
      // so a column added there is covered without editing this test.
      const columns = Object.keys(getTableColumns(tenantsTable)).filter((k) => k.startsWith("screening"));
      expect(columns.length).toBeGreaterThanOrEqual(6);
      const re = new RegExp(`\\b(${columns.join("|")})\\s*:\\s*([^,}\\n]+)`, "g");
      const assignments = [...src.matchAll(re)].map((m) => [m[0], m[1], m[2].trim()]);
      // Vacuity, per column: the erasure clears every one, so every one must
      // be found, or the scan has stopped reading the file.
      for (const col of columns) {
        expect(assignments.some((a) => a[1] === col), `${file}: no assignment of ${col} found — the scan has gone blind, or erasure stopped clearing it`).toBe(true);
      }
      for (const [text, , value] of assignments) {
        expect(value, `${file}: \`${text}\` writes a screening value — only the gated writer may`).toBe("null");
      }
      // No snake_case write through raw SQL, and no spread into a tenants write.
      expect(src).not.toMatch(/screening_\w+\s*=/);
      expect(src).not.toMatch(/insert\(tenants\)/);
      expect(src).not.toMatch(/update\(tenants\)\s*\.set\(\s*\{\s*\.\.\./);
    }
  });

  it("routes-rentals: the gate call precedes the tenants update in source", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-rentals.ts"), "utf8"));
    const gateIdx = src.indexOf("assertScreeningPermitted");
    const writeIdx = src.indexOf("db.update(tenants)");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(writeIdx);
  });

  it("routes-leads: the skip-trace gate precedes the trace-row write in source", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-leads.ts"), "utf8"));
    const handler = src.slice(src.indexOf('api.post("/api/skip-traces"'));
    const gateIdx = handler.indexOf("assertSkipTracePermitted");
    const writeIdx = handler.indexOf("storage.createSkipTrace");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(writeIdx);
  });

  it("statute register fcra.permissible-purpose: POST /api/tenants CREATE gates screening fields (gap closed, audit F-15-1)", () => {
    // Formerly a KNOWN GAP: the tenant-create handler inserted
    // screeningCreditScore et al. with NO assertScreeningPermitted call, so an
    // operator could record consumer-report data with zero purpose attestation
    // by creating instead of patching. Audit F-15-1 closed it — the create path
    // now runs the same gate as PATCH before the insert. This rewrite (per the
    // original test's own instruction) pins the gate's PRESENCE and ORDERING so
    // the gap cannot silently reopen.
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-rentals.ts"), "utf8"));
    const start = src.indexOf('app.post("/api/tenants"');
    const end = src.indexOf('app.patch("/api/tenants/:id"');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const createHandler = src.slice(start, end);
    expect(createHandler).toContain("screeningCreditScore");
    // The gate is now present AND precedes the tenant insert (refuse-before-write).
    const gateIdx = createHandler.indexOf("assertScreeningPermitted");
    const writeIdx = createHandler.indexOf("db.insert(tenants)");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(writeIdx).toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(writeIdx);
  });
});
