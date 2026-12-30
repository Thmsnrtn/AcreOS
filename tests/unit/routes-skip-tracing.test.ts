/**
 * Wave A "Nothing lies" — skip tracing routes.
 *
 * Verifies the honest contract of server/routes-skip-tracing.ts with a
 * fully mocked storage layer (no DATABASE_URL needed):
 *   1. Stats are derived from real trace rows (traced/untraced/foundRate),
 *      with foundRate null (never a fabricated 0%) when nothing finished.
 *   2. Batch traces ONLY untraced leads (finished skip_traces rows are the
 *      marker) and consecutive runs ADVANCE past the first page instead of
 *      re-tracing (and re-charging) the same leads.
 *   3. Single + batch results are persisted via createSkipTrace and the
 *      primary phone/email are written back onto the lead — but never over
 *      operator-entered contact info.
 *   4. Provider failure on the single-trace path refunds the debit and
 *      returns an honest 503 instead of a fabricated empty result.
 *
 * FCRA note (2026-08-01): both POST endpoints now require purposeOfUse +
 * justification and a current annual attestation (the §1681b gate from
 * routes-leads.ts). The gate module is mocked PERMISSIVE here so this suite
 * keeps pinning the tracing mechanics; the gate's refusals, attestation TTL,
 * once-per-batch semantics, and audit-field stamping are pinned for real in
 * tests/unit/fcraPermissiblePurposeGate.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

// ── Mocks (before importing the module under test) ──────────────────────────

// The caller here sees every lead; the assigned-only rule has its own suites (paxAssignedOnlyLeads and assignedOnlyLeadRoutes, realdb).
vi.mock("../../server/utils/assignedLeadScope", () => ({ assignedLeadScopeForRequest: vi.fn(async () => undefined) }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/middleware/rateLimit", () => ({
  createRateLimiter: () => (_req: any, _res: any, next: any) => next(),
}));

// Permissive gate double — see the FCRA note in the header. The route
// imports this module dynamically; the error classes must exist for its
// instanceof refusal mapping.
vi.mock("../../server/services/fcraAttestation", () => {
  class SkipTracePurposeRequiredError extends Error {
    readonly code = "SKIP_TRACE_PURPOSE_REQUIRED" as const;
  }
  class FcraAttestationStaleError extends Error {
    readonly code = "FCRA_ATTESTATION_REQUIRED" as const;
  }
  return {
    SkipTracePurposeRequiredError,
    FcraAttestationStaleError,
    assertSkipTracePermitted: vi.fn(async () => ({ attestationVersion: "test-attestation-v1" })),
    // Same wire shapes as the real helper (which the FCRA gate suite pins);
    // never reached here because the assert double above always resolves.
    respondFcraRefusal: (res: any, err: unknown): boolean => {
      if (err instanceof SkipTracePurposeRequiredError) {
        res.status(400).json({ error: "BAD_REQUEST", message: err.message, details: { code: err.code }, statusCode: 400 });
        return true;
      }
      if (err instanceof FcraAttestationStaleError) {
        res.status(403).json({ error: "FCRA_ATTESTATION_REQUIRED", message: err.message, statusCode: 403 });
        return true;
      }
      return false;
    },
  };
});

// In-memory data the storage mock serves. Tests reset these in beforeEach.
type FakeLead = {
  id: number;
  firstName: string;
  lastName: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
};
type FakeTrace = { id: number; leadId: number | null; status: string };

let LEADS: FakeLead[] = [];
let TRACES: FakeTrace[] = [];
let nextTraceId = 1;
const createSkipTraceMock = vi.fn(async (row: any) => {
  const created = { id: nextTraceId++, ...row };
  // Persisting the row is what marks the lead "traced" — the batch filter
  // reads it back through getSkipTraces on the next request.
  TRACES.push({ id: created.id, leadId: row.leadId ?? null, status: row.status });
  return created;
});
const updateLeadMock = vi.fn(async (id: number, updates: any) => {
  const lead = LEADS.find((l) => l.id === id)!;
  Object.assign(lead, updates);
  return lead;
});

vi.mock("../../server/storage", () => ({
  storage: {
    getLeads: vi.fn(async () => LEADS),
    getLead: vi.fn(async (_orgId: number, id: number) => LEADS.find((l) => l.id === id)),
    getSkipTraces: vi.fn(async () => TRACES),
    createSkipTrace: (...args: any[]) => createSkipTraceMock(...(args as [any])),
    updateLead: (...args: any[]) => updateLeadMock(...(args as [number, any])),
  },
}));

/** Per-test: refuse the debit whose externalEventId matches (a pool refusal for one lead). */
let refuseDebitIf: (externalEventId: string) => boolean = () => false;
const poolDebitMock = vi.fn(async ({ units, externalEventId }: { units: number; tx?: unknown; externalEventId?: string }) =>
  refuseDebitIf(externalEventId ?? "")
    ? { allowed: false, debitedCents: 0, remaining: 0, poolMonthly: 20_000 }
    : { allowed: true, debitedCents: units * 20, remaining: 10_000, poolMonthly: 20_000 },
);
const refundPoolDebitMock = vi.fn(async () => ({}));

// D2e Option B: the debit and the purpose rows run in ONE transaction
// (server/services/skipTraceFunding.ts). The stand-in records whether the
// transaction committed or rolled back, so a test can tell a refund from a
// rollback.
const txState = { committed: 0, rolledBack: 0 };
/** Commit / rollback / vendor-call order, so a test can prove each lookup follows its own commit. */
let EVENTS: string[] = [];
vi.mock("../../server/db", () => ({
  db: {},
  withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    try {
      const out = await fn({ tx: true });
      txState.committed++;
      EVENTS.push("commit");
      return out;
    } catch (err) {
      txState.rolledBack++;
      EVENTS.push("rollback");
      throw err;
    }
  },
}));
vi.mock("../../server/services/creditPool", () => ({
  poolDebit: (...args: any[]) => poolDebitMock(...(args as [any])),
  refundPoolDebit: (...args: any[]) => refundPoolDebitMock(...(args as [any])),
  poolRefusalDetails: vi.fn(() => ({ reason: "pool_exhausted" })),
}));

// D2e purpose ledger — per-test behavior via recordPurposeImpl.
let recordPurposeImpl: (e: any) => Promise<any>;
const recordPurposeMock = vi.fn((e: any, _tx?: unknown) => recordPurposeImpl(e));
vi.mock("../../server/services/purposeLedger", () => ({
  recordPurpose: (...args: any[]) => recordPurposeMock(args[0], args[1]),
}));

// Provider mock — per-test behavior via traceImpl.
let traceImpl: (input: any, orgId?: number) => Promise<any>;
const traceMock = vi.fn((input: any, orgId?: number, _purpose?: unknown) => {
  EVENTS.push(`trace:${input?.lastName}`);
  return traceImpl(input, orgId);
});

// DEFECT-0171: the batch selection and the stats counts are SQL over the
// whole book (server/storage/skipTraceBook.ts), proven against a real
// database in tests/unit/skipTraceReadsWholeBook.realdb.test.ts. Here the
// reader is a stand-in over the in-memory LEADS / TRACES, so a trace this
// suite persists still drops its lead out of the next selection.
const FINISHED = new Set(["completed", "no_results"]);
const tracedIds = (statuses: Set<string>) =>
  new Set(TRACES.filter((t) => t.leadId != null && statuses.has(t.status)).map((t) => t.leadId as number));
vi.mock("../../server/storage/skipTraceBook", () => ({
  untracedLeadsForSkipTrace: vi.fn(async (_orgId: number, cap: number) => {
    const traced = tracedIds(FINISHED);
    const untraced = LEADS.filter((l) => !traced.has(l.id));
    return { batch: untraced.slice(0, cap), untracedTotal: untraced.length };
  }),
  skipTraceLeadCounts: vi.fn(async () => {
    const traced = tracedIds(FINISHED);
    const found = tracedIds(new Set(["completed"]));
    return {
      totalLeads: LEADS.length,
      tracedCount: LEADS.filter((l) => traced.has(l.id)).length,
      foundCount: LEADS.filter((l) => found.has(l.id)).length,
    };
  }),
}));

vi.mock("../../server/services/skipTracingService", () => ({
  skipTracingService: {
    trace: (...args: any[]) => traceMock(...(args as [any, number, unknown])),
    isConfigured: vi.fn(() => true),
  },
}));

// ── Module under test ───────────────────────────────────────────────────────

import router, {
  deriveSkipTraceStats,
  buildLeadWriteBack,
  toStoredResults,
} from "../../server/routes-skip-tracing";
import type { SkipTraceResult } from "../../server/services/skipTracingService";

const ORG_ID = 42;
const USER_ID = "user-1";

// Required §1681b fields on every POST (the gate itself is mocked permissive
// here — see header note).
const FCRA_BODY = {
  purposeOfUse: "collection",
  justification: "Locating debtor for collection of delinquent note",
};

function makeApp(userId = USER_ID) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = { id: userId };
    req.organization = { id: ORG_ID, name: "Test Org", ownerId: USER_ID };
    req.organizationId = ORG_ID;
    next();
  });
  app.use("/api/skip-tracing", router);
  return app;
}

function lead(id: number, overrides: Partial<FakeLead> = {}): FakeLead {
  return {
    id,
    firstName: "Lead",
    lastName: `Number${id}`,
    phone: null,
    email: null,
    address: `${id} Main St`,
    city: "Austin",
    state: "TX",
    zip: "78701",
    ...overrides,
  };
}

function providerHit(overrides: Partial<SkipTraceResult> = {}): SkipTraceResult {
  return {
    success: true,
    source: "batch_skip_tracing",
    contacts: [
      { type: "phone", value: "512-555-0100", confidence: 0.8, isPrimary: true, lineType: "mobile" },
      { type: "email", value: "owner@example.com", confidence: 0.7, isPrimary: true },
    ],
    creditsUsed: 1,
    ...overrides,
  };
}

const providerMiss = (): SkipTraceResult => ({
  success: true,
  source: "batch_skip_tracing",
  contacts: [],
});

beforeEach(() => {
  recordPurposeMock.mockClear();
  recordPurposeImpl = async () => ({ ledgerId: 101, surface: "skip_trace_call" });
  LEADS = [];
  TRACES = [];
  nextTraceId = 1;
  traceImpl = async () => providerHit();
  refuseDebitIf = () => false;
  EVENTS = [];
  txState.committed = 0;
  txState.rolledBack = 0;
  vi.clearAllMocks();
});

// ── Pure helpers ────────────────────────────────────────────────────────────

// The untraced-lead selection rule (only completed | no_results mark a lead
// traced; the batch excludes traced leads, newest first, capped) moved to SQL
// and is pinned against a real database in
// tests/unit/skipTraceReadsWholeBook.realdb.test.ts.

describe("deriveSkipTraceStats", () => {
  it("derives the contract from the measured counts", () => {
    // 4 leads; 1 completed + 1 no_results finished; 1 found.
    const stats = deriveSkipTraceStats({ totalLeads: 4, tracedCount: 2, foundCount: 1 }, true);
    expect(stats).toEqual({
      configured: true,
      totalLeads: 4,
      tracedCount: 2,
      untracedCount: 2,
      foundCount: 1,
      foundRate: 50,
    });
  });

  it("reports foundRate as null (not a fabricated 0%) when nothing finished", () => {
    const stats = deriveSkipTraceStats({ totalLeads: 1, tracedCount: 0, foundCount: 0 }, false);
    expect(stats.tracedCount).toBe(0);
    expect(stats.foundRate).toBeNull();
    expect(stats.configured).toBe(false);
  });
});

describe("buildLeadWriteBack", () => {
  it("fills empty phone/email from the primary contacts", () => {
    const updates = buildLeadWriteBack({ phone: null, email: null }, providerHit());
    expect(updates).toEqual({ phone: "512-555-0100", email: "owner@example.com" });
  });

  it("never overwrites operator-entered contact info", () => {
    const updates = buildLeadWriteBack(
      { phone: "111-222-3333", email: "existing@example.com" },
      providerHit(),
    );
    expect(updates).toEqual({});
  });
});

describe("toStoredResults", () => {
  it("never mints verified:true", () => {
    const { results, hasAny } = toStoredResults(providerHit());
    expect(hasAny).toBe(true);
    expect(results.phones?.every((p) => p.verified === false)).toBe(true);
    expect(results.emails?.every((e) => e.verified === false)).toBe(true);
  });

  it("reports hasAny false on an empty result", () => {
    expect(toStoredResults(providerMiss()).hasAny).toBe(false);
  });
});

// ── GET /stats ──────────────────────────────────────────────────────────────

describe("GET /api/skip-tracing/stats", () => {
  it("returns the derived contract from real records", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    TRACES = [
      { id: 1, leadId: 1, status: "completed" },
      { id: 2, leadId: 2, status: "no_results" },
    ];
    const res = await request(makeApp()).get("/api/skip-tracing/stats");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      configured: true,
      totalLeads: 3,
      tracedCount: 2,
      untracedCount: 1,
      foundCount: 1,
      foundRate: 50,
    });
  });
});

// ── POST /trace/:leadId ─────────────────────────────────────────────────────

// Same scope as POST /api/skip-traces, which runs the same lookup (founder decision 2026-12-28).
describe("someone whose role may not look people up", () => {
  it.each(["trace/1", "batch"])("POST /api/skip-tracing/%s is refused before any charge or lookup", async (route) => {
    LEADS = [lead(1)];
    const res = await request(makeApp("someone-else")).post(`/api/skip-tracing/${route}`).send(FCRA_BODY);
    expect(res.status).toBe(403);
    expect([EVENTS, TRACES]).toEqual([[], []]);
    expect(recordPurposeMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/skip-tracing/trace/:leadId", () => {
  it("D2e: writes ONE purpose-ledger row carrying the declared purpose and the debit, and hands its receipt to the vendor call", async () => {
    LEADS = [lead(7)];
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(recordPurposeMock).toHaveBeenCalledTimes(1);
    expect(recordPurposeMock.mock.calls[0][0]).toMatchObject({
      surface: "skip_trace_call",
      purposeCode: FCRA_BODY.purposeOfUse,
      justification: FCRA_BODY.justification,
      leadId: 7,
      meteringRef: expect.stringMatching(/^skip:trace:\d+:7:\d+#/),
    });
    expect(traceMock.mock.calls[0][2]).toEqual({ ledgerId: 101, surface: "skip_trace_call" });
  });

  it("FALSIFICATION (D2e Option B): a failed ledger write rolls the debit back in the same transaction — no refund needed, no vendor call", async () => {
    LEADS = [lead(7)];
    recordPurposeImpl = async () => {
      throw new Error("ledger down");
    };
    traceMock.mockClear();
    refundPoolDebitMock.mockClear();
    txState.committed = 0;
    txState.rolledBack = 0;
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/Nothing was charged/);
    expect(traceMock).not.toHaveBeenCalled();
    // The debit was taken inside the transaction that rolled back.
    expect(poolDebitMock.mock.calls.at(-1)?.[0].tx).toEqual({ tx: true });
    expect(txState.rolledBack).toBe(1);
    expect(txState.committed).toBe(0);
    expect(refundPoolDebitMock).not.toHaveBeenCalled();
  });

  it("D2e Option B: the debit and the purpose row are written through the same transaction", async () => {
    LEADS = [lead(7)];
    poolDebitMock.mockClear();
    recordPurposeMock.mockClear();
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(200);
    const debitTx = poolDebitMock.mock.calls[0][0].tx;
    expect(debitTx).toEqual({ tx: true });
    expect(recordPurposeMock.mock.calls[0][1]).toBe(debitTx);
  });

  it("persists the trace and writes contacts back onto the lead", async () => {
    LEADS = [lead(7)];
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);

    expect(res.status).toBe(200);
    expect(res.body.leadId).toBe(7);
    expect(res.body.status).toBe("completed");
    expect(res.body.phones).toEqual([
      { number: "512-555-0100", lineType: "mobile", confidence: 0.8, doNotCall: false },
    ]);
    expect(res.body.emails).toEqual([{ address: "owner@example.com", confidence: 0.7 }]);
    expect(res.body.leadUpdated).toEqual({ phone: true, email: true });

    // Trace row persisted — the marker stats + batch filtering read — and it
    // carries the §1681b audit fields the gate yielded.
    expect(createSkipTraceMock).toHaveBeenCalledTimes(1);
    expect(createSkipTraceMock.mock.calls[0][0]).toMatchObject({
      organizationId: ORG_ID,
      leadId: 7,
      status: "completed",
      provider: "batch_skip_tracing",
      purposeOfUse: FCRA_BODY.purposeOfUse,
      justification: FCRA_BODY.justification,
      attestingUserId: USER_ID,
      attestationVersion: "test-attestation-v1",
    });

    // Write-back landed on the fields the rest of the app reads.
    expect(updateLeadMock).toHaveBeenCalledWith(
      7,
      { phone: "512-555-0100", email: "owner@example.com" },
      ORG_ID,
    );
    expect(LEADS[0].phone).toBe("512-555-0100");
    expect(LEADS[0].email).toBe("owner@example.com");
  });

  it("does not overwrite existing lead contact info", async () => {
    LEADS = [lead(7, { phone: "111-222-3333", email: "kept@example.com" })];
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body.leadUpdated).toEqual({ phone: false, email: false });
    expect(updateLeadMock).not.toHaveBeenCalled();
    expect(LEADS[0].phone).toBe("111-222-3333");
  });

  it("records no_results honestly when the provider finds nothing", async () => {
    LEADS = [lead(7)];
    traceImpl = async () => providerMiss();
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("no_results");
    expect(createSkipTraceMock.mock.calls[0][0]).toMatchObject({ status: "no_results", costCents: 0 });
    expect(updateLeadMock).not.toHaveBeenCalled();
  });

  it("refunds the debit and returns 503 when the provider fails", async () => {
    LEADS = [lead(7)];
    traceImpl = async () => ({ success: false, source: "none", contacts: [], error: "No skip tracing provider configured." });
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("SERVICE_UNAVAILABLE");
    expect(refundPoolDebitMock).toHaveBeenCalledTimes(1);
    expect(createSkipTraceMock).not.toHaveBeenCalled();
  });

  it("refunds the debit when the result cannot be saved, like the batch route does", async () => {
    // The customer gets a 500 and no contacts, so they did not get the lookup
    // they paid for. The batch route already refunds a lead whose persist
    // throws; the single route used to keep the charge.
    LEADS = [lead(7)];
    createSkipTraceMock.mockImplementationOnce(async () => {
      throw new Error("skip_traces insert failed");
    });
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(500);
    expect(res.body.phones).toBeUndefined();
    expect(refundPoolDebitMock).toHaveBeenCalledTimes(1);
    expect(refundPoolDebitMock).toHaveBeenCalledWith(expect.objectContaining({
      amountCents: 20,
      originalEventId: expect.stringMatching(/^skip:trace:\d+:7:/),
    }));
  });

  it("keeps the charge when the result is saved (no refund on success)", async () => {
    LEADS = [lead(7)];
    const res = await request(makeApp()).post("/api/skip-tracing/trace/7").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(refundPoolDebitMock).not.toHaveBeenCalled();
  });

  it("404s a missing lead without debiting", async () => {
    const res = await request(makeApp()).post("/api/skip-tracing/trace/999").send(FCRA_BODY);
    expect(res.status).toBe(404);
    expect(poolDebitMock).not.toHaveBeenCalled();
  });
});

// ── POST /batch ─────────────────────────────────────────────────────────────

describe("POST /api/skip-tracing/batch", () => {
  it("traces ONLY untraced leads and debits exactly one unit per attempted lead", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    TRACES = [{ id: 1, leadId: 2, status: "completed" }]; // lead 2 already traced

    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 2, traced: 2, found: 2, failed: 0, untracedRemaining: 0 });

    // The already-traced lead was never re-traced (no re-charge).
    const tracedNames = traceMock.mock.calls.map(([input]) => input.lastName);
    expect(tracedNames).toEqual(["Number1", "Number3"]);
    // Per lead (D2e 2A): one debit of one unit per attempted lead, each under its own key.
    expect(poolDebitMock).toHaveBeenCalledTimes(2);
    expect(poolDebitMock.mock.calls.map(([a]) => a.units)).toEqual([1, 1]);
    const keys = poolDebitMock.mock.calls.map(([a]) => (a as { externalEventId?: string }).externalEventId);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toMatch(/:1$/);
    expect(keys[1]).toMatch(/:3$/);
  });

  it("advances past the first page on consecutive runs", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    const app = makeApp();

    const first = await request(app).post("/api/skip-tracing/batch").send({ ...FCRA_BODY, limit: 2 });
    expect(first.body).toMatchObject({ requested: 2, traced: 2, untracedRemaining: 1 });
    expect(traceMock.mock.calls.map(([i]) => i.lastName)).toEqual(["Number1", "Number2"]);

    traceMock.mockClear();
    const second = await request(app).post("/api/skip-tracing/batch").send({ ...FCRA_BODY, limit: 2 });
    // NOT the same first page — leads 1-2 now carry finished trace rows.
    expect(second.body).toMatchObject({ requested: 1, traced: 1, untracedRemaining: 0 });
    expect(traceMock.mock.calls.map(([i]) => i.lastName)).toEqual(["Number3"]);
  });

  it("writes batch results back onto each lead", async () => {
    LEADS = [lead(1), lead(2, { phone: "kept" })];
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(LEADS[0].phone).toBe("512-555-0100");
    expect(LEADS[0].email).toBe("owner@example.com");
    expect(LEADS[1].phone).toBe("kept"); // never overwritten
    expect(LEADS[1].email).toBe("owner@example.com");
    expect(createSkipTraceMock).toHaveBeenCalledTimes(2);
  });

  it("returns an honest zero without debiting when nothing is untraced", async () => {
    LEADS = [lead(1)];
    TRACES = [{ id: 1, leadId: 1, status: "no_results" }];
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 0, traced: 0, found: 0, untracedRemaining: 0 });
    expect(poolDebitMock).not.toHaveBeenCalled();
    expect(traceMock).not.toHaveBeenCalled();
  });

  it("refunds units for failed lookups and reports them", async () => {
    LEADS = [lead(1), lead(2)];
    traceImpl = async (input) =>
      input.lastName === "Number1"
        ? providerHit()
        : { success: false, source: "none", contacts: [], error: "provider down" };

    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.body).toMatchObject({ requested: 2, traced: 1, found: 1, failed: 1, untracedRemaining: 1 });
    // Per lead: exactly the failed lead's OWN debit (1 unit, 20c) is refunded, under its own key.
    expect(refundPoolDebitMock).toHaveBeenCalledTimes(1);
    expect(refundPoolDebitMock.mock.calls[0][0]).toMatchObject({ amountCents: 20, originalEventId: expect.stringMatching(/:2$/) });
    expect(res.body.creditPool.debitedCents).toBe(20);
  });

  // ── Per-lead isolation (D2e batch shape 2A, Tom-approved 2026-10-26) ──────

  it("per lead: each lead's debit + purpose row commit in that lead's own transaction, and its vendor call follows that commit", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(EVENTS).toEqual(["commit", "trace:Number1", "commit", "trace:Number2", "commit", "trace:Number3"]);
    // Each purpose row rode the transaction its own debit was taken in, one lead per row.
    expect(recordPurposeMock.mock.calls.map(([e]) => e.leadId)).toEqual([1, 2, 3]);
    recordPurposeMock.mock.calls.forEach(([e, tx], i) => {
      expect(tx).toBe(poolDebitMock.mock.calls[i][0].tx);
      expect(e.meteringRef).toMatch(new RegExp(`^skip:batch:${ORG_ID}:\\d+:${e.leadId}#`));
    });
  });

  it("a ledger failure on one lead rolls back only that lead: no lookup for it, the others run", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    recordPurposeImpl = async (e) => {
      if (e.leadId === 2) throw new Error("ledger down");
      return { ledgerId: 100 + e.leadId, surface: "skip_trace_call" };
    };
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 3, traced: 2, failed: 0, unrecorded: 1 });
    expect(traceMock.mock.calls.map(([i]) => i.lastName)).toEqual(["Number1", "Number3"]);
    // Lead 2's debit was taken inside the transaction that rolled back — no debit without a row.
    expect(EVENTS).toEqual(["commit", "trace:Number1", "rollback", "commit", "trace:Number3"]);
    expect(refundPoolDebitMock).not.toHaveBeenCalled();
    expect(res.body.creditPool.debitedCents).toBe(40);
    expect(createSkipTraceMock.mock.calls.map(([r]) => r.leadId)).toEqual([1, 3]);
  });

  it("a pool refusal on one lead does not block the others, and writes no purpose row for it", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    refuseDebitIf = (key) => key.endsWith(":2");
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 3, traced: 2, refused: 1 });
    expect(traceMock.mock.calls.map(([i]) => i.lastName)).toEqual(["Number1", "Number3"]);
    // No ledger row without a debit.
    expect(recordPurposeMock.mock.calls.map(([e]) => e.leadId)).toEqual([1, 3]);
    expect(res.body.creditPool.debitedCents).toBe(40);
  });

  it("a pool refusal for EVERY lead is a 429 with nothing run", async () => {
    LEADS = [lead(1), lead(2)];
    refuseDebitIf = () => true;
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(429);
    expect(traceMock).not.toHaveBeenCalled();
    expect(recordPurposeMock).not.toHaveBeenCalled();
  });

  it("a thrown lookup on one lead refunds only that lead and the rest still run", async () => {
    LEADS = [lead(1), lead(2), lead(3)];
    traceImpl = async (input) => {
      if (input.lastName === "Number1") throw new Error("vendor exploded");
      return providerHit();
    };
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send(FCRA_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requested: 3, traced: 2, failed: 1 });
    expect(refundPoolDebitMock).toHaveBeenCalledTimes(1);
    expect(refundPoolDebitMock.mock.calls[0][0]).toMatchObject({ amountCents: 20, originalEventId: expect.stringMatching(/:1$/) });
  });

  it("rejects a non-positive limit", async () => {
    LEADS = [lead(1)];
    const res = await request(makeApp()).post("/api/skip-tracing/batch").send({ ...FCRA_BODY, limit: 0 });
    expect(res.status).toBe(400);
  });
});
