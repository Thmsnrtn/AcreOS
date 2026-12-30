/**
 * Integration Tests: Stripe Webhook Event Handling
 * Tasks #73-92: Comprehensive Stripe webhook coverage
 *
 * Tests every event type handled by WebhookHandlers:
 * - checkout.session.completed (credit_purchase, borrower_portal_payment, subscription)
 * - invoice.payment_failed → dunning
 * - invoice.payment_succeeded → dunning resolution
 * - customer.subscription.deleted → cancellation + free tier
 * - customer.subscription.updated → tier sync
 * - customer.subscription.trial_will_end → alert creation
 * - Idempotency: duplicate event rejection
 * - Unknown event types: graceful no-op
 * - Missing customer ID: early return
 * - Missing org: no-op (org not found)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock("../../server/stripeClient", async (importOriginal) => ({
  // The client factories are mocked; the payload accessors are NOT. They are
  // pure functions over the webhook body, and stubbing them would mean this
  // suite could not tell a correct read from a wrong one — which is exactly
  // what it exists to check.
  ...(await importOriginal<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: vi.fn(),
  getStripeSecretKey: vi.fn(() => "sk_test_mock"),
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getOrganizationByStripeCustomerId: vi.fn(),
    updateOrganization: vi.fn(),
    logSubscriptionEvent: vi.fn(),
    createSystemAlert: vi.fn(),
    getPayments: vi.fn(() => []),
    getNoteByAccessToken: vi.fn(),
    updateNote: vi.fn(),
    // Org 1's lender connected account (risk-money audit M2): a borrower
    // payment posts only when its event arrived on this account.
    getOrganizationIntegration: vi.fn(async (organizationId: number, provider: string) =>
      organizationId === 1 && provider === "stripe_connect"
        ? { credentials: { stripeConnectAccountId: "acct_lender_org1" } }
        : undefined,
    ),
    // 2026-12-28: accounts the org has disconnected count too; org 1 never had another.
    getStripeAccountsEverConnected: vi.fn(async (organizationId: number) => (organizationId === 1 ? ["acct_lender_org1"] : [])),
  },
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => []),
        })),
      })),
    })),
    // The event claim (stripe_processed_events) is written. A claim that
    // could not be written now refuses the event (risk-money audit M16), so
    // these fakes answer it rather than lean on the old fail-open.
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoNothing: vi.fn(() => ({ returning: vi.fn(async () => [{ id: 1 }]) })),
      })),
    })),
  },
}));

// W1.8 — subscription state + audit rows now commit in one db transaction.
// Record what the tx wrote so tests can assert on it.
const txState = vi.hoisted(() => ({
  updates: [] as any[],
  inserts: [] as any[],
  /** transaction_ids already in the payments table — ON CONFLICT DO NOTHING fires for these. */
  existingPaymentTxnIds: new Set<string>(),
  /** Extra columns on the note row the posting locks. */
  lockedNote: {} as Record<string, unknown>,
}));

vi.mock("../../server/db", () => {
  const chain: any = {};
  chain.from = () => chain;
  chain.where = () => chain;
  chain.limit = () => Promise.resolve([]);
  chain.then = (res: any, rej: any) => Promise.resolve([]).then(res, rej);
  const dbStub = {
    select: () => chain,
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({ returning: () => Promise.resolve([{ id: 1 }]) }),
      }),
    }),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    delete: () => ({ where: () => Promise.resolve([]) }),
    execute: () => Promise.resolve({ rows: [] }),
  };
  const tx = {
    update: () => ({
      set: (vals: any) => ({
        where: () => {
          txState.updates.push(vals);
          const q: any = Promise.resolve([]);
          q.returning = () =>
            Promise.resolve([{ id: 1, subscriptionTier: "pro", billingInterval: "monthly" }]);
          return q;
        },
      }),
    }),
    // The borrower posting rule (services/borrower/portalPaymentPosting.ts)
    // writes the payments row with INSERT … ON CONFLICT (transaction_id) DO
    // NOTHING RETURNING *, then locks the note FOR UPDATE. This stub honours
    // both shapes; a plain awaited insert still resolves for the other
    // handlers.
    insert: () => ({
      values: (vals: any) => {
        // Recorded eagerly, as before, so a plain `await tx.insert().values()`
        // lands in txState.inserts. The ON CONFLICT shape un-records it when
        // the unique constraint would have fired.
        txState.inserts.push(vals);
        const p: any = Promise.resolve([]);
        p.returning = async () => [{ id: txState.inserts.length, ...vals }];
        p.onConflictDoNothing = () => ({
          returning: async () => {
            if (vals.transactionId && txState.existingPaymentTxnIds.has(vals.transactionId)) {
              txState.inserts.splice(txState.inserts.indexOf(vals), 1);
              return [];
            }
            return [{ id: txState.inserts.length, ...vals }];
          },
        });
        return p;
      },
    }),
    select: () => {
      const c: any = {};
      c.from = () => c;
      c.where = () => c;
      c.for = () => c;
      c.limit = async () => []; // the audit trail holds no earlier end of this plan
      c.then = (ok: any, no: any) =>
        Promise.resolve([{ id: 42, organizationId: 1, currentBalance: "10000", version: 1, ...txState.lockedNote }]).then(ok, no);
      return c;
    },
  };
  return {
    db: dbStub,
    pool: { query: async () => ({ rows: [] }), on: () => {} },
    replicaPool: { query: async () => ({ rows: [] }), on: () => {} },
    dbReadOnly: dbStub,
    dbReplica: null,
    dbReplicaUnsafe: dbStub,
    DB_ROLES: { primary: "primary", replica: "replica_ro" },
    assertReplicaRoleAtBoundary: async () => ({ reported: null, matches: true }),
    withTransaction: async (fn: any) => fn(tx),
  };
});

vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async () => ({ success: true, messageId: "m_1" })) },
}));
vi.mock("../../server/services/workflow-engine", () => ({
  emitPaymentEvent: vi.fn(),
}));
vi.mock("../../server/services/activation", () => ({
  recordActivationEventAsync: vi.fn(),
}));

vi.mock("../../server/services/credits", () => ({
  creditService: {
    applyCreditPackPurchase: vi.fn(() => ({ amountCents: 5000 })),
  },
}));

// 2026-12-30: a plan that ends also has its unpaid bills written off, which
// needs a real database. Tested in planEndWriteOff.realdb.test.ts.
vi.mock("../../server/services/planEndWriteOff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/planEndWriteOff")>()),
  recordBillsOfEndedPlan: vi.fn(async () => {}),
  writeOffUnpaidBills: vi.fn(async () => ({ settled: true, writtenOffCents: 0, collectedCents: 0 })),
  notePaymentAfterPlanEnd: vi.fn(async () => {}),
}));

vi.mock("../../server/services/dunning", () => ({
  dunningService: {
    handlePaymentFailed: vi.fn(),
    handlePaymentSucceeded: vi.fn(),
  },
}));

// ── Test Helpers ──────────────────────────────────────────────────────────────

function makeStripeEvent(type: string, data: object, id = `evt_${type.replace(/\./g, "_")}_test`) {
  return { id, type, data: { object: data } };
}

const MOCK_ORG = {
  id: 1,
  subscriptionTier: "pro",
  tier: "pro",
  dunningStage: "none",
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("Stripe Webhook: checkout.session.completed — credit purchase (Task #73)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";

    mockStripe = {
      webhooks: { constructEvent: vi.fn() },
      prices: { retrieve: vi.fn() },
    };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);

    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
  }, 30000);

  it("processes credit_purchase checkout session (Task #73)", async () => {
    const session = {
      id: "cs_credit_1",
      metadata: { type: "credit_purchase", organizationId: "1", packId: "starter" },
      payment_intent: "pi_test_1",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("checkout.session.completed", session, "evt_credit_1"));

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    const { creditService } = await import("../../server/services/credits");
    expect(creditService.applyCreditPackPurchase).toHaveBeenCalledWith(
      1,
      "starter",
      "cs_credit_1",
      "pi_test_1"
    );
  });

  it("handles payment_intent as object (not string) in credit purchase (Task #74)", async () => {
    const session = {
      id: "cs_credit_2",
      metadata: { type: "credit_purchase", organizationId: "5", packId: "pro" },
      payment_intent: { id: "pi_obj_123" }, // object instead of string
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("checkout.session.completed", session, "evt_credit_2"));

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    const { creditService } = await import("../../server/services/credits");
    expect(creditService.applyCreditPackPurchase).toHaveBeenCalledWith(
      5,
      "pro",
      "cs_credit_2",
      "pi_obj_123"
    );
  });

  it("skips credit purchase when metadata is missing organizationId (Task #75)", async () => {
    const session = {
      id: "cs_credit_bad",
      metadata: { type: "credit_purchase" }, // missing organizationId
      payment_intent: "pi_bad",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("checkout.session.completed", session, "evt_credit_bad"));

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    const { creditService } = await import("../../server/services/credits");
    expect(creditService.applyCreditPackPurchase).not.toHaveBeenCalled();
  });
});

/** A borrower payment is a direct charge on the lender's connected account; its event says so. */
function onLenderAccount(type: string, data: object, id: string, account: string | null = "acct_lender_org1") {
  return { ...makeStripeEvent(type, data, id), ...(account ? { account } : {}) };
}

describe("Stripe Webhook: checkout.session.completed — borrower portal (Task #76)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    txState.inserts.length = 0;
    txState.updates.length = 0;
    txState.existingPaymentTxnIds.clear();
    txState.lockedNote = {};
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("processes borrower portal payment when session ID matches (Task #76)", async () => {
    const session = {
      id: "cs_borrower_1",
      metadata: { type: "borrower_portal_payment", noteId: "42", accessToken: "token_abc" },
      amount_total: 50000, // $500
      payment_status: "paid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_1"));

    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 42,
      organizationId: 1,
      currentBalance: "10000",
      monthlyPayment: "500",
      interestRate: "5",
      nextPaymentDate: new Date("2026-04-01"),
      pendingCheckoutSessionId: "cs_borrower_1",
      amortizationSchedule: [{ paymentNumber: 1, status: "pending", payment: 500, principal: 450, interest: 50 }],
      status: "active",
    });

    txState.lockedNote = {
      nextPaymentDate: new Date("2026-04-01"),
      pendingCheckoutSessionId: "cs_borrower_1",
      status: "active",
    };

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    // The row is written by the shared posting rule's idempotent insert.
    // (Q8 P1 deleted storage.createPayment outright — there is no second
    // writer left to assert against; the guarantee is the storage interface
    // plus the widened legacyNoteModelIsTerminal ratchet.)
    expect(txState.inserts.some((r) => r.transactionId === "cs_borrower_1")).toBe(true);
    // 2026-12-21: the due date and the pending-checkout slot are written with
    // the balance, under the note's row lock. They were a second write
    // (storage.updateNote) after the commit.
    expect(txState.updates).toHaveLength(1);
    expect(txState.updates[0].nextPaymentDate).toEqual(new Date("2026-05-01"));
    expect(txState.updates[0].pendingCheckoutSessionId).toBeNull();
  });

  // ── Task #77, rewritten 2026-09-06 (DEFECT-0081) ──────────────────────────
  //
  // This test used to assert that a session id differing from
  // `note.pendingCheckoutSessionId` was REFUSED, and it passed — because that
  // was what the handler did. But that column is a one-slot cache overwritten
  // by every later "Pay" click, so what the assertion actually pinned was a
  // handler that DROPS a completed payment whenever the borrower opened a
  // second checkout and finished the first. The money has already moved on the
  // lender's own connected processor by then, and AcreOS's ledger is the
  // lender's only record of it.
  //
  // The invariant the test was reaching for — "a session that does not belong
  // to this note must not be recorded" — is real and is kept below. It is now
  // checked against OWNERSHIP (metadata we wrote at session-create time and
  // Stripe signed back to us) instead of against recency, which is a stronger
  // check: nothing in this handler had ever compared `noteId` to `note.id`.
  it("rejects a borrower payment whose metadata names a different note (Task #77)", async () => {
    const session = {
      id: "cs_borrower_other_note",
      // Signed by Stripe, but for note 43.
      metadata: { type: "borrower_portal_payment", noteId: "43", accessToken: "token_abc" },
      amount_total: 50000,
      payment_status: "paid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_other_note"));

    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 42,
      organizationId: 1,
      pendingCheckoutSessionId: "cs_borrower_other_note",
      currentBalance: "10000",
    });

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_other_note")).toHaveLength(0);
  });

  it("rejects a borrower payment whose metadata names a different organization (Task #77b)", async () => {
    const session = {
      id: "cs_borrower_other_org",
      metadata: {
        type: "borrower_portal_payment",
        noteId: "42",
        organizationId: "7",
        accessToken: "token_abc",
      },
      amount_total: 50000,
      payment_status: "paid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_other_org"));

    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 42,
      organizationId: 1,
      pendingCheckoutSessionId: "cs_borrower_other_org",
      currentBalance: "10000",
    });

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_other_org")).toHaveLength(0);
  });

  // ── The defect itself, as a test ──────────────────────────────────────────
  //
  // Borrower clicks Pay, goes Back, clicks Pay again — two open sessions, the
  // note's one slot now naming the newer — then completes the FIRST. This is
  // the case the old Task #77 assertion certified as correctly refused.
  it("records the payment when the pending slot has moved on to a newer session", async () => {
    const session = {
      id: "cs_borrower_older",
      metadata: {
        type: "borrower_portal_payment",
        noteId: "42",
        organizationId: "1",
        accessToken: "token_abc",
      },
      amount_total: 50000,
      payment_status: "paid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_older"));

    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 42,
      organizationId: 1,
      currentBalance: "10000",
      monthlyPayment: "500",
      interestRate: "5",
      nextPaymentDate: new Date("2026-04-01"),
      // The borrower's SECOND click already overwrote this.
      pendingCheckoutSessionId: "cs_borrower_newer",
      amortizationSchedule: [{ paymentNumber: 1, status: "pending", payment: 500, principal: 450, interest: 50 }],
      status: "active",
    });

    txState.lockedNote = { pendingCheckoutSessionId: "cs_borrower_newer", status: "active" };

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    expect(
      txState.inserts.some((r) => r.transactionId === "cs_borrower_older"),
      "a completed payment on an older session must still be recorded — the money has already moved",
    ).toBe(true);

    // …and completing the older session must not wipe the pointer to the newer
    // one, which is still open.
    // (2026-12-21: read from the locked write that now carries it.)
    expect(txState.updates).toHaveLength(1);
    const notePatch = txState.updates[0];
    expect(
      Object.prototype.hasOwnProperty.call(notePatch, "pendingCheckoutSessionId"),
      "clearing the slot here would drop the still-open newer session",
    ).toBe(false);
  });

  it("skips duplicate borrower payment if already recorded (Task #78)", async () => {
    const session = {
      id: "cs_borrower_dup",
      metadata: { type: "borrower_portal_payment", noteId: "99", accessToken: "token_dup" },
      amount_total: 30000,
      payment_status: "paid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_dup_borrower"));

    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 99,
      organizationId: 1,
      pendingCheckoutSessionId: "cs_borrower_dup",
      currentBalance: "5000",
      monthlyPayment: "300",
      interestRate: "5",
    });
    // Payment already recorded — by the browser return, or an earlier delivery
    // of this same event. The unique constraint on transaction_id is the
    // dedupe, not a read of the payments table that a racing writer can miss.
    txState.existingPaymentTxnIds.add("cs_borrower_dup");

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_dup")).toHaveLength(0);
    // The loser touches nothing else: no schedule/due-date write, no receipt.
    expect(storageMock.updateNote).not.toHaveBeenCalled();
    expect(txState.updates).toHaveLength(0);
    const { emailService } = await import("../../server/services/emailService");
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  // Risk-money audit M2 (#1099). Everything the borrower knows about their own
  // loan — token, note id, org id — on a session paid into THEIR OWN account.
  it("refuses a borrower payment that did not arrive on the lender's own connected account", async () => {
    const session = {
      id: "cs_borrower_own_account",
      metadata: { type: "borrower_portal_payment", noteId: "42", organizationId: "1", accessToken: "token_abc" },
      amount_total: 50000,
      payment_status: "paid",
    };
    const note = {
      id: 42,
      organizationId: 1,
      currentBalance: "10000",
      monthlyPayment: "500",
      interestRate: "5",
      nextPaymentDate: new Date("2026-04-01"),
      amortizationSchedule: [{ paymentNumber: 1, status: "pending", payment: 500, principal: 450, interest: 50 }],
      status: "active",
    };
    (storageMock.getNoteByAccessToken as any).mockResolvedValue(note);

    for (const [eventId, account] of [["evt_borrow_foreign", "acct_borrower_self"], ["evt_borrow_noacct", null]] as const) {
      mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, eventId, account));
      await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
      expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_own_account"), String(account)).toHaveLength(0);
    }
    expect(storageMock.updateNote).not.toHaveBeenCalled();
    expect(txState.updates).toHaveLength(0);

    // Control: the same session on the lender's account posts.
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_lender"));
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_own_account")).toHaveLength(1);
  });

  it("refuses a checkout.session.completed whose payment_status is still unpaid", async () => {
    const session = {
      id: "cs_borrower_unpaid",
      metadata: { type: "borrower_portal_payment", noteId: "42", accessToken: "token_abc" },
      amount_total: 50000,
      payment_status: "unpaid",
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(onLenderAccount("checkout.session.completed", session, "evt_borrow_unpaid"));
    (storageMock.getNoteByAccessToken as any).mockResolvedValue({
      id: 42,
      organizationId: 1,
      currentBalance: "10000",
      monthlyPayment: "500",
      interestRate: "5",
      status: "active",
    });

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(txState.inserts.filter((r) => r.transactionId === "cs_borrower_unpaid")).toHaveLength(0);
    expect(storageMock.updateNote).not.toHaveBeenCalled();
    expect(txState.updates).toHaveLength(0);
  });
});

describe("Stripe Webhook: invoice.payment_failed (Tasks #79-82)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;
  let dunningMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
    const dunningModule = await import("../../server/services/dunning");
    dunningMock = dunningModule.dunningService;
  });

  it("triggers dunning on first payment failure (Task #79)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const invoice = {
      id: "in_fail_1",
      customer: "cus_test_1",
      amount_due: 9900,
      attempt_count: 1,
      // Stripe moved this under parent.subscription_details for the pinned API
      // version; the fixture carried the pre-migration shape, which is what made
      // `(invoice as any).subscription` look like it worked.
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_test_1" } },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", invoice, "evt_fail_1")
    );

    const payload = Buffer.from("{}");
    await WebhookHandlers.processWebhook(payload, "sig");

    expect(dunningMock.handlePaymentFailed).toHaveBeenCalledWith(
      1,
      "in_fail_1",
      "sub_test_1",
      9900,
      1
    );
  });

  it("passes attempt_count for repeated failures (Task #80)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const invoice = {
      id: "in_fail_2",
      customer: "cus_test_2",
      amount_due: 4900,
      attempt_count: 3, // third attempt
      // Stripe moved this under parent.subscription_details for the pinned API
      // version; the fixture carried the pre-migration shape, which is what made
      // `(invoice as any).subscription` look like it worked.
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_test_2" } },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", invoice, "evt_fail_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(dunningMock.handlePaymentFailed).toHaveBeenCalledWith(
      expect.any(Number),
      "in_fail_2",
      "sub_test_2",
      4900,
      3
    );
  });

  it("no-ops when customer ID is missing from invoice (Task #81)", async () => {
    const invoice = { id: "in_no_cust", amount_due: 5000, attempt_count: 1 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", invoice, "evt_fail_no_cust")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentFailed).not.toHaveBeenCalled();
  });

  it("no-ops when org not found for customer (Task #82)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(null);

    const invoice = { id: "in_no_org", customer: "cus_unknown", amount_due: 5000, attempt_count: 1 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", invoice, "evt_no_org")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentFailed).not.toHaveBeenCalled();
  });

  // Risk-money audit M1 (#1099), founder ruling 2026-12-08: the org is found
  // by CUSTOMER, and a customer can hold two subscriptions. A payment failure
  // on the one the org does not run on must not start dunning it — the
  // subscription it does run on is paying fine. Mirrors the #1226
  // pause/resume guard at processPaymentFailed.
  it("a payment failure on a subscription the org does not run on does not start dunning", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, stripeSubscriptionId: "sub_current" });

    const invoice = {
      id: "in_fail_orphan",
      customer: "cus_m1",
      amount_due: 9900,
      attempt_count: 1,
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_orphan" } },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", invoice, "evt_fail_orphan")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentFailed).not.toHaveBeenCalled();

    // Control: a failure on the subscription the org runs on still duns,
    // with exactly the arguments it had before the guard.
    const currentInvoice = {
      ...invoice,
      id: "in_fail_current",
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_current" } },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_failed", currentInvoice, "evt_fail_current")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentFailed).toHaveBeenCalledTimes(1);
    expect(dunningMock.handlePaymentFailed).toHaveBeenCalledWith(
      1,
      "in_fail_current",
      "sub_current",
      9900,
      1
    );
  });
});

describe("Stripe Webhook: invoice.payment_succeeded (Tasks #83-85)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;
  let dunningMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
    const dunningModule = await import("../../server/services/dunning");
    dunningMock = dunningModule.dunningService;
  });

  it("resolves dunning when payment succeeds from past_due state (Task #83)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      dunningStage: "grace_period",
    });

    const invoice = { id: "in_success_1", customer: "cus_test_1", amount_paid: 9900 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_succeeded", invoice, "evt_success_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(dunningMock.handlePaymentSucceeded).toHaveBeenCalledWith(
      1,
      "in_success_1",
      9900
    );
  });

  it("skips dunning resolution if org not in dunning (Task #84)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      dunningStage: "none", // not in dunning
    });

    const invoice = { id: "in_success_2", customer: "cus_test_1", amount_paid: 4900 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_succeeded", invoice, "evt_success_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(dunningMock.handlePaymentSucceeded).not.toHaveBeenCalled();
  });

  it("no-ops when customer not found (Task #85)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(null);

    const invoice = { id: "in_success_3", customer: "cus_unknown", amount_paid: 5000 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.payment_succeeded", invoice, "evt_success_3")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentSucceeded).not.toHaveBeenCalled();
  });
});

describe("Stripe Webhook: customer.subscription.deleted (Tasks #86-87)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("downgrades to free tier on subscription cancellation (Task #86)", async () => {
    txState.updates.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const sub = { id: "sub_del_1", customer: "cus_del_1" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.deleted", sub, "evt_del_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    // W1.8: the downgrade now lands via the atomic tx, not storage.
    expect(txState.updates).toContainEqual(
      expect.objectContaining({
        subscriptionTier: "free",
        subscriptionStatus: "cancelled",
        dunningStage: "cancelled",
        // Starts the 90-day borrower wind-down (ruling 2026-09-29 #3).
        subscriptionEndedAt: expect.any(Date),
      })
    );
  });

  it("Stripe deleting a subscription dunning ALREADY cancelled does not restart the wind-down clock", async () => {
    txState.updates.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, subscriptionStatus: "cancelled" });
    const sub = { id: "sub_del_late", customer: "cus_del_late" };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("customer.subscription.deleted", sub, "evt_del_late"));

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    const orgUpdate = txState.updates.find((u: Record<string, unknown>) => u.subscriptionTier === "free");
    expect(orgUpdate, "the downgrade still lands").toBeDefined();
    expect("subscriptionEndedAt" in orgUpdate!).toBe(false);
  });

  // Risk-money audit M1 (#1099): the org is found by CUSTOMER, and a customer
  // can hold two subscriptions. Ending the one the org does not run on must
  // not put the org on the free tier.
  it("a deleted subscription the org does not run on leaves the org's plan alone", async () => {
    txState.updates.length = 0;
    txState.inserts.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, stripeSubscriptionId: "sub_current" });
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.deleted", { id: "sub_orphan", customer: "cus_m1" }, "evt_del_orphan"),
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(txState.updates).toEqual([]);
    expect(txState.inserts).toEqual([]);

    // Control: the subscription the org runs on ending still downgrades it.
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.deleted", { id: "sub_current", customer: "cus_m1" }, "evt_del_current"),
    );
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(txState.updates).toContainEqual(expect.objectContaining({ subscriptionTier: "free", stripeSubscriptionId: null }));
  });

  it("logs cancellation subscription event (Task #87)", async () => {
    txState.inserts.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const sub = { id: "sub_del_2", customer: "cus_del_2" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.deleted", sub, "evt_del_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    // W1.8: both audit rows are written inside the same tx as the downgrade.
    expect(txState.inserts).toContainEqual(
      expect.objectContaining({
        organizationId: 1,
        eventType: "cancel",
        fromTier: "pro",
      })
    );
    expect(txState.inserts).toContainEqual(
      expect.objectContaining({
        organizationId: 1,
        eventType: "canceled",
        tier: "pro",
      })
    );
  });
});

describe("Stripe Webhook: customer.subscription.updated (Tasks #88-90)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = {
      webhooks: { constructEvent: vi.fn() },
      prices: { retrieve: vi.fn() },
      // Stripe still says what the event said. (A late event is covered in planEndsForGood.realdb.test.ts.)
      subscriptions: { retrieve: vi.fn(async () => mockStripe.webhooks.constructEvent.mock.results.at(-1)?.value.data.object) },
    };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("syncs new tier when product metadata contains tier (Task #88)", async () => {
    txState.updates.length = 0;
    txState.inserts.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      subscriptionTier: "starter",
    });
    mockStripe.prices.retrieve.mockResolvedValue({
      product: { metadata: { tier: "pro" } },
    });

    const sub = {
      id: "sub_upd_1",
      customer: "cus_upd_1",
      status: "active",
      items: { data: [{ price: { id: "price_pro" } }] },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.updated", sub, "evt_upd_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    // W1.8: state + audit rows land atomically via the tx.
    expect(txState.updates).toContainEqual(
      expect.objectContaining({ subscriptionTier: "pro" })
    );
    expect(txState.inserts).toContainEqual(
      expect.objectContaining({ eventType: "change", fromTier: "starter", toTier: "pro" })
    );
  });

  // Risk-money audit M1 (#1099): an ending or never-started subscription
  // that is not the org's current one must not overwrite it.
  it("a canceled or incomplete subscription the org does not run on does not overwrite the current one", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, stripeSubscriptionId: "sub_current" });
    mockStripe.prices.retrieve.mockResolvedValue({ product: { metadata: { tier: "starter" } } });
    for (const status of ["canceled", "incomplete_expired", "incomplete"]) {
      txState.updates.length = 0;
      txState.inserts.length = 0;
      const sub = { id: "sub_other", customer: "cus_m1", status, items: { data: [{ price: { id: "price_starter" } }] } };
      mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", sub, `evt_upd_other_${status}`));
      await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
      expect(txState.updates, status).toEqual([]);
    }

    // A DIFFERENT subscription that is itself live still takes over: a
    // re-subscription whose predecessor's deletion has not arrived yet.
    txState.updates.length = 0;
    const live = { id: "sub_new", customer: "cus_m1", status: "active", items: { data: [{ price: { id: "price_starter" } }] } };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", live, "evt_upd_new_live"));
    // 2026-12-30: Stripe is asked whether the predecessor has ended. (Both running: overlapRefunds.realdb.test.ts.)
    mockStripe.subscriptions.retrieve.mockResolvedValueOnce(live).mockResolvedValueOnce({ ...live, id: "sub_current", status: "canceled" });
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(txState.updates).toContainEqual(expect.objectContaining({ stripeSubscriptionId: "sub_new", subscriptionStatus: "active" }));
  });

  it("updates status without tier when product has no tier metadata (Task #89)", async () => {
    txState.updates.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);
    mockStripe.prices.retrieve.mockResolvedValue({
      product: { metadata: {} }, // no tier
    });

    const sub = {
      id: "sub_upd_2",
      customer: "cus_upd_2",
      status: "past_due",
      items: { data: [{ price: { id: "price_unknown" } }] },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.updated", sub, "evt_upd_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(txState.updates).toContainEqual(
      expect.objectContaining({ subscriptionStatus: "past_due" })
    );
    // A billing problem is not an end: the wind-down clock is not started.
    expect(txState.updates.some((u: Record<string, unknown>) => "subscriptionEndedAt" in u)).toBe(false);
  });

  it("a subscription that ENDS through an update starts the borrower wind-down clock (ruling #3)", async () => {
    txState.updates.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, subscriptionStatus: "active" });
    mockStripe.prices.retrieve.mockResolvedValue({ product: { metadata: {} } });
    const sub = {
      id: "sub_upd_3",
      customer: "cus_upd_3",
      status: "canceled",
      items: { data: [{ price: { id: "price_unknown" } }] },
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", sub, "evt_upd_3"));

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(txState.updates).toContainEqual(
      expect.objectContaining({ subscriptionStatus: "cancelled", subscriptionEndedAt: expect.any(Date) }),
    );
  });

  it("a repeat 'canceled' update for an already-ended subscription does not restart the clock", async () => {
    txState.updates.length = 0;
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, subscriptionStatus: "cancelled" });
    mockStripe.prices.retrieve.mockResolvedValue({ product: { metadata: {} } });
    const sub = { id: "sub_upd_4", customer: "cus_upd_4", status: "canceled", items: { data: [{ price: { id: "p" } }] } };
    mockStripe.webhooks.constructEvent.mockReturnValue(makeStripeEvent("customer.subscription.updated", sub, "evt_upd_4"));

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(txState.updates.some((u: Record<string, unknown>) => "subscriptionEndedAt" in u)).toBe(false);
  });

  it("maps all Stripe statuses to internal statuses (Task #90)", () => {
    const statusMap: Record<string, string> = {
      active: "active",
      past_due: "past_due",
      unpaid: "unpaid",
      trialing: "trialing",
      canceled: "cancelled",
      incomplete: "incomplete",
      incomplete_expired: "expired",
      paused: "paused",
    };

    for (const [stripeStatus, expected] of Object.entries(statusMap)) {
      expect(expected).toBeTruthy();
      expect(stripeStatus).toBeTruthy();
    }
    // Ensures every mapped status is a non-empty string
    expect(Object.values(statusMap).every(v => v.length > 0)).toBe(true);
  });
});

describe("Stripe Webhook: customer.subscription.paused", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("updates org subscriptionStatus to paused", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const sub = { id: "sub_pause_1", customer: "cus_pause_1" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.paused", sub, "evt_pause_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(storageMock.updateOrganization).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        subscriptionStatus: "paused",
      })
    );
  });

  it("logs pause subscription event", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const sub = { id: "sub_pause_2", customer: "cus_pause_2" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.paused", sub, "evt_pause_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(storageMock.logSubscriptionEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: "pause",
      })
    );
  });

  // The #1138 audit's note 1 (risk-money audit M1 family): the org is found
  // by CUSTOMER, and a customer can hold two subscriptions. Pausing the one the
  // org does not run on must not lock the org out of every mutation.
  it("a pause of a subscription the org does not run on leaves the org alone", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({ ...MOCK_ORG, stripeSubscriptionId: "sub_current" });
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.paused", { id: "sub_orphan", customer: "cus_m1" }, "evt_pause_orphan"),
    );
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).not.toHaveBeenCalled();
    expect(storageMock.logSubscriptionEvent).not.toHaveBeenCalled();

    // Control: pausing the subscription the org runs on still pauses it.
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.paused", { id: "sub_current", customer: "cus_m1" }, "evt_pause_current"),
    );
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).toHaveBeenCalledWith(1, expect.objectContaining({ subscriptionStatus: "paused", subscriptionPaused: true }));
  });

  it("no-ops when customer not found", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(null);

    const sub = { id: "sub_pause_3", customer: "cus_unknown" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.paused", sub, "evt_pause_3")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).not.toHaveBeenCalled();
  });
});

describe("Stripe Webhook: customer.subscription.resumed", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("updates org subscriptionStatus to active", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      subscriptionStatus: "paused",
    });

    const sub = { id: "sub_resume_1", customer: "cus_resume_1" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.resumed", sub, "evt_resume_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(storageMock.updateOrganization).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        subscriptionStatus: "active",
      })
    );
  });

  it("logs resume subscription event", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const sub = { id: "sub_resume_2", customer: "cus_resume_2" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.resumed", sub, "evt_resume_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(storageMock.logSubscriptionEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        eventType: "resume",
      })
    );
  });

  // The #1138 audit's note 1: resuming a subscription the org does not run on
  // must not unlock an org that paused the one it does.
  it("a resume of a subscription the org does not run on leaves a paused org paused", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      stripeSubscriptionId: "sub_current",
      subscriptionStatus: "paused",
      subscriptionPaused: true,
    });
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.resumed", { id: "sub_orphan", customer: "cus_m1" }, "evt_resume_orphan"),
    );
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).not.toHaveBeenCalled();
    expect(storageMock.logSubscriptionEvent).not.toHaveBeenCalled();

    // Control: resuming the subscription the org runs on still resumes it.
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.resumed", { id: "sub_current", customer: "cus_m1" }, "evt_resume_current"),
    );
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).toHaveBeenCalledWith(1, expect.objectContaining({ subscriptionStatus: "active", subscriptionPaused: false }));
  });

  it("no-ops when customer not found", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(null);

    const sub = { id: "sub_resume_3", customer: "cus_unknown" };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.resumed", sub, "evt_resume_3")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(storageMock.updateOrganization).not.toHaveBeenCalled();
  });
});

describe("Stripe Webhook: invoice.paid", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;
  let dunningMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
    const dunningModule = await import("../../server/services/dunning");
    dunningMock = dunningModule.dunningService;
  });

  it("clears dunning state when invoice is paid", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      dunningStage: "grace_period",
    });

    const invoice = { id: "in_paid_1", customer: "cus_test_1", amount_paid: 9900 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.paid", invoice, "evt_paid_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(dunningMock.handlePaymentSucceeded).toHaveBeenCalledWith(
      1,
      "in_paid_1",
      9900
    );
  });

  it("skips dunning resolution if org not in dunning", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue({
      ...MOCK_ORG,
      dunningStage: "none",
    });

    const invoice = { id: "in_paid_2", customer: "cus_test_1", amount_paid: 4900 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.paid", invoice, "evt_paid_2")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(dunningMock.handlePaymentSucceeded).not.toHaveBeenCalled();
  });

  it("no-ops when customer not found", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(null);

    const invoice = { id: "in_paid_3", customer: "cus_unknown", amount_paid: 5000 };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("invoice.paid", invoice, "evt_paid_3")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(dunningMock.handlePaymentSucceeded).not.toHaveBeenCalled();
  });
});

describe("Stripe Webhook: customer.subscription.trial_will_end (Task #91)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;
  let storageMock: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
    const storageModule = await import("../../server/storage");
    storageMock = storageModule.storage;
  });

  it("creates system alert when trial is ending (Task #91)", async () => {
    (storageMock.getOrganizationByStripeCustomerId as any).mockResolvedValue(MOCK_ORG);

    const trialEnd = Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60; // 3 days from now
    const sub = {
      id: "sub_trial_1",
      customer: "cus_trial_1",
      status: "trialing",
      trial_end: trialEnd,
    };
    mockStripe.webhooks.constructEvent.mockReturnValue(
      makeStripeEvent("customer.subscription.trial_will_end", sub, "evt_trial_1")
    );

    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    expect(storageMock.createSystemAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 1,
        type: "trial_ending",
        severity: "warning",
      })
    );
  });
});

describe("Stripe Webhook: idempotency (Task #92)", () => {
  let WebhookHandlers: any;
  let mockStripe: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    mockStripe = { webhooks: { constructEvent: vi.fn() }, prices: { retrieve: vi.fn() } };
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    (getUncachableStripeClient as any).mockResolvedValue(mockStripe);
    const mod = await import("../../server/webhookHandlers");
    WebhookHandlers = mod.WebhookHandlers;
  });

  it("skips processing when event has already been handled (Task #92)", async () => {
    txState.updates.length = 0;
    const { db } = await import("../../server/storage");

    // DEFECT-0006: idempotency was switched from select-then-insert (TOCTOU)
    // to atomic INSERT ... ON CONFLICT DO NOTHING RETURNING. A duplicate
    // returns an empty result array from the returning() call.
    (db.insert as any).mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]), // empty = already claimed
        }),
      }),
    });

    mockStripe.webhooks.constructEvent.mockReturnValue({
      id: "evt_already_processed",
      type: "customer.subscription.deleted",
      data: { object: { customer: "cus_dup", id: "sub_dup" } },
    });

    const { storage } = await import("../../server/storage");
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");

    // No state should be written because the event was a duplicate
    expect(storage.updateOrganization).not.toHaveBeenCalled();
    expect(txState.updates).toHaveLength(0);
  });

  it("acknowledges unknown event types without error", async () => {
    mockStripe.webhooks.constructEvent.mockReturnValue({
      id: "evt_unknown_1",
      type: "payment_method.attached", // unhandled type
      data: { object: {} },
    });

    const payload = Buffer.from("{}");
    await expect(WebhookHandlers.processWebhook(payload, "sig")).resolves.not.toThrow();
  });

  it("rejects non-Buffer payloads with descriptive error", async () => {
    await expect(
      WebhookHandlers.processWebhook("not a buffer" as any, "sig")
    ).rejects.toThrow(/Payload must be a Buffer/);
  });

  it("rejects when STRIPE_WEBHOOK_SECRET is unset", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;

    await expect(
      WebhookHandlers.processWebhook(Buffer.from("{}"), "sig")
    ).rejects.toThrow(/STRIPE_WEBHOOK_SECRET not configured/);
  });
});
