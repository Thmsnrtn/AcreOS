/**
 * ONE posting rule for a borrower's Checkout payment (DEFECT-0096).
 *
 * Until 2026-09-27 a borrower's Stripe Checkout Session was posted by TWO live
 * writers that disagreed about what the payment meant:
 *
 *   browser return  — integer-cent split, grace-aware late fee, atomic
 *                     ON CONFLICT insert, `payment.received` event, no receipt;
 *   Connect webhook — float schedule-ratio split (.toFixed(2)), late fee "0",
 *                     read-then-write dedupe, NO event, the only receipt email.
 *
 * Which ran first was network timing. Both also marked the next installment
 * `paid` and moved the due date a month for ANY amount.
 *
 * These tests pin the shared rule through a real in-memory ledger keyed on
 * `transaction_id`, so ON CONFLICT means what Postgres means by it:
 *
 *   (1) order symmetry — browser-first and webhook-first produce the same
 *       principal / interest / late fee / balance / next due date;
 *   (2) a partial payment leaves the installment pending and the due date put;
 *   (3) the second writer creates no second row, no second event, no second
 *       receipt — and the winner emits exactly one of each;
 *   (4) an `unpaid` session is refused before any write.
 *
 * At HEAD before the fix, (1) fails on `lateFeeAmount` ("25.00" vs "0") and on
 * the split; (2) fails on both writers; (3) fails with 0 emails / 2 events on
 * one order and 1 / 1 on the other.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ── In-memory ledger with a real unique constraint on transaction_id ─────────
type PaymentRow = Record<string, any> & { id: number; transactionId: string };
const state = vi.hoisted(() => ({
  payments: new Map<string, PaymentRow>(),
  applications: new Map<string, Record<string, any>>(),
  nextId: 1,
  noteBalance: "10000.00",
  noteVersion: 1,
  /** The locked note's status, and the status the posting wrote. */
  noteStatus: "active",
  statusWritten: undefined as string | undefined,
  /**
   * What the posting wrote to the note. 2026-12-21: the due date, the schedule
   * and the pending-checkout slot are written with the balance, in the one
   * UPDATE under the row lock; they used to be a storage.updateNote after it.
   */
  updateNoteCalls: [] as Array<{ patch: Record<string, unknown> }>,
  /** Columns on the LOCKED note that differ from NOTE_ROW. */
  lockedNote: {} as Record<string, unknown>,
  emails: [] as Array<Record<string, unknown>>,
  activities: [] as Array<Record<string, unknown>>,
  events: [] as Array<{ type: string; orgId: number; entityId: number; data: Record<string, any> }>,
}));

function resetState() {
  FEES.owedCents = 0;
  FEES.assessCalls.length = 0;
  state.payments.clear();
  state.applications.clear();
  state.nextId = 1;
  state.noteBalance = "10000.00";
  state.noteVersion = 1;
  state.noteStatus = "active";
  state.statusWritten = undefined;
  state.updateNoteCalls.length = 0;
  state.lockedNote = {};
  state.emails.length = 0;
  state.activities.length = 0;
  state.events.length = 0;
}

vi.mock("../../server/db", () => {
  // A tiny drizzle-shaped tx over the in-memory ledger. `insert(payments)`
  // honours ON CONFLICT (transaction_id) DO NOTHING RETURNING *; `select`
  // returns the locked note or the existing payment; `update(notes)` applies
  // the balance/version write. `insert(paymentApplications)` — the D4 mirror
  // write inside the posting transaction — is keyed on payment_id, its own
  // unique index, in a separate map so application rows never consume
  // payment ids or pollute the payments ledger.
  const tx = {
    insert: (table: any) => ({
      values: (vals: any) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (table === MOCK_TABLES.applications) {
              if (state.applications.has(vals.paymentId)) return [];
              const appRow = { id: `app-${state.applications.size + 1}`, ...vals };
              state.applications.set(vals.paymentId, appRow);
              return [appRow];
            }
            if (state.payments.has(vals.transactionId)) return [];
            const row = { id: state.nextId++, ...vals };
            state.payments.set(vals.transactionId, row);
            return [row];
          },
        }),
      }),
    }),
    select: () => ({
      from: (table: any) => ({
        where: (_w: any) => {
          const chain: any = {
            for: () => chain,
            then: (ok: any, no: any) => {
              const rows =
                table === MOCK_TABLES.payments
                  ? [...state.payments.values()]
                  : [{ ...NOTE_ROW, currentBalance: state.noteBalance, version: state.noteVersion, status: state.noteStatus, ...state.lockedNote }];
              return Promise.resolve(rows).then(ok, no);
            },
          };
          return chain;
        },
      }),
    }),
    update: () => ({
      set: (vals: any) => ({
        where: () => ({
          returning: async () => {
            state.noteBalance = vals.currentBalance;
            state.noteVersion = vals.version;
            state.statusWritten = vals.status;
            state.updateNoteCalls.push({ patch: vals });
            return [{ id: NOTE_ROW.id }];
          },
        }),
      }),
    }),
  };
  return {
    db: {},
    withTransaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  };
});

// Which table a `select().from(x)` was asked for. The schema tables are real
// objects, so the mock compares identity.
const MOCK_TABLES = vi.hoisted(() => ({ payments: null as any, applications: null as any }));

vi.mock("../../server/storage", () => ({
  storage: {
    getLead: vi.fn(async () => ({ id: 9, email: "borrower@example.com", firstName: "Bea", lastName: "Rowe" })),
    getOrganization: vi.fn(async () => ({ id: 7, name: "Acme Lender" })),
    logActivity: vi.fn(async (entry: Record<string, unknown>) => {
      state.activities.push(entry);
    }),
  },
  db: {},
}));

vi.mock("../../server/services/workflow-engine", () => ({
  emitPaymentEvent: vi.fn((type: string, orgId: number, entityId: number, data: Record<string, any>) => {
    state.events.push({ type, orgId, entityId, data });
  }),
}));

vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: vi.fn(async (opts: Record<string, unknown>) => {
      state.emails.push(opts);
      return { success: true, messageId: "m_1" };
    }),
  },
}));

vi.mock("../../server/services/activation", () => ({
  recordActivationEventAsync: vi.fn(),
}));

// The late-fee ledger (ruling 2026-09-29 #6): assessments are recorded, and
// what is owed is controllable per test. The pure collection rule is REAL.
const FEES = vi.hoisted(() => ({ owedCents: 0, assessCalls: [] as Array<{ noteId: number; at: Date }> }));
vi.mock("../../server/services/notes/servicedLateFees", async (orig) => ({
  ...(await orig<typeof import("../../server/services/notes/servicedLateFees")>()),
  assessServicedNoteLateFee: async (note: { id: number }, at: Date) => {
    FEES.assessCalls.push({ noteId: note.id, at });
    return { assessed: true, alreadyExisted: false, feeCents: 2500, reason: "test" };
  },
  outstandingServicedLateFeesCents: async () => FEES.owedCents,
}));

import { payments as paymentsTable, type Note } from "@shared/schema";
import { paymentApplications as paymentApplicationsTable } from "@shared/schema/reg-z";
import {
  postBorrowerPortalCheckoutPayment,
  postServicedNotePayment,
  type PortalCheckoutSession,
} from "../../server/services/borrower/portalPaymentPosting";

MOCK_TABLES.payments = paymentsTable;
MOCK_TABLES.applications = paymentApplicationsTable;

// Due 2026-09-01, 10-day grace, $25 late fee. Paid on 2026-09-20 → 19 days
// late → fee applies.
const NOTE_ROW = {
  id: 42,
  organizationId: 7,
  borrowerId: 9,
  currentBalance: "10000.00",
  interestRate: "6",
  monthlyPayment: "100.00",
  lateFee: "25",
  gracePeriodDays: 10,
  nextPaymentDate: new Date("2026-09-01T00:00:00Z"),
  startDate: new Date("2026-01-01T00:00:00Z"),
  pendingCheckoutSessionId: "cs_1",
  amortizationSchedule: [
    { paymentNumber: 1, dueDate: "2026-09-01", payment: 100, principal: 50, interest: 50, balance: 9950, status: "pending" },
    { paymentNumber: 2, dueDate: "2026-10-01", payment: 100, principal: 50.25, interest: 49.75, balance: 9899.75, status: "pending" },
  ],
  status: "active",
  version: 1,
} as unknown as Note;

const NOW = new Date("2026-09-20T15:00:00Z");

function session(overrides: Partial<PortalCheckoutSession> = {}): PortalCheckoutSession {
  return {
    id: "cs_1",
    amount_total: 10000,
    payment_status: "paid",
    metadata: { type: "borrower_portal_payment", noteId: "42", organizationId: "7" },
    ...overrides,
  } as PortalCheckoutSession;
}

async function post(source: "borrower_portal" | "stripe_webhook" | "payment_link", s = session()) {
  return postBorrowerPortalCheckoutPayment({ note: NOTE_ROW, stripeSession: s, source, now: NOW });
}

/** The ledger facts the two writers used to disagree about. */
function ledgerFacts() {
  const row = [...state.payments.values()][0];
  return {
    amount: row.amount,
    principalAmount: row.principalAmount,
    interestAmount: row.interestAmount,
    lateFeeAmount: row.lateFeeAmount,
    noteBalance: state.noteBalance,
    nextPaymentDate: state.updateNoteCalls.at(-1)?.patch.nextPaymentDate ?? null,
    scheduleStatuses: (state.updateNoteCalls.at(-1)?.patch.amortizationSchedule as any[] | undefined)?.map(
      (s) => s.status,
    ),
  };
}

describe("postBorrowerPortalCheckoutPayment — one rule for both writers", () => {
  beforeEach(resetState);

  it("(1) browser-first and webhook-first post identical ledger facts for the same session", async () => {
    await post("borrower_portal");
    await post("stripe_webhook");
    const browserFirst = ledgerFacts();

    resetState();
    await post("stripe_webhook");
    await post("borrower_portal");
    const webhookFirst = ledgerFacts();

    expect(webhookFirst).toEqual(browserFirst);

    // And the facts themselves are the browser path's rule: integer-cent
    // split (6% on $10,000 for one month = $50.00 interest). Nineteen days
    // late against a 10-day grace, the installment's fee is ASSESSED — and
    // this installment-sized payment COLLECTS none of it: every cent covers
    // the installment (ruling 2026-09-29 #6). It used to record "$25
    // collected" here while the whole $100 went to principal and interest.
    expect(browserFirst.interestAmount).toBe("50");
    expect(browserFirst.principalAmount).toBe("50");
    expect(browserFirst.lateFeeAmount).toBe("0");
    expect(FEES.assessCalls[0]).toEqual({ noteId: 42, at: NOW });
    expect(browserFirst.noteBalance).toBe("9950");
    expect(browserFirst.scheduleStatuses).toEqual(["paid", "pending"]);
    expect(browserFirst.nextPaymentDate).toEqual(new Date("2026-10-01T00:00:00Z"));
  });

  it("(1b) money ABOVE the installment pays the owed fee; the installment is covered first", async () => {
    FEES.owedCents = 2500;
    const result = await post("borrower_portal", session({ amount_total: 12500 }));
    expect(result.outcome).toBe("posted");
    const facts = ledgerFacts();
    expect(facts.amount).toBe("125");
    expect(facts.lateFeeAmount).toBe("25");
    // The remaining $100 is split exactly as an installment payment would be.
    expect(facts.interestAmount).toBe("50");
    expect(facts.principalAmount).toBe("50");
    expect(facts.noteBalance).toBe("9950");
    if (result.outcome === "posted") expect(result.lateFeeCents).toBe(2500);
  });

  it("(1c) a fee owed never makes an installment-sized payment short", async () => {
    FEES.owedCents = 2500;
    await post("borrower_portal");
    const facts = ledgerFacts();
    expect(facts.lateFeeAmount).toBe("0");
    expect(facts.scheduleStatuses).toEqual(["paid", "pending"]);
  });

  it("(2) a $50 payment against a $100 installment leaves the installment pending and the due date put", async () => {
    const result = await post("borrower_portal", session({ amount_total: 5000 }));
    expect(result.outcome).toBe("posted");
    if (result.outcome !== "posted") return;

    expect(result.installment).toBe("partial");
    // The money is real: ledger row and balance move.
    expect(state.payments.size).toBe(1);
    expect(state.noteBalance).not.toBe("10000.00");
    // The installment is not: no schedule row marked, no month added.
    const patch = state.updateNoteCalls.at(-1)?.patch ?? {};
    expect(patch).not.toHaveProperty("amortizationSchedule");
    expect(patch).not.toHaveProperty("nextPaymentDate");
    expect(result.nextPaymentDate).toEqual(NOTE_ROW.nextPaymentDate);
    // The pending-checkout slot naming THIS session is still cleared.
    expect(patch).toHaveProperty("pendingCheckoutSessionId", null);
    // The workflow event says so.
    expect(state.events).toHaveLength(1);
    expect(state.events[0].data.isPartial).toBe(true);
    expect(state.events[0].data.isFullPayment).toBe(false);
    // The receipt says so.
    expect(state.emails).toHaveLength(1);
    expect(String(state.emails[0].text)).toMatch(/partial payment/i);
  });

  it("(3) the second writer creates no second row, no second event, no second receipt", async () => {
    const first = await post("borrower_portal");
    const second = await post("stripe_webhook");

    expect(first.outcome).toBe("posted");
    expect(second.outcome).toBe("already_recorded");
    expect(state.payments.size).toBe(1);
    expect(state.events).toHaveLength(1);
    expect(state.events[0].type).toBe("payment.received");
    expect(state.events[0].data.source).toBe("borrower_portal");
    expect(state.emails).toHaveLength(1);
    // The loser did not touch the note either.
    expect(state.updateNoteCalls).toHaveLength(1);
  });

  it("(3c) the winning writer also writes the Reg-Z application breakdown, exactly once (D4)", async () => {
    // The periodic-statement generator sums payment_applications only; a
    // posted payment without a breakdown there gets its statement refused.
    // The mirror row must carry THIS rule's split — fee included — and the
    // losing writer must not add a second one.
    FEES.owedCents = 2500;
    const first = await post("borrower_portal", session({ amount_total: 12500 }));
    const second = await post("stripe_webhook", session({ amount_total: 12500 }));

    expect(first.outcome).toBe("posted");
    expect(second.outcome).toBe("already_recorded");
    expect(state.applications.size).toBe(1);
    const app = [...state.applications.values()][0];
    expect(app.loanType).toBe("note");
    expect(app.loanId).toBe("42");
    expect(app.organizationId).toBe(7);
    // $125 paid: $25 fee collected from the excess, remaining $100 split
    // $50 interest / $50 principal — the same facts the payment row carries.
    expect(app.appliedToPrincipalCents).toBe(5000);
    expect(app.appliedToInterestCents).toBe(5000);
    expect(app.appliedToEscrowCents).toBe(0);
    expect(app.appliedToFeesCents).toBe(2500);
    expect(app.appliedToSuspenseCents).toBe(0);
    const bucketSum =
      app.appliedToPrincipalCents +
      app.appliedToInterestCents +
      app.appliedToEscrowCents +
      app.appliedToFeesCents +
      app.appliedToSuspenseCents;
    expect(bucketSum).toBe(12500);
  });

  it("(3b) the webhook winning emits the event the old webhook never did", async () => {
    await post("stripe_webhook");
    expect(state.events).toHaveLength(1);
    expect(state.events[0].data.source).toBe("stripe_webhook");
    expect(state.emails).toHaveLength(1);
  });

  it("a payment on a DEFAULTED note leaves it defaulted — reinstatement is the lender's call (audit of the fourth follow-up)", async () => {
    state.noteStatus = "defaulted";
    const result = await post("borrower_portal", session({ amount_total: 5000 }));
    expect(result.outcome).toBe("posted");
    expect(state.statusWritten).toBe("defaulted");
  });

  it("a payment on an active note keeps it active", async () => {
    await post("borrower_portal", session({ amount_total: 5000 }));
    expect(state.statusWritten).toBe("active");
  });

  it("(4) an unpaid session is refused before any write", async () => {
    const result = await post("stripe_webhook", session({ payment_status: "unpaid" }));
    expect(result).toEqual({ outcome: "refused", reason: "payment_not_completed" });
    expect(state.payments.size).toBe(0);
    expect(state.updateNoteCalls).toHaveLength(0);
    expect(state.events).toHaveLength(0);
    expect(state.emails).toHaveLength(0);
  });

  it("(4b) a session whose metadata names another note is refused before any write", async () => {
    const result = await post(
      "borrower_portal",
      session({ metadata: { type: "borrower_portal_payment", noteId: "43", organizationId: "7" } }),
    );
    expect(result).toEqual({ outcome: "refused", reason: "session_not_for_note" });
    expect(state.payments.size).toBe(0);
  });

  it("does not clear a pending-checkout slot that names a NEWER session", async () => {
    const olderNote = { ...NOTE_ROW, pendingCheckoutSessionId: "cs_newer" } as Note;
    state.lockedNote = { pendingCheckoutSessionId: "cs_newer" };
    await postBorrowerPortalCheckoutPayment({
      note: olderNote,
      stripeSession: session(),
      source: "stripe_webhook",
      now: NOW,
    });
    const patch = state.updateNoteCalls.at(-1)?.patch ?? {};
    expect(Object.prototype.hasOwnProperty.call(patch, "pendingCheckoutSessionId")).toBe(false);
  });

  it("applies no late fee when the note states no grace period", async () => {
    const noGrace = { ...NOTE_ROW, gracePeriodDays: null } as Note;
    const result = await postBorrowerPortalCheckoutPayment({
      note: noGrace,
      stripeSession: session(),
      source: "borrower_portal",
      now: NOW,
    });
    expect(result.outcome).toBe("posted");
    if (result.outcome === "posted") expect(result.lateFeeCents).toBe(0);
  });
});


// DEFECT-0098 — money beyond the payoff is not silently dropped.
describe("an overpayment beyond the payoff is recorded, reported and disclosed", () => {
  beforeEach(resetState);

  it("a $100 payment on a $50 balance: full amount kept, $47.85 unapplied, lender and borrower told", async () => {
    // Principal is capped at the $50 balance. 2026-12-21: the interest is the
    // payoff quote's, as for every payment that settles a note — 6% on $50 for
    // the 262 days since the note began (nothing has been paid yet) = $2.15.
    // It was one month's ($0.25) however long the note had run.
    const note = { ...NOTE_ROW, currentBalance: "50.00" } as typeof NOTE_ROW;
    state.noteBalance = "50.00";
    const out = await postBorrowerPortalCheckoutPayment({ note, stripeSession: session(), source: "borrower_portal", now: NOW });
    expect(out.outcome).toBe("posted");
    if (out.outcome !== "posted") return;
    expect(out.principalCents).toBe(5_000);
    expect(out.interestCents).toBe(215);
    expect(out.unappliedCents).toBe(4_785);
    // The ledger row still carries every cent the borrower sent.
    expect(Number(out.payment.amount)).toBe(100);
    // The lender sees it.
    expect(state.activities).toHaveLength(1);
    expect(String(state.activities[0].description)).toMatch(/exceeded the payoff by \$47\.85/);
    // The borrower is told.
    expect(String(state.emails[0].html)).toMatch(/\$47\.85 more than the remaining payoff/);
  });

  it("an ordinary installment records nothing unapplied", async () => {
    const out = await post("borrower_portal");
    expect(out.outcome).toBe("posted");
    if (out.outcome === "posted") expect(out.unappliedCents).toBe(0);
    expect(state.activities).toHaveLength(0);
  });
});

describe("an operator-recorded payment posts through the same rule (audit of 224a5c0)", () => {
  beforeEach(resetState);

  it("advances the installment and due date, applies the late-fee rule, emits payment.received — and sends no card receipt", async () => {
    const out = await postServicedNotePayment({
      note: NOTE_ROW,
      amountCents: 12_500,
      transactionId: "op:7:key-0001",
      source: "operator_recorded",
      paymentMethod: "check",
      now: NOW,
      sendReceipt: false,
    });
    expect(out.outcome).toBe("posted");
    const facts = ledgerFacts();
    expect(facts.nextPaymentDate).toEqual(new Date("2026-10-01T00:00:00Z"));
    expect(facts.scheduleStatuses).toEqual(["paid", "pending"]);
    expect(FEES.assessCalls).toHaveLength(1);
    expect(state.events).toHaveLength(1);
    expect(state.events[0].data).toMatchObject({ source: "operator_recorded", paymentMethod: "check" });
    expect(state.emails).toHaveLength(0);
    const row = [...state.payments.values()][0];
    expect(row).toMatchObject({ transactionId: "op:7:key-0001", paymentMethod: "check" });
  });
});
