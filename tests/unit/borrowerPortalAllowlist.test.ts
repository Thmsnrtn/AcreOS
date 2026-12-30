/**
 * Borrower portal hunt 2026-12-21, findings 1 and 2.
 *
 * Signing in sent the borrower every column of the lender's note and property
 * rows: what the lender paid for the parcel, their private notes, the
 * ability-to-repay file. The portal now receives named fields only.
 *
 * The rows served here are GENERATED from the schema: every column is filled
 * with a value that names it. A new column is therefore in the row the day it
 * is added, and if a route ever sends it this file goes red. The allowed keys
 * are written out below, not read from the code under test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { getTableColumns } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

// The fake database holds no lead; that a sign-in ends with the borrower is
// proved on a real one in carriedNoteGetsItsBorrower.realdb.test.ts.
vi.mock("../../server/services/borrower/signedInBorrower", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/borrower/signedInBorrower")>()),
  isStillTheBorrower: async () => true,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const rows = vi.hoisted(() => ({
  note: {} as Record<string, unknown>,
  property: {} as Record<string, unknown>,
  lead: {} as Record<string, unknown>,
  org: {} as Record<string, unknown>,
  payment: {} as Record<string, unknown>,
  message: {} as Record<string, unknown>,
  session: null as Record<string, unknown> | null,
}));

vi.mock("../../server/storage", () => {
  const storage = {
    getNoteByAccessToken: async (t: string) => (t === "link-A" ? rows.note : undefined),
    getBorrowerSession: async () => rows.session,
    createBorrowerSession: async () => {},
    deleteBorrowerSession: async () => { rows.session = null; },
    updateBorrowerSessionAccess: async () => {},
    getStripeAccountsEverConnected: async () => ["acct_x"],
    getOrganization: async () => rows.org,
    getLead: async () => rows.lead,
    getProperty: async () => rows.property,
    getBorrowerMessages: async () => [rows.message],
    markBorrowerMessagesRead: async () => {},
    createBorrowerMessage: async () => rows.message,
  };
  const step: Record<string, unknown> = {
    from: () => step, where: () => step, orderBy: () => step, limit: () => step,
    then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => Promise.resolve([rows.note]).then(ok, no),
  };
  return { storage, db: { select: () => step } };
});
vi.mock("../../server/storage/wholeBookReads", async (orig) => ({
  ...(await orig<typeof import("../../server/storage/wholeBookReads")>()),
  readNotePayments: async () => [rows.payment],
}));
vi.mock("../../server/services/borrower/servicingPhase", async (orig) => ({
  ...(await orig<typeof import("../../server/services/borrower/servicingPhase")>()),
  lenderServicingPhase: async () => ({ phase: "full" }),
}));
vi.mock("../../server/services/notes/servicedLateFees", async (orig) => ({
  ...(await orig<typeof import("../../server/services/notes/servicedLateFees")>()),
  outstandingServicedLateFeesCents: async () => 2_500,
}));
// (2026-12-22) The amount due is counted from the lender's day; its zone is a database read.
vi.mock("../../server/services/notes/lenderCalendarDay", () => ({ lenderCalendarDay: async () => new Date("2026-12-22T00:00:00.000Z") }));
vi.mock("../../server/services/form1098Issue", async (orig) => ({
  ...(await orig<typeof import("../../server/services/form1098Issue")>()),
  issued1098Years: async () => [2025],
}));
vi.mock("../../server/services/borrowerMessageNotify", () => ({ notifyLenderOfBorrowerMessage: async () => {} }));
vi.mock("../../server/services/customerMoneyRouting", async (orig) => ({
  ...(await orig<typeof import("../../server/services/customerMoneyRouting")>()),
  resolveOrgCardProcessor: async () => ({ ok: true, processor: { accountId: "acct_x" } }),
  customerMoneyReadOptions: () => ({}),
}));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    checkout: { sessions: { retrieve: async () => ({ payment_status: "paid", metadata: { noteId: "42" } }) } },
  }),
}));
vi.mock("../../server/services/borrower/portalPaymentPosting", async (orig) => ({
  ...(await orig<typeof import("../../server/services/borrower/portalPaymentPosting")>()),
  postBorrowerPortalCheckoutPayment: async () => ({ outcome: "already_recorded", payment: rows.payment }),
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/rateLimit", () => ({
  createRateLimiter: () => (_q: unknown, _s: unknown, n: () => void) => n(),
  RATE_LIMIT_CONFIGS: { public: { maxRequests: 100, windowMs: 60_000 } },
}));

import { borrowerMessages, leads, notes, organizations, payments, properties } from "@shared/schema";
import { registerBorrowerRoutes } from "../../server/routes-borrower";

/** A row with every column of `table` filled in, each value naming its column. */
function fullRow(prefix: string, table: PgTable): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(getTableColumns(table) as Record<string, { dataType: string }>)) {
    const canary = `CANARY_${prefix}_${key}`;
    out[key] =
      col.dataType === "number" ? 42
      : col.dataType === "boolean" ? true
      : col.dataType === "date" ? new Date("2027-01-01T00:00:00.000Z")
      : col.dataType === "json" ? { [canary]: canary }
      : canary;
  }
  return out;
}

/** Every key path in a JSON body; array items share one path. */
function paths(value: unknown, at = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => paths(v, `${at}[]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => {
      const here = at ? `${at}.${k}` : k;
      const below = paths(v, here);
      return below.length ? below : [here];
    });
  }
  return at ? [at] : [];
}

const LOAN = [
  "note.id", "note.status", "note.originalPrincipal", "note.currentBalance", "note.interestRate", "note.termMonths",
  "note.monthlyPayment", "note.gracePeriodDays", "note.startDate", "note.nextPaymentDate", "note.maturityDate", "note.autoPayEnabled",
  "note.amortizationSchedule[].paymentNumber", "note.amortizationSchedule[].dueDate", "note.amortizationSchedule[].payment",
  "note.amortizationSchedule[].principal", "note.amortizationSchedule[].interest", "note.amortizationSchedule[].balance",
  "note.amortizationSchedule[].status",
  "note.property.county", "note.property.state", "note.property.apn", "note.property.sizeAcres",
  "payments[].id", "payments[].paymentDate", "payments[].amount", "payments[].principalAmount", "payments[].interestAmount",
  "payments[].paymentMethod", "payments[].status",
  "borrower.firstName", "borrower.lastName", "lenderName", "servicing.phase", "lateFeesOwedCents",
  // (2026-12-22) What the portal asks for, worked out by the server.
  "amountDue.paymentCents", "amountDue.alreadyPaidCents", "amountDue.catchUp",
  "signedInEmail", "form1098Years[]",
];
const PAYMENT = ["id", "paymentDate", "amount", "principalAmount", "interestAmount", "paymentMethod", "status"];
const MESSAGE = ["id", "noteId", "senderType", "content", "readAt", "createdAt"];

/** Values a borrower may see: only the canaries of the columns named above. */
const ALLOWED_CANARIES = new Set([
  ...["status", "originalPrincipal", "currentBalance", "interestRate", "monthlyPayment"].map((k) => `CANARY_NOTE_${k}`),
  ...["county", "state", "apn", "sizeAcres"].map((k) => `CANARY_PROPERTY_${k}`),
  ...["firstName", "lastName"].map((k) => `CANARY_LEAD_${k}`),
  "CANARY_ORG_name",
  ...["amount", "principalAmount", "interestAmount", "paymentMethod", "status"].map((k) => `CANARY_PAYMENT_${k}`),
  ...["senderType", "content"].map((k) => `CANARY_MESSAGE_${k}`),
]);
const leaked = (body: unknown) =>
  [...new Set(JSON.stringify(body).match(/CANARY_[A-Za-z0-9_]+/g) ?? [])].filter((c) => !ALLOWED_CANARIES.has(c));

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { cookies: Record<string, string> }).cookies = req.headers.cookie ? { borrower_session: "s" } : {};
  next();
});
registerBorrowerRoutes(app);

beforeEach(() => {
  rows.note = {
    ...fullRow("NOTE", notes),
    accessToken: "link-A",
    amortizationSchedule: [
      { paymentNumber: 1, dueDate: "2027-01-01T00:00:00.000Z", payment: 1, principal: 1, interest: 1, balance: 1, status: "pending", CANARY_NOTE_scheduleExtra: "x" },
    ],
  };
  rows.property = fullRow("PROPERTY", properties);
  rows.lead = { ...fullRow("LEAD", leads), email: "b@example.test" };
  rows.org = fullRow("ORG", organizations);
  rows.payment = fullRow("PAYMENT", payments);
  rows.message = fullRow("MESSAGE", borrowerMessages);
  rows.session = { id: 1, noteId: 42, organizationId: 42, email: "b@example.test", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date() };
});

describe("the borrower is sent named fields only", () => {
  it("the rows served carry the private columns this protects (the test is not vacuous)", () => {
    for (const key of ["notes", "atrDetermination", "owningEntity", "accessToken"]) expect(rows.note).toHaveProperty(key);
    for (const key of ["purchasePrice", "marketValue", "listPrice", "sellerId"]) expect(rows.property).toHaveProperty(key);
    expect(rows.payment).toHaveProperty("disputeReason");
    expect(rows.org).toHaveProperty("settings");
  });

  it("signing in", async () => {
    const res = await request(app).post("/api/borrower/verify").send({ accessToken: "link-A", email: "b@example.test" });
    expect(res.status).toBe(200);
    expect([...new Set(paths(res.body))].sort()).toEqual([...LOAN, "sessionToken"].sort());
    expect(leaked(res.body)).toEqual([]);
  });

  it("the session read, which sends exactly what signing in sends", async () => {
    const res = await request(app).get("/api/borrower/session").set("Cookie", "borrower_session=s").set("x-borrower-link", "link-A");
    expect(res.status).toBe(200);
    expect([...new Set(paths(res.body))].sort()).toEqual([...LOAN].sort());
    expect(leaked(res.body)).toEqual([]);
    expect(res.body.lateFeesOwedCents).toBe(2_500);
    expect(res.body.lenderName).toBe("CANARY_ORG_name");
  });

  it("the payment confirmed after the card page", async () => {
    const res = await request(app).post("/api/borrower/verify-payment").set("Cookie", "borrower_session=s").send({ sessionId: "cs_1" });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.payment).sort()).toEqual([...PAYMENT].sort());
    expect(leaked(res.body)).toEqual([]);
  });

  it("messages, read and sent", async () => {
    const read = await request(app).get("/api/borrower/messages").set("Cookie", "borrower_session=s");
    expect(Object.keys(read.body[0]).sort()).toEqual([...MESSAGE].sort());
    const sent = await request(app).post("/api/borrower/messages").set("Cookie", "borrower_session=s").send({ content: "hi" });
    expect(sent.status).toBe(201);
    expect(Object.keys(sent.body).sort()).toEqual([...MESSAGE].sort());
    expect(leaked([read.body, sent.body])).toEqual([]);
  });
});

describe("a session answers only for the loan link it was opened with", () => {
  it("another loan's link is not shown this loan, and the session survives for its own link", async () => {
    const other = await request(app).get("/api/borrower/session").set("Cookie", "borrower_session=s").set("x-borrower-link", "link-B");
    expect(other.status).toBe(401);
    expect(rows.session).not.toBeNull();
    const own = await request(app).get("/api/borrower/session").set("Cookie", "borrower_session=s").set("x-borrower-link", "link-A");
    expect(own.status).toBe(200);
  });

  it("nor charged for it", async () => {
    const res = await request(app).post("/api/borrower/payment").set("Cookie", "borrower_session=s").set("x-borrower-link", "link-B").send({ amount: 5 });
    expect(res.status).toBe(401);
  });
});
