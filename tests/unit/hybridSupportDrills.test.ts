/**
 * Hybrid (land + notes) — the support drill set for bar item (e),
 * deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/hybrid-support-drills.md. Every leg runs the REAL
 * code the product runs at the land/notes seam; only the data source is
 * mocked (`db`, keyed by table name, and the storage facade's few row
 * reads) and the clock is pinned to 2026-12-19:
 *
 *   Drill 1 (money moment): "Finance says none of my notes are late, but
 *   the note I bought on a parcel is a month behind." The real GET
 *   /api/finance/delinquency handler keeps the serviced book's top-level
 *   figures as they were (0 late, $0 at risk) and carries the acquired book
 *   beside them under its own label: 1 late note, $17,850 at risk, derived
 *   live from its next payment date. The two books are never summed, and a
 *   note with no determinable due date is counted neither late nor current.
 *
 *   Drill 2 (stuck moment): "Close & carry won't make my note." The real
 *   POST /api/notes/from-deal/:dealId handler refuses a closed deal that
 *   records no rate or term, names both missing terms, and creates nothing
 *   (H-DEF-2); given the terms by the operator, the same deal carries into
 *   a pending note linked to its deal; a deal that has not closed is
 *   refused in words.
 *
 *   Drill 3 ("Pax told me X"): "Pax said my bought note is current, but the
 *   borrower missed last month." The support read
 *   get_note_delinquency_ladder_view derives the stage live (32 days past
 *   due, "30–59 days") while the stored day count and the last recorded
 *   stage still say current, and it reports that disagreement instead of
 *   hiding it (H-DEF-3). The resolver leg is
 *   hybridSupportDrillsResolver.test.ts.
 *
 *   Drill 4 (data-wrong): "I deleted the wrong parcel." The real DELETE
 *   /api/properties/:id handler refuses to delete a parcel that still
 *   secures a live serviced note, naming the note, with the structured code
 *   PROPERTY_SECURES_LIVE_NOTE, and deletes nothing (H-DEF-1); a parcel whose
 *   only note is paid off deletes; another account's parcel is a 404.
 *
 * Fixtures are synthetic (`HYB-*` labels, org id 191 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = resolve(__dirname, "../..");

const H = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  tables: [] as string[],
  writes: [] as string[],
  storageCalls: [] as string[],
  property: null as Record<string, unknown> | null,
  deal: null as Record<string, unknown> | null,
  createdNotes: [] as Array<Record<string, unknown>>,
  servicedNotes: [] as Array<Record<string, unknown>>,
  servicedPayments: [] as Array<Record<string, unknown>>,
  retracted: [] as Array<[number, number]>,
}));

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); H.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      for: () => chain,
      then: (res: any, rej: any) => Promise.resolve(H.rows[table] ?? []).then(res, rej),
    };
    return chain;
  };
  const refuse = (kind: string) => () => { H.writes.push(kind); throw new Error(`no ${kind} in drills`); };
  const db = {
    select: () => read(),
    insert: refuse("insert"),
    update: refuse("update"),
    delete: refuse("delete"),
    transaction: refuse("transaction"),
  };
  return { ...actual, db, withTransaction: refuse("transaction") };
});

vi.mock("../../server/storage", async () => {
  const { db } = await import("../../server/db");
  const { calculateMonthlyPayment } = await import("../../server/storage/noteRepo");
  const storage = {
    getProperty: async (orgId: number, id: number) => {
      H.storageCalls.push("getProperty");
      return H.property && H.property.organizationId === orgId && H.property.id === id ? H.property : undefined;
    },
    deleteProperty: async () => { H.storageCalls.push("deleteProperty"); },
    createAuditLogEntry: async () => { H.storageCalls.push("createAuditLogEntry"); },
    getDeal: async (orgId: number, id: number) => {
      H.storageCalls.push("getDeal");
      return H.deal && H.deal.organizationId === orgId && H.deal.id === id ? H.deal : undefined;
    },
    getLead: async () => undefined,
    createNote: async (values: Record<string, unknown>) => {
      H.storageCalls.push("createNote");
      const note = { id: 501, ...values };
      H.createdNotes.push(note);
      return note;
    },
  };
  return { storage, db, calculateMonthlyPayment };
});

vi.mock("../../server/storage/wholeBookReads", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readAllNotes: async () => H.servicedNotes,
    readAllPayments: async () => H.servicedPayments,
  };
});

vi.mock("../../server/services/marketNetworkContributor", () => ({
  retractClosedSale: async (orgId: number, dealId: number) => { H.retracted.push([orgId, dealId]); },
}));

vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerFinanceRoutes } from "../../server/routes-finance";
import { registerNoteRoutes } from "../../server/routes-notes";
import { registerPropertyRoutes } from "../../server/routes-properties";
import { executeSupportTool } from "../../server/ai/supportAgent";

type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
const capture = (method: string) => (path: string, ...handlers: unknown[]) => {
  ROUTES[`${method} ${path}`] = handlers[handlers.length - 1] as Handler;
};
const app = {
  get: capture("GET"), post: capture("POST"), put: capture("PUT"),
  patch: capture("PATCH"), delete: capture("DELETE"), use: () => undefined,
} as never;
registerFinanceRoutes(app);
registerNoteRoutes(app);
registerPropertyRoutes(app);

const ORG_ID = 191;
const PARCEL_ID = 1206;
const DEAL_ID = 3306;
const ACQUIRED_NOTE_ID = "7d0e3c1a-5b2f-4c8e-9a61-2f4b8d9e1c07";

async function call(key: string, params: Record<string, string> = {}, body?: unknown) {
  const out: { status: number; body: any; sent: boolean } = { status: 200, body: undefined, sent: false };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    send: () => { out.sent = true; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  };
  const handler = ROUTES[key];
  expect(handler, `route ${key} is not registered`).toBeTypeOf("function");
  await handler({
    params, body, query: {}, headers: {}, ip: "127.0.0.1", socket: {},
    organization: { id: ORG_ID }, organizationId: ORG_ID, user: { id: "u-hyb" },
  }, res);
  return out;
}

/** An acquired note as the tape import leaves it: a stated next payment date, the stored day count never refreshed. */
function acquiredNote(overrides: Record<string, unknown> = {}) {
  return {
    id: ACQUIRED_NOTE_ID,
    organizationId: ORG_ID,
    noteNumber: "HYB-NOTE-001",
    payerName: "HYB Acquired Borrower",
    status: "performing",
    originalPrincipalCents: 1_800_000,
    currentBalanceCents: 1_785_000,
    paymentAmountCents: 24_266,
    interestRateBps: 800,
    nextPaymentDate: "2026-11-17",
    paidThroughDate: "2026-10-17",
    daysDelinquent: 0,
    ...overrides,
  };
}

beforeEach(() => {
  H.rows = {};
  H.tables.length = 0;
  H.writes.length = 0;
  H.storageCalls.length = 0;
  H.property = null;
  H.deal = null;
  H.createdNotes.length = 0;
  H.servicedNotes = [];
  H.servicedPayments = [];
  H.retracted.length = 0;
});

// ── Drill 1 — money moment ─────────────────────────────────────────────────
describe("HYB drill 1 — money moment: Finance's delinquency carries the bought note under its own book, never summed", () => {
  function seedBooks() {
    // Serviced (seller-finance) book: one note on the land sale, paid ahead.
    H.servicedNotes = [{ id: 64, organizationId: ORG_ID, status: "active", currentBalance: "52833.28", nextPaymentDate: "2027-01-05" }];
    H.servicedPayments = [];
    // Acquired book: the note bought on the tape, 32 days past due; plus one with no derivable due date.
    H.rows = {
      acquired_notes: [
        acquiredNote(),
        acquiredNote({ id: "0b6c2f4e-8d1a-4e3b-9c57-6a2e1f0d9b88", noteNumber: "HYB-NOTE-002", nextPaymentDate: null, currentBalanceCents: 900_000 }),
      ],
      note_payments: [],
    };
  }

  it("the serviced figures stay the serviced book's own: 0 late, $0 at risk, the paid-ahead note current", async () => {
    seedBooks();
    const out = await call("GET /api/finance/delinquency");
    expect(out.status).toBe(200);
    expect(out.body.totalDelinquentNotes).toBe(0);
    expect(out.body.atRiskAmount).toBe(0);
    expect(out.body.agingBuckets.current.count).toBe(1);
    expect(out.body.byBook.sellerFinance).toMatchObject({ book: "seller_finance", totalDelinquentNotes: 0, atRiskAmount: 0 });
  });

  it("the bought note is late under the acquired label, from its live due date: 1 note, $17,850 at risk, in the 31-60 day bucket", async () => {
    seedBooks();
    const out = await call("GET /api/finance/delinquency");
    const acquired = out.body.byBook.acquired;
    expect(acquired.book).toBe("acquired");
    expect(acquired.totalDelinquentNotes).toBe(1);
    expect(acquired.atRiskAmount).toBe(17_850);
    expect(acquired.agingBuckets.days60).toEqual({ count: 1, value: 17_850 });
    expect(acquired.agingBuckets.days30.count).toBe(0);
  });

  it("the note with no derivable due date is neither late nor current; it is reported as undeterminable", async () => {
    seedBooks();
    const out = await call("GET /api/finance/delinquency");
    const acquired = out.body.byBook.acquired;
    expect(acquired.undeterminableCount).toBe(1);
    expect(acquired.agingBuckets.current.count).toBe(0);
    expect(acquired.delinquencyRate).toBe(50);
  });

  it("the read writes nothing, and the books are never summed into one at-risk figure", async () => {
    seedBooks();
    const out = await call("GET /api/finance/delinquency");
    expect(out.body.atRiskAmount).not.toBe(52_833.28 + 17_850);
    expect(out.body.atRiskAmount).not.toBe(17_850);
    expect(H.writes).toEqual([]);
  });
});

// ── Drill 2 — stuck moment ─────────────────────────────────────────────────
describe("HYB drill 2 — stuck moment: Close & carry refuses to invent terms, names what is missing, and carries once they are given", () => {
  function closedDeal(analysisResults: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return {
      id: DEAL_ID, organizationId: ORG_ID, propertyId: PARCEL_ID, status: "closed", type: "disposition",
      offerAmount: "20000", acceptedAmount: "25000", closingDate: "2026-12-01T00:00:00.000Z",
      analysisResults, ...extra,
    };
  }
  const CARRY = "POST /api/notes/from-deal/:dealId";

  // 2026-12-28: the down payment used to come from the deal's analysisResults,
  // the operator's own purchase analysis. It is the operator's to give now.
  it("a carry with a down payment but no rate or term is refused, naming interestRate and termMonths, and no note is created", async () => {
    H.deal = closedDeal({ downPayment: 900, interestRate: 4, holdingPeriodMonths: 6 });
    H.property = { id: PARCEL_ID, organizationId: ORG_ID, state: "TX" };
    const out = await call(CARRY, { dealId: String(DEAL_ID) }, { downPayment: 5000 });
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("interestRate and termMonths are required to carry this deal into a note");
    expect(JSON.stringify(out.body)).toContain("instead of originating on platform defaults");
    expect(JSON.stringify(out.body)).toMatch(/"missingTerms":\["interestRate","termMonths"\]/);
    expect(H.storageCalls).not.toContain("createNote");
    expect(H.retracted).toEqual([]);
  });

  it("given the operator's down payment, rate and term, the same deal carries into one pending note linked to the deal", async () => {
    H.deal = closedDeal({ downPayment: 900, interestRate: 4, holdingPeriodMonths: 6 });
    H.property = { id: PARCEL_ID, organizationId: ORG_ID, state: "TX" };
    const out = await call(CARRY, { dealId: String(DEAL_ID) }, { downPayment: 5000, interestRate: 9, termMonths: 60 });
    expect(out.status).toBe(201);
    expect(out.body.originatingDealId).toBe(DEAL_ID);
    expect(H.createdNotes).toHaveLength(1);
    expect(H.createdNotes[0]).toMatchObject({
      organizationId: ORG_ID, propertyId: PARCEL_ID, originatingDealId: DEAL_ID,
      originalPrincipal: "20000", interestRate: "9", termMonths: 60, status: "pending",
    });
    expect(H.retracted).toEqual([[ORG_ID, DEAL_ID]]);
  });

  it("a deal that has not closed is refused in words, before anything else is read", async () => {
    H.deal = closedDeal({ downPayment: 5000, interestRate: 9, holdingPeriodMonths: 60 }, { status: "under_contract" });
    const out = await call(CARRY, { dealId: String(DEAL_ID) }, {});
    expect(out.status).toBe(400);
    expect(JSON.stringify(out.body)).toContain("Only a closed deal can be carried into a note");
    expect(H.tables).toEqual([]);
    expect(H.storageCalls).toEqual(["getDeal"]);
  });
});

// ── Drill 3 — "Pax told me X" ──────────────────────────────────────────────
describe("HYB drill 3 — 'Pax told me X': the support ladder read derives the bought note's stage live and shows the disagreement", () => {
  function seedLadder() {
    H.rows = {
      acquired_notes: [acquiredNote()],
      note_events: [{
        id: "e-1", organizationId: ORG_ID, noteId: ACQUIRED_NOTE_ID, category: "delinquency",
        eventType: "delinquency_stage_entered", eventDate: "2026-10-20",
        recordedAt: new Date("2026-10-20T12:00:00Z"), recordedBy: "system",
        detail: { stage: "current", priorStage: null },
      }],
    };
  }

  it("32 days past due reads '30–59 days', not the stored 0 days, and the disagreement with the recorded 'current' is stated", async () => {
    seedLadder();
    const r = (await executeSupportTool("get_note_delinquency_ladder_view", { note_id: ACQUIRED_NOTE_ID }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.onLadder).toBe(true);
    expect(r.data.current).toMatchObject({ stage: "stage_30", label: "30–59 days", daysDelinquent: 32, nextPaymentDate: "2026-11-17" });
    expect(r.data.recordedStages.map((s: any) => s.stage)).toEqual(["current"]);
    expect(r.data.disagreement).toMatchObject({ recordedStage: "current", currentStage: "stage_30" });
    expect(r.data.escalates).toBe(true);
    // The resolver leg (hybridSupportDrillsResolver.test.ts) relays this exact text.
    expect(r.data.coverage).toBe(
      "Coverage: the delinquency ladder for ONE acquired note in THIS account — its aging stage derived live from its next payment date, beside the stages recorded as it aged. " +
      "It does not include serviced notes this account originated (the ladder tracks the acquired book), borrower contact of any kind, or any other account's notes. A stage shown here is the note's recorded aging — it is not a notice to the borrower, and nothing has been sent.",
    );
    expect(H.writes).toEqual([]);
  });

  it("a note with no derivable due date is off the ladder with the reason in words, never called current", async () => {
    H.rows = { acquired_notes: [acquiredNote({ nextPaymentDate: null })], note_events: [] };
    const r = (await executeSupportTool("get_note_delinquency_ladder_view", { note_id: ACQUIRED_NOTE_ID }, { id: ORG_ID, isFounder: false } as never)) as any;
    expect(r.success).toBe(true);
    expect(r.data.onLadder).toBe(false);
    expect(r.data.current).toBeNull();
    expect(r.data.reason).toContain("Unknown is not late");
  });

  it("the support resolver can reach that read: get_note_delinquency_ladder_view is on its subset", () => {
    const src = readFileSync(resolve(root, "server/ai/paxSupportResolver.ts"), "utf8");
    const m = /const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/.exec(src);
    expect(m, "RESOLVER_TOOL_NAMES literal not found").not.toBeNull();
    expect([...m![1].matchAll(/"([a-z_0-9]+)"/g)].map((x) => x[1])).toContain("get_note_delinquency_ladder_view");
  });
});

// ── Drill 4 — data-wrong ───────────────────────────────────────────────────
describe("HYB drill 4 — data-wrong: the land book cannot delete a parcel out from under a live note", () => {
  const DELETE = "DELETE /api/properties/:id";

  it("a parcel securing an active serviced note is refused with PROPERTY_SECURES_LIVE_NOTE, naming the note, and nothing is deleted", async () => {
    H.property = { id: PARCEL_ID, organizationId: ORG_ID, state: "TX" };
    H.rows = { notes: [{ id: 64, status: "active" }] };
    const out = await call(DELETE, { id: String(PARCEL_ID) });
    expect(out.status).toBe(400);
    const text = JSON.stringify(out.body);
    expect(text).toContain("PROPERTY_SECURES_LIVE_NOTE");
    expect(text).toContain("note 64 (active)");
    expect(text).toContain("Pay off, foreclose, or sell the note first");
    expect(H.storageCalls).not.toContain("deleteProperty");
    expect(H.storageCalls).not.toContain("createAuditLogEntry");
    expect(out.sent).toBe(false);
  });

  it("a parcel whose only note is paid off is deletable: one delete, one audit entry, a 204", async () => {
    H.property = { id: PARCEL_ID, organizationId: ORG_ID, state: "TX" };
    H.rows = { notes: [{ id: 70, status: "paid_off" }] };
    const out = await call(DELETE, { id: String(PARCEL_ID) });
    expect(out.status).toBe(204);
    expect(out.sent).toBe(true);
    expect(H.storageCalls).toEqual(["getProperty", "deleteProperty", "createAuditLogEntry"]);
  });

  it("another account's parcel is a 404, and no note is read and nothing is deleted", async () => {
    H.property = { id: PARCEL_ID, organizationId: 999, state: "TX" };
    H.rows = { notes: [{ id: 64, status: "active" }] };
    const out = await call(DELETE, { id: String(PARCEL_ID) });
    expect(out.status).toBe(404);
    expect(H.tables).toEqual([]);
    expect(H.storageCalls).toEqual(["getProperty"]);
  });
});
