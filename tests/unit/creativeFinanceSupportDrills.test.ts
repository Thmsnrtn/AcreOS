/**
 * Creative finance — the support drill set for bar item (e), deterministic legs.
 *
 * The bar (docs/company/bar-scorecard-2026-12-07.md, Method): the money,
 * stuck, "Pax told me X" and data-wrong moments are each resolved or
 * escalated with receipts. The record is
 * docs/evidence/2026-12-19/creative-finance-support-drills.md. Every leg runs
 * the REAL route handler or support read the product runs. Only the data
 * sources are replaced: `db` (keyed by table name with a per-call queue,
 * recording every read, insert and update), `storage` (an in-memory book
 * scoped by organization; its `updateNote` asks the REAL activation decision,
 * `decideActivation` over `impliedGateFacts`, exactly as noteRepo's gate
 * does, and throws the REAL `ActivationRefused`), and the clock is pinned to
 * 2026-12-19:
 *
 *   Drill 1 (money moment): "I carried my deal into a note. Is $1,922.28 a
 *   month right?" The real Close & Carry route carries the deal's own terms
 *   (price less down payment, rate, term) into a PENDING note, computes the
 *   payment from them, never re-carries a deal, and refuses an open deal,
 *   missing terms, a rate over the state usury limit, and another account's
 *   borrower or deal, each in words, with no note created.
 *
 *   Drill 2 (stuck moment): "I can't turn my carried note on." Marking it
 *   active by edit is refused with the gate's own reason, the curing fact,
 *   the accepted exemption codes and the endpoint to use; an incomplete
 *   ability-to-repay determination is refused naming the missing factor; a
 *   complete one activates, with the attestor taken from the session and
 *   never from the body; an exemption code activates; an active note is not
 *   originated twice.
 *
 *   Drill 3 ("Pax told me X"): "Pax said my note is current." The support
 *   read get_notes_book returns the carried note in the serviced book with
 *   its status and next payment date, says the acquired book is empty, and
 *   does not echo the stale stored delinquency columns; a status word neither
 *   book uses is refused.
 *
 *   Drill 4 (data-wrong): the dunning read on a carried note that no sweep
 *   has touched derives its lateness from the payment record (six
 *   installments, 171 days) instead of the stored "current"; a paid-ahead
 *   note with a stale "late" column reads current; a pending note reads
 *   undeterminable, not late; another account's note is not found.
 *
 * Fixtures are synthetic (`CF-*` labels, org id 195 as a label only).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const C = vi.hoisted(() => ({
  rows: {} as Record<string, unknown[]>,
  queues: {} as Record<string, unknown[][]>,
  tables: [] as string[],
  inserts: [] as Array<{ table: string; values: any }>,
  updates: [] as Array<{ table: string; set: any }>,
  updateReturns: {} as Record<string, unknown[]>,
  retracted: [] as Array<[number, number]>,
  serviced: [] as any[],
  store: {
    deals: [] as any[],
    leads: [] as any[],
    properties: [] as any[],
    notes: [] as any[],
    reminders: [] as any[],
  },
  created: [] as any[],
  noteUpdates: [] as Array<{ id: number; patch: any }>,
  audit: [] as any[],
}));

// 2026-12-24: the route now asks which leads the caller may see. This caller sees every lead; the assigned-only rule has its own suite (assignedOnlyLeadRoutes.realdb).
vi.mock("../../server/utils/assignedLeadScope", () => ({ assignedLeadScopeForRequest: async () => undefined, leadViewerForRequest: async () => ({}) }));
vi.mock("../../server/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  const read = () => {
    let table = "";
    const chain: any = {
      from: (t: any) => { table = getTableName(t); C.tables.push(table); return chain; },
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      then: (res: any, rej: any) => {
        const q = C.queues[table];
        const rows = q && q.length > 0 ? q.shift()! : (C.rows[table] ?? []);
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return chain;
  };
  const insert = (t: any) => {
    const table = getTableName(t);
    const chain: any = {
      values: (v: unknown) => { C.inserts.push({ table, values: v }); return chain; },
      returning: () => Promise.resolve([{ id: `${table}-${C.inserts.length}` }]),
      then: (res: any, rej: any) => Promise.resolve(undefined).then(res, rej),
    };
    return chain;
  };
  const update = (t: any) => {
    const table = getTableName(t);
    const chain: any = {
      set: (v: unknown) => { C.updates.push({ table, set: v }); return chain; },
      where: () => chain,
      returning: () => Promise.resolve(C.updateReturns[table] ?? []),
      then: (res: any, rej: any) => Promise.resolve(undefined).then(res, rej),
    };
    return chain;
  };
  const db: any = {
    select: () => read(),
    insert,
    update,
    delete: () => { throw new Error("no delete in drills"); },
  };
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
  return { db, withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db) };
});

vi.mock("../../server/storage", async () => {
  const { calculateMonthlyPayment } = await import("../../server/storage/noteRepo");
  const { db } = await import("../../server/db");
  const ZERO = { trackA: 0, trackBRolling: 0, trackBCalendarYear: 0, trackC: 0, unknownDwelling: 0, unknownDwellingCalendarYear: 0, legacyFlagged: 0 };
  const byOrg = (list: any[], orgId: number, id: number) => list.find((r) => r.organizationId === orgId && r.id === id);
  const storage = {
    getDeal: async (orgId: number, id: number) => byOrg(C.store.deals, orgId, id),
    getLead: async (orgId: number, id: number) => byOrg(C.store.leads, orgId, id),
    getProperty: async (orgId: number, id: number) => byOrg(C.store.properties, orgId, id),
    getNote: async (orgId: number, id: number) => byOrg(C.store.notes, orgId, id),
    getRemindersForNote: async () => C.store.reminders,
    createNote: async (v: any) => { C.created.push(v); return { id: 2101, ...v }; },
    createAuditLogEntry: async (e: any) => { C.audit.push(e); return e; },
    // The activation gate as noteRepo runs it on a stored pending → active
    // flip: the REAL decision over the note's own facts at the activation
    // instant (the pinned clock, as an ISO timestamp, as noteRepo passes it),
    // with the ATR determination the request just persisted (if any).
    updateNote: async (id: number, patch: any, orgId: number) => {
      const note = byOrg(C.store.notes, orgId, id);
      if (!note) throw new Error("not found");
      C.noteUpdates.push({ id, patch });
      if (patch.status === "active" && note.status !== "active") {
        const atrWrite = [...C.updates].reverse().find((u) => u.table === "notes" && u.set.atrDeterminationCompleted === true);
        const gateNote = {
          id,
          owningEntity: note.owningEntity ?? null,
          startDate: note.startDate,
          atrDetermination: atrWrite ? atrWrite.set.atrDetermination : note.atrDetermination ?? null,
          atrDeterminationCompleted: atrWrite ? true : note.atrDeterminationCompleted ?? false,
          atrExemptionCode: patch.atrExemptionCode ?? note.atrExemptionCode ?? null,
        };
        // Loaded at call time: importing the gate inside this factory would
        // pull modules that import storage back into its own mock.
        const { impliedGateFacts, ActivationRefused } = await import("../../server/services/notes/originationGate");
        const { decideActivation } = await import("@shared/notes/sellerFinanceGate");
        const decision = decideActivation(impliedGateFacts(orgId, gateNote, "2026-12-19T12:00:00.000Z").facts, ZERO);
        if (!decision.allowed) throw new ActivationRefused(decision.refusals);
      }
      return { ...note, ...patch };
    },
  };
  return { storage, db, calculateMonthlyPayment };
});

vi.mock("../../server/services/marketNetworkContributor", () => ({
  retractClosedSale: async (orgId: number, dealId: number) => { C.retracted.push([orgId, dealId]); },
}));

vi.mock("../../server/storage/paxNotesBook", () => ({
  servicedNotesForPax: async (orgId: number) => C.serviced.filter((n) => n.organizationId === orgId),
  borrowerLeadsById: async () => new Map(),
}));

vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-19T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});

import { registerNoteRoutes } from "../../server/routes-notes";
import { registerFinanceRoutes } from "../../server/routes-finance";
import { executeSupportTool } from "../../server/ai/supportAgent";

type Handler = (req: any, res: any) => Promise<unknown>;
const ROUTES: Record<string, Handler> = {};
const capture = (method: string) => (path: string, ...handlers: unknown[]) => {
  ROUTES[`${method} ${path}`] = handlers[handlers.length - 1] as Handler;
};
const fakeApp = {
  get: capture("GET"), post: capture("POST"), put: capture("PUT"),
  patch: capture("PATCH"), delete: capture("DELETE"), use: () => undefined,
} as never;
registerFinanceRoutes(fakeApp);
registerNoteRoutes(fakeApp);

const ORG_ID = 195;
const OTHER_ORG = 196;
const DEAL_ID = 52;
const PROPERTY_ID = 2201;
const BORROWER_ID = 3301;
const NOTE_ID = 2101;
const LATE_NOTE_ID = 2102;
const AHEAD_NOTE_ID = 2103;
const PENDING_NOTE_ID = 2104;
const USER = { id: "u-cf", firstName: "Casey", lastName: "Carrier", email: "cf-operator@example.test" };

async function call(key: string, params: Record<string, string>, body?: unknown, query: Record<string, string> = {}) {
  const out: { status: number; body: any } = { status: 200, body: undefined };
  const res: any = {
    status: (s: number) => { out.status = s; return res; },
    json: (b: unknown) => { out.body = b; return res; },
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  };
  const handler = ROUTES[key];
  expect(handler, `route ${key} is not registered`).toBeTypeOf("function");
  await handler({ params, body, query, headers: {}, organization: { id: ORG_ID }, user: USER, ip: "127.0.0.1", socket: {} }, res);
  return out;
}

const CARRY = "POST /api/notes/from-deal/:dealId";
const EDIT = "PUT /api/notes/:id";
const ORIGINATE = "POST /api/notes/:id/originate";
const DUNNING = "GET /api/notes/:id/dunning";

// 2026-12-28: the drills used to let the deal's analysisResults (the operator's
// own purchase analysis) stand in for the buyer's loan terms. The operator
// types them now; the analysis stays on the deal to show it is not read.
const TERMS = { downPayment: 10000, interestRate: 8.5, termMonths: 360 };
const closedDeal = () => ({
  id: DEAL_ID,
  organizationId: ORG_ID,
  propertyId: PROPERTY_ID,
  status: "closed",
  type: "disposition",
  offerAmount: "255000",
  acceptedAmount: "260000",
  closingDate: "2026-12-01",
  analysisResults: { downPayment: 31000, interestRate: 4, holdingPeriodMonths: 6 },
});

const pendingCarriedNote = () => ({
  id: NOTE_ID,
  organizationId: ORG_ID,
  propertyId: PROPERTY_ID,
  borrowerId: BORROWER_ID,
  originatingDealId: DEAL_ID,
  owningEntity: "CF Holdings LLC",
  originalPrincipal: "250000",
  currentBalance: "250000",
  interestRate: "8.5",
  termMonths: 360,
  monthlyPayment: "1922.28",
  startDate: "2026-12-01",
  firstPaymentDate: "2027-01-01",
  nextPaymentDate: "2027-01-01",
  status: "pending",
  atrDetermination: null,
  atrDeterminationCompleted: false,
  atrExemptionCode: null,
});

// The attestation text the client sends, read from the client's own source.
const CLIENT_ATTESTATION_TEXT: string = (() => {
  const src = readFileSync(resolve(__dirname, "../../client/src/components/AtrGate.tsx"), "utf8");
  const m = /const ATR_ATTESTATION_TEXT =\s*"([^"]+)";/.exec(src);
  if (!m) throw new Error("ATR_ATTESTATION_TEXT literal not found in AtrGate.tsx");
  return m[1];
})();

// The payload shape client/src/components/AtrGate.tsx sends (no attestor).
const CLIENT_ATR = {
  currentOrReasonablyExpectedIncomeCents: 600000,
  currentEmploymentStatus: "employed",
  monthlyMortgagePaymentCents: 150000,
  monthlyPaymentSimultaneousLoansCents: 0,
  monthlyPaymentMortgageRelatedObligationsCents: 20000,
  currentDebtObligationsAlimonyChildSupportCents: 10000,
  monthlyDtiOrResidualIncomeCents: 30,
  creditHistorySummary: "no delinquencies",
  verificationDocuments: [
    { factor: "factor_i_income", documentType: "pay_stub", receivedDate: "2026-11-01" },
    { factor: "factor_viii_credit_history", documentType: "credit_report", receivedDate: "2026-11-02" },
  ],
  qmClassification: null,
  attestationText: CLIENT_ATTESTATION_TEXT,
};

const monthly = (from: string, n: number) => {
  const [y, m] = from.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => ({ dueDate: new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 10) }));
};

beforeEach(() => {
  C.rows = {};
  C.queues = {};
  C.tables = [];
  C.inserts = [];
  C.updates = [];
  C.updateReturns = {};
  C.retracted = [];
  C.serviced = [];
  C.created = [];
  C.noteUpdates = [];
  C.audit = [];
  C.store = {
    deals: [closedDeal(), { ...closedDeal(), id: 53, organizationId: OTHER_ORG }],
    leads: [{ id: BORROWER_ID, organizationId: ORG_ID }, { id: 3399, organizationId: OTHER_ORG }],
    properties: [{ id: PROPERTY_ID, organizationId: ORG_ID, state: "TX" }],
    notes: [pendingCarriedNote()],
    reminders: [],
  };
});

describe("CF drill 1 — money moment: Close & Carry carries the deal's own terms into a pending note", () => {
  it("carries price less down payment, the rate and the term, computes $1,922.28 from them, and lands the note pending", async () => {
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, { borrowerId: BORROWER_ID, ...TERMS });
    expect(r.status).toBe(201);
    expect(r.body.originatingDealId).toBe(DEAL_ID);
    expect(C.created).toHaveLength(1);
    const note = C.created[0];
    expect(note).toMatchObject({
      organizationId: ORG_ID,
      propertyId: PROPERTY_ID,
      borrowerId: BORROWER_ID,
      originatingDealId: DEAL_ID,
      originalPrincipal: "250000",
      currentBalance: "250000",
      downPayment: "10000",
      interestRate: "8.5",
      termMonths: 360,
      monthlyPayment: "1922.28",
      status: "pending",
    });
    expect(new Date(note.firstPaymentDate).toISOString().slice(0, 10)).toBe("2027-01-01");
    // The close recorded a cash-sale comp; a carried deal is seller-financed.
    expect(C.retracted).toEqual([[ORG_ID, DEAL_ID]]);
  });

  it("a typed 0% rate is a term, not a gap: the note carries it and pays principal only", async () => {
    // A check that treats a falsy rate as missing would refuse this carry.
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, { downPayment: 10000, interestRate: 0, termMonths: 120 });
    expect(r.status).toBe(201);
    expect(C.created[0]).toMatchObject({ interestRate: "0", termMonths: 120, originalPrincipal: "250000" });
    // Rounded to cents (H-DEF-2), never the raw quotient 2083.3333…
    expect(C.created[0].monthlyPayment).toBe("2083.33");
  });

  it("a deal already carried returns its note and creates no second one", async () => {
    C.queues.notes = [[{ id: NOTE_ID, originatingDealId: DEAL_ID, organizationId: ORG_ID }]];
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, {});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ alreadyCarried: true, note: { id: NOTE_ID } });
    expect(C.created).toHaveLength(0);
  });

  it("an open deal is refused in words, naming its status; no note is created", async () => {
    C.store.deals[0].status = "under_contract";
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, {});
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Only a closed deal can be carried into a note");
    expect(r.body.details).toEqual({ dealStatus: "under_contract" });
    expect(C.created).toHaveLength(0);
  });

  it("a carry with no rate or term is refused naming both, never filled from the deal's purchase analysis", async () => {
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, { downPayment: 10000 });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe(
      "interestRate and termMonths are required to carry this deal into a note — the deal does not record them, so supply them explicitly instead of originating on platform defaults",
    );
    expect(r.body.details).toEqual({ missingTerms: ["interestRate", "termMonths"], dealId: DEAL_ID });
    expect(C.created).toHaveLength(0);
  });

  it("a rate over the property's state usury limit is refused before any note exists", async () => {
    const r = await call(CARRY, { dealId: String(DEAL_ID) }, { ...TERMS, interestRate: 19 });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Interest rate 19% exceeds TX usury limit of 18%. This note cannot be originated.");
    expect(r.body.details).toMatchObject({ code: "USURY_VIOLATION", limit: 18, rate: 19, state: "TX", dealId: DEAL_ID });
    expect(C.created).toHaveLength(0);
  });

  it("another account's borrower or deal is refused; nothing is carried", async () => {
    const borrower = await call(CARRY, { dealId: String(DEAL_ID) }, { borrowerId: 3399, ...TERMS });
    expect(borrower.status).toBe(400);
    expect(borrower.body.message).toBe("borrowerId does not match a lead in this organization");
    const deal = await call(CARRY, { dealId: "53" }, {});
    expect(deal.status).toBe(404);
    expect(deal.body.error).toBe("NOT_FOUND");
    expect(C.created).toHaveLength(0);
  });
});

describe("CF drill 2 — stuck moment: 'I can't turn my carried note on'", () => {
  it("marking it active by edit is refused with the gate's reason, the curing fact, the accepted codes and the endpoint to use", async () => {
    const r = await call(EDIT, { id: String(NOTE_ID) }, { status: "active" });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("ATR_DETERMINATION_REQUIRED");
    expect(r.body.details).toMatchObject({
      regulatoryCite: "12 CFR §1026.43(c)",
      acceptedExemptionCodes: ["raw_land", "business_purpose", "commercial_borrower"],
      useEndpoint: "POST /api/notes/:id/originate",
    });
    expect(r.body.details.refusals).toEqual([
      expect.objectContaining({
        check: "atr_missing",
        curingFact: "Record an ability-to-repay determination before activating, or record origination facts showing the loan is not a dwelling-secured consumer loan with the matching exemption.",
      }),
    ]);
    expect(C.audit).toHaveLength(0);
  });

  it("an ability-to-repay determination missing a factor is refused naming the factor; nothing is written", async () => {
    const { creditHistorySummary: _drop, ...partial } = CLIENT_ATR;
    const r = await call(ORIGINATE, { id: String(NOTE_ID) }, { atrDetermination: { ...partial, creditHistorySummary: " " } });
    // A blank summary passes the shape check; the statutory validator refuses it.
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("ATR_INCOMPLETE");
    expect(r.body.details).toEqual({ code: "MISSING_FACTOR", missing: ["factor_viii_credit_history"] });
    expect(C.updates).toHaveLength(0);
    expect(C.noteUpdates).toHaveLength(0);
    expect(C.audit).toHaveLength(0);
  });

  it("a determination with no third-party record for credit history is refused naming the record; nothing is written", async () => {
    const r = await call(ORIGINATE, { id: String(NOTE_ID) }, {
      atrDetermination: { ...CLIENT_ATR, verificationDocuments: [CLIENT_ATR.verificationDocuments[0]] },
    });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("ATR_INCOMPLETE");
    expect(r.body.message).toBe(
      "ATR determination missing third-party verification documents for: credit_history_verification. §1026.43(c)(3) requires reasonably reliable third-party records.",
    );
    expect(r.body.details).toEqual({ code: "MISSING_VERIFICATION", missing: ["credit_history_verification"] });
    expect(C.updates).toHaveLength(0);
    expect(C.noteUpdates).toHaveLength(0);
  });

  it("a paraphrased attestation is refused, naming the required language; nothing is written", async () => {
    const r = await call(ORIGINATE, { id: String(NOTE_ID) }, { atrDetermination: { ...CLIENT_ATR, attestationText: "I checked they can pay." } });
    expect(r.status).toBe(422);
    expect(r.body.message).toBe("Attestation text does not match the required §1026.43(c) language. Use ATR_ATTESTATION_TEXT exactly.");
    expect(r.body.details).toEqual({ code: "MISSING_FACTOR", missing: ["attestation_text"] });
    expect(C.updates).toHaveLength(0);
  });

  it("the client's determination activates the note, with the attestor taken from the session, never from the body", async () => {
    C.updateReturns.notes = [{ id: NOTE_ID }];
    const r = await call(ORIGINATE, { id: String(NOTE_ID) }, {
      atrDetermination: { ...CLIENT_ATR, attestedBy: "Someone Else", attestedByUserId: 999 },
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("active");
    const atr = C.updates.find((u) => u.table === "notes")!.set;
    expect(atr.atrDeterminationCompleted).toBe(true);
    expect(atr.atrDetermination.attestedBy).toBe("Casey Carrier (user:u-cf)");
    expect(atr.atrDetermination.attestedByUserId).not.toBe(999);
    const record = C.inserts.find((i) => i.table === "note_origination_records")!.values;
    expect(record).toMatchObject({ kind: "atr_determination_written", noteId: NOTE_ID, recordedBy: "Casey Carrier (user:u-cf)" });
    expect(C.audit).toEqual([expect.objectContaining({ action: "originate", entityId: NOTE_ID, metadata: expect.objectContaining({ mode: "atr_determination", exemptionCode: null }) })]);
  });

  it("an exemption code activates the note and is recorded with it", async () => {
    const r = await call(ORIGINATE, { id: String(NOTE_ID) }, { atrExemptionCode: "raw_land" });
    expect(r.status).toBe(200);
    expect(C.noteUpdates).toEqual([{ id: NOTE_ID, patch: { status: "active", atrExemptionCode: "raw_land" } }]);
    expect(C.audit[0].metadata).toMatchObject({ mode: "exemption", exemptionCode: "raw_land" });
  });

  it("an empty request names the choice, and an active note is not originated twice", async () => {
    const empty = await call(ORIGINATE, { id: String(NOTE_ID) }, {});
    expect(empty.status).toBe(422);
    expect(empty.body.error).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(empty.body.details)).toContain("Provide exactly one of atrDetermination or atrExemptionCode");
    C.store.notes[0].status = "active";
    const twice = await call(ORIGINATE, { id: String(NOTE_ID) }, { atrExemptionCode: "raw_land" });
    expect(twice.status).toBe(409);
    expect(twice.body).toMatchObject({ error: "ALREADY_ACTIVE", message: "Note has already been originated; status is 'active'." });
    expect(C.noteUpdates).toHaveLength(0);
  });
});

describe("CF drill 3 — 'Pax told me X': the support notes read shows the carried note as the payment record has it", () => {
  const staleCarried = () => ({
    ...pendingCarriedNote(),
    id: LATE_NOTE_ID,
    status: "active",
    originalPrincipal: "160000",
    currentBalance: "160000",
    monthlyPayment: "1230.26",
    startDate: "2026-06-01",
    nextPaymentDate: "2026-07-01",
    delinquencyStatus: "current",
    daysDelinquent: 0,
  });

  it("get_notes_book lists the carried note in the serviced book, says the acquired book is empty, and carries its next payment date", async () => {
    C.serviced = [staleCarried(), { ...staleCarried(), id: 9999, organizationId: OTHER_ORG }];
    const out = await executeSupportTool("get_notes_book", {}, { id: ORG_ID, isFounder: false } as never, undefined, { userId: USER.id });
    expect(out.success).toBe(true);
    const data = (out as { data: Record<string, any> }).data;
    expect(data.coverage).toBe(
      "Coverage: this answer reads BOTH note books — the serviced book (notes this account originated and services: 1) and the acquired book (notes this account bought: 0). Figures are labelled by book; the two books are never merged into one unlabelled total. The acquired book is empty in this account.",
    );
    expect(data.acquired).toEqual([]);
    expect(data.serviced).toHaveLength(1);
    expect(data.serviced[0]).toMatchObject({
      id: LATE_NOTE_ID, book: "serviced", status: "active", nextPaymentDate: "2026-07-01",
      currentBalance: "160000", monthlyPayment: "1230.26",
    });
  });

  it("the stale stored 'current' is not handed to Pax as a fact", async () => {
    C.serviced = [staleCarried()];
    const out = await executeSupportTool("get_notes_book", {}, { id: ORG_ID, isFounder: false } as never, undefined, { userId: USER.id });
    const row = (out as { data: Record<string, any> }).data.serviced[0];
    expect(row).not.toHaveProperty("delinquencyStatus");
    expect(row).not.toHaveProperty("daysDelinquent");
    expect(JSON.stringify(row)).not.toContain("current\"");
  });

  it("a status word neither book uses is refused; nothing is looked up as if it matched", async () => {
    C.serviced = [staleCarried()];
    const out = await executeSupportTool("get_notes_book", { status: "carried" }, { id: ORG_ID, isFounder: false } as never, undefined, { userId: USER.id });
    expect(out.success).toBe(false);
    expect(JSON.stringify(out)).toContain("No notes were looked up");
    expect(JSON.stringify(out)).toContain("That is not a note status.");
  });
});

describe("CF drill 4 — data-wrong: the dunning read derives lateness from the payment record", () => {
  it("a carried note no sweep has touched reads six installments and 171 days late, not the stored 'current'", async () => {
    C.store.notes.push({
      ...pendingCarriedNote(),
      id: LATE_NOTE_ID,
      status: "active",
      monthlyPayment: "1230.26",
      nextPaymentDate: "2026-07-01",
      amortizationSchedule: monthly("2026-07-01", 360),
      delinquencyStatus: "current",
      daysDelinquent: 0,
    });
    const r = await call(DUNNING, { id: String(LATE_NOTE_ID) });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      noteId: LATE_NOTE_ID,
      delinquencyDeterminable: true,
      delinquencyStatus: "default_candidate",
      daysDelinquent: 171,
      dunningStage: "default_notice",
      missedPayments: 6,
    });
    expect(r.body.pastDueAmount).toBeCloseTo(6 * 1230.26, 2);
  });

  it("a paid-ahead note with a stale 'late' column reads current, $0 past due", async () => {
    C.store.notes.push({
      ...pendingCarriedNote(),
      id: AHEAD_NOTE_ID,
      status: "active",
      nextPaymentDate: "2027-01-01",
      amortizationSchedule: monthly("2027-01-01", 360),
      delinquencyStatus: "seriously_delinquent",
      daysDelinquent: 45,
    });
    const r = await call(DUNNING, { id: String(AHEAD_NOTE_ID) });
    expect(r.body).toMatchObject({ delinquencyStatus: "current", daysDelinquent: 0, dunningStage: "current", missedPayments: 0, pastDueAmount: 0 });
  });

  it("a pending (not yet originated) note is undeterminable, not late", async () => {
    C.store.notes.push({ ...pendingCarriedNote(), id: PENDING_NOTE_ID, nextPaymentDate: "2026-07-01", delinquencyStatus: "delinquent", daysDelinquent: 60 });
    const r = await call(DUNNING, { id: String(PENDING_NOTE_ID) });
    expect(r.body).toMatchObject({ delinquencyDeterminable: false, daysDelinquent: 0, dunningStage: "current", missedPayments: 0, pastDueAmount: 0 });
  });

  it("another account's note is not found", async () => {
    C.store.notes.push({ ...pendingCarriedNote(), id: 2199, organizationId: OTHER_ORG, status: "active", nextPaymentDate: "2026-07-01" });
    const r = await call(DUNNING, { id: "2199" });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe("NOT_FOUND");
  });
});
