/**
 * Wave B "wire the engine" — payment.* workflow events.
 *
 * `emitPaymentEvent` shipped with zero call sites, so every note-servicing
 * and rent automation hanging off `payment.received` / `payment.missed` sat
 * idle. These tests pin the four emit sites and, more importantly, the
 * money-path discipline around them:
 *
 *   1. exactly ONE emit per posted payment row (never per retry);
 *   2. the emit happens AFTER the ledger write commits;
 *   3. an emit that throws NEVER fails the payment.
 *
 * No DATABASE_URL required — the db module and the workflow engine's
 * emitter are both mocked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────────
// `emitPaymentEvent` is replaced; every other real export of the workflow
// engine stays intact (other modules in the import graph use them).
const { emitSpy, durableSpy, dbMock, callOrder } = vi.hoisted(() => ({
  emitSpy: vi.fn(),
  // The scheduled detectors hand off durably (DEFECT-0114).
  durableSpy: vi.fn(),
  dbMock: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },
  callOrder: [] as string[],
}));

vi.mock("../../server/services/workflow-engine", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, emitPaymentEvent: emitSpy, emitDurablePaymentEvent: durableSpy };
});

vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, db: dbMock };
});

import {
  buildNotePaymentEventData,
  daysLateForNotePayment,
  emitNotePaymentWorkflowEvent,
  type PostedNotePayment,
} from "../../server/routes-notes";
import {
  buildRentPaymentEventData,
  daysLateForRentPayment,
  emitRentPaymentReceived,
  registerRentLedgerRoutes,
  type PostedRentPayment,
} from "../../server/routes-rent-ledger";
import {
  buildBorrowerPaymentEventData,
  daysLateForBorrowerPayment,
  emitBorrowerPaymentReceived,
  type PostedBorrowerPayment,
} from "../../server/services/borrower/portalPaymentPosting";
import {
  emitPaymentMissedForFinding,
  classifyPaymentsDue,
} from "../../server/services/notePaymentDueDetector";

beforeEach(() => {
  durableSpy.mockReset();
  durableSpy.mockResolvedValue({ staged: true });
  emitSpy.mockReset();
  emitSpy.mockImplementation(() => {
    callOrder.push("emit");
  });
  dbMock.select.mockReset();
  dbMock.insert.mockReset();
  dbMock.update.mockReset();
  dbMock.transaction.mockReset();
  callOrder.length = 0;
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

function postedNotePayment(over: Partial<PostedNotePayment> = {}): PostedNotePayment {
  return {
    organizationId: 7,
    noteId: "note-uuid-1",
    noteNumber: "N-1001",
    payerName: "Maria Delgado",
    borrowerId: null,
    paymentId: "payment-uuid-1",
    paymentType: "regular",
    paymentMethod: "ach",
    paymentDate: "2026-07-05",
    principalCents: 20_000,
    interestCents: 30_000,
    escrowCents: 0,
    lateFeeCents: 0,
    unappliedCents: 0,
    scheduledPaymentAmountCents: 50_000,
    dueDateAtPayment: "2026-07-01",
    remainingBalanceCents: 1_980_000,
    unappliedBalanceCents: 0,
    noteStatus: "performing",
    ...over,
  };
}

function postedRentPayment(over: Partial<PostedRentPayment> = {}): PostedRentPayment {
  return {
    organizationId: 7,
    leaseId: "lease-uuid-1",
    paymentId: "rent-payment-uuid-1",
    rentChargeId: "charge-uuid-1",
    amountCents: 140_000,
    isPartial: false,
    payorType: "tenant",
    method: "ach",
    receivedAt: "2026-07-05",
    dueDate: "2026-07-01",
    chargeAmountCents: 140_000,
    chargeBalanceAfterCents: 0,
    legalPosture: "ok",
    ...over,
  };
}

function postedBorrowerPayment(over: Partial<PostedBorrowerPayment> = {}): PostedBorrowerPayment {
  return {
    organizationId: 7,
    noteId: 42,
    paymentId: 9001,
    amountCents: 50_000,
    principalCents: 20_000,
    interestCents: 30_000,
    lateFeeCents: 0,
    scheduledPaymentCents: 50_000,
    dueDate: new Date("2026-07-01T00:00:00.000Z"),
    paymentDate: new Date("2026-07-06T00:00:00.000Z"),
    remainingBalanceCents: 1_980_000,
    paymentMethod: "card",
    source: "borrower_portal",
    ...over,
  };
}

// ── Acquired-note ledger ─────────────────────────────────────────────────────

describe("acquired-note payments → payment.received", () => {
  it("emits exactly once, as payment.received, for a regular payment", () => {
    emitNotePaymentWorkflowEvent(postedNotePayment());

    expect(emitSpy).toHaveBeenCalledTimes(1);
    const [event, orgId, entityId, data] = emitSpy.mock.calls[0];
    expect(event).toBe("payment.received");
    expect(orgId).toBe(7);
    // note_payments is uuid-keyed; the real id rides in data.
    expect(entityId).toBe(0);
    expect(data.paymentId).toBe("payment-uuid-1");
    expect(data.noteId).toBe("note-uuid-1");
  });

  it("carries what workflow conditions need: amount, full/partial, note id, days late", () => {
    const data = buildNotePaymentEventData(postedNotePayment());
    expect(data.amountCents).toBe(50_000);
    expect(data.amount).toBe(500);
    expect(data.isFullPayment).toBe(true);
    expect(data.isPartial).toBe(false);
    expect(data.noteId).toBe("note-uuid-1");
    expect(data.borrowerName).toBe("Maria Delgado");
    // due day 1, paid the 5th
    expect(data.daysLate).toBe(4);
    expect(data.remainingBalanceCents).toBe(1_980_000);
  });

  it("a partial payment reports the unapplied cash as the amount and flags partial", () => {
    const data = buildNotePaymentEventData(
      postedNotePayment({
        paymentType: "partial",
        principalCents: 0,
        interestCents: 0,
        unappliedCents: 15_000,
        unappliedBalanceCents: 15_000,
      }),
    );
    expect(data.amountCents).toBe(15_000);
    expect(data.isPartial).toBe(true);
    expect(data.isFullPayment).toBe(false);
    expect(data.paymentType).toBe("partial");
  });

  it("an unapplied_apply nets to zero new cash (funds were already held)", () => {
    const data = buildNotePaymentEventData(
      postedNotePayment({
        paymentType: "unapplied_apply",
        principalCents: 20_000,
        interestCents: 30_000,
        unappliedCents: -50_000,
      }),
    );
    expect(data.amountCents).toBe(0);
  });

  it("a payoff flags isPayoff and reports the zeroed balance", () => {
    const data = buildNotePaymentEventData(
      postedNotePayment({
        paymentType: "payoff",
        principalCents: 1_980_000,
        remainingBalanceCents: 0,
        noteStatus: "paid_off",
      }),
    );
    expect(data.isPayoff).toBe(true);
    expect(data.remainingBalanceCents).toBe(0);
    expect(data.noteStatus).toBe("paid_off");
  });

  it("an NSF reversal is a MISSED payment, not a receipt", () => {
    emitNotePaymentWorkflowEvent(
      postedNotePayment({
        paymentType: "nsf_reversal",
        principalCents: -20_000,
        interestCents: -30_000,
      }),
    );
    expect(emitSpy).toHaveBeenCalledTimes(1);
    const [event, , , data] = emitSpy.mock.calls[0];
    expect(event).toBe("payment.missed");
    expect(data.amountCents).toBe(-50_000);
    expect(data.reason).toBe("nsf_reversal");
  });

  it("never invents lateness when the note has no schedule on file", () => {
    expect(daysLateForNotePayment("2026-07-05", null)).toBeNull();
    expect(
      buildNotePaymentEventData(postedNotePayment({ dueDateAtPayment: null })).daysLate,
    ).toBeNull();
  });

  it("measures the PERIOD the money was owed for, not the payment's own month", () => {
    // REWRITTEN 2026-07-30, inverted rather than deleted. This used to pass a
    // due DAY (1-31) and measure against that day in the payment's own month,
    // with a month-end clamp — so a borrower catching up on March's payment in
    // July was measured against JULY and read as on time, and the arrears they
    // actually cleared were invisible to every workflow condition matching on
    // `daysLate`. It also disagreed with the note row's own `days_delinquent`,
    // which measures from the period's real due date.
    //
    // The clamp it was testing did not disappear — it moved to the one place
    // that derives due dates (services/notes/acquiredNoteSchedule.ts), where
    // `next_payment_date` is computed with month-end clamping and stored. This
    // function now just subtracts two real dates.
    expect(daysLateForNotePayment("2026-07-20", "2026-03-15")).toBe(127);
    // On time or early is 0, never negative — 0 means "not late", and null is
    // the only thing that means "unknown".
    expect(daysLateForNotePayment("2026-02-28", "2026-02-28")).toBe(0);
    expect(daysLateForNotePayment("2026-02-01", "2026-02-28")).toBe(0);
    expect(daysLateForNotePayment("2026-07-01", "2026-07-01")).toBe(0);
  });

  it("an emit that throws does NOT fail the payment", () => {
    emitSpy.mockImplementation(() => {
      throw new Error("workflow engine exploded");
    });
    expect(() => emitNotePaymentWorkflowEvent(postedNotePayment())).not.toThrow();
  });
});

// ── Rent ledger ──────────────────────────────────────────────────────────────

describe("rent payments → payment.received", () => {
  it("emits exactly once with lease id, amount, partial flag and days late", () => {
    emitRentPaymentReceived(postedRentPayment({ receivedAt: "2026-07-09" }));

    expect(emitSpy).toHaveBeenCalledTimes(1);
    const [event, orgId, entityId, data] = emitSpy.mock.calls[0];
    expect(event).toBe("payment.received");
    expect(orgId).toBe(7);
    expect(entityId).toBe(0); // rent_payments is uuid-keyed
    expect(data.leaseId).toBe("lease-uuid-1");
    expect(data.paymentId).toBe("rent-payment-uuid-1");
    expect(data.amountCents).toBe(140_000);
    expect(data.isPartial).toBe(false);
    expect(data.isFullPayment).toBe(true);
    expect(data.daysLate).toBe(8);
  });

  it("a partial rent payment reports the remaining charge balance", () => {
    const data = buildRentPaymentEventData(
      postedRentPayment({ amountCents: 70_000, isPartial: true, chargeBalanceAfterCents: 70_000 }),
    );
    expect(data.isPartial).toBe(true);
    expect(data.isFullPayment).toBe(false);
    expect(data.chargeBalanceAfterCents).toBe(70_000);
  });

  it("never invents lateness for a payment that applied to no open charge", () => {
    expect(daysLateForRentPayment(null, "2026-07-05")).toBeNull();
    const data = buildRentPaymentEventData(
      postedRentPayment({ rentChargeId: null, dueDate: null, chargeBalanceAfterCents: null }),
    );
    expect(data.daysLate).toBeNull();
    expect(data.isFullPayment).toBeNull();
  });

  it("an emit that throws does NOT fail the payment", () => {
    emitSpy.mockImplementation(() => {
      throw new Error("workflow engine exploded");
    });
    expect(() => emitRentPaymentReceived(postedRentPayment())).not.toThrow();
  });
});

// ── Rent route: ordering + one-emit-per-payment through the real handler ─────

type Handler = (req: any, res: any) => Promise<unknown>;

/** Thenable query-chain stub: any builder method returns itself; awaiting resolves to `result`. */
function chain(result: unknown) {
  const link: any = {
    from: () => link,
    where: () => link,
    orderBy: () => link,
    limit: () => link,
    // `.for("update")` — the rent-payment charge read takes row locks now, so
    // the stub has to model the lock clause too.
    for: () => link,
    innerJoin: () => link,
    values: () => link,
    set: () => link,
    onConflictDoNothing: () => link,
    returning: () => Promise.resolve(result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return link;
}

function captureRentPaymentHandler(): Handler {
  const routes: Array<{ path: string; args: unknown[] }> = [];
  const app: any = {
    get: (path: string, ...args: unknown[]) => routes.push({ path, args }),
    post: (path: string, ...args: unknown[]) => routes.push({ path, args }),
    // Wave 4 (commercial → core) added the file's first patch/put/delete verbs
    // (commercial-term + reconciliation CRUD). This mock captures every verb the
    // route file registers so registration doesn't throw on an unknown method.
    patch: (path: string, ...args: unknown[]) => routes.push({ path, args }),
    put: (path: string, ...args: unknown[]) => routes.push({ path, args }),
    delete: (path: string, ...args: unknown[]) => routes.push({ path, args }),
  };
  registerRentLedgerRoutes(app);
  const route = routes.find((r) => r.path === "/api/leases/:id/payments");
  if (!route) throw new Error("rent payment route not registered");
  return route.args[route.args.length - 1] as Handler;
}

function fakeRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

describe("POST /api/leases/:id/payments — emit happens after the transaction commits", () => {
  const lease = { id: "lease-uuid-1", organizationId: 7 };
  const openCharge = {
    id: "charge-uuid-1",
    chargedForMonth: "2026-07-01",
    amountCents: 140_000,
    paidCents: 0,
    balanceCents: 140_000,
    lateFeeCents: 0,
    legalPosture: "ok",
    legalPostureAt: null,
    dueDate: "2026-07-01",
  };

  /**
   * Wave D made the single-charge writer real: the open-charge read moved
   * INSIDE the transaction (with `FOR UPDATE` row locks) and one
   * rent_payment_allocations row per line is persisted alongside the payment.
   * The stub is rewritten to the new truth rather than deleted, so the original
   * invariant this suite pins — commit BEFORE emit, exactly one emit — still
   * has teeth.
   */
  const txWrites: Array<{ op: "insert" | "update" }> = [];

  function primeDb() {
    txWrites.length = 0;
    dbMock.select.mockReturnValueOnce(chain([lease]));
    dbMock.transaction.mockImplementation(async (cb: any) => {
      callOrder.push("tx:begin");
      const tx = {
        select: () => chain([openCharge]),
        insert: () => {
          txWrites.push({ op: "insert" });
          return chain([{ id: "rent-payment-uuid-1" }]);
        },
        update: () => {
          txWrites.push({ op: "update" });
          return chain(undefined);
        },
      };
      const out = await cb(tx);
      callOrder.push("tx:commit");
      return out;
    });
  }

  const req = () => ({
    params: { id: "lease-uuid-1" },
    body: { amountCents: 140_000, receivedAt: "2026-07-05", method: "ach" },
    organization: { id: 7 },
    user: { id: "user-1" },
  });

  it("posts the payment, then emits exactly one payment.received", async () => {
    primeDb();
    const handler = captureRentPaymentHandler();
    const res = fakeRes();

    await handler(req(), res);

    expect(res.statusCode).toBe(201);
    expect(res.body.payment.id).toBe("rent-payment-uuid-1");
    expect(emitSpy).toHaveBeenCalledTimes(1);
    // The ordering that matters on a money path: commit BEFORE emit.
    expect(callOrder).toEqual(["tx:begin", "tx:commit", "emit"]);
    // …and the allocation is PERSISTED, not just computed: the payment row and
    // the allocation rows are two inserts inside the one transaction, followed
    // by the charge update.
    expect(txWrites).toEqual([{ op: "insert" }, { op: "insert" }, { op: "update" }]);
    expect(res.body.allocation.appliedCents).toBe(140_000);
    expect(res.body.allocation.unappliedCents).toBe(0);
  });

  it("still returns 201 with the payment when the emit throws", async () => {
    primeDb();
    emitSpy.mockImplementation(() => {
      throw new Error("workflow engine exploded");
    });
    const handler = captureRentPaymentHandler();
    const res = fakeRes();

    await handler(req(), res);

    expect(res.statusCode).toBe(201);
    expect(res.body.payment.id).toBe("rent-payment-uuid-1");
    // No 500 body, no error envelope.
    expect(res.body.error).toBeUndefined();
  });

  it("a retry with the same Idempotency-Key finds the recorded payment — no second posting", async () => {
    dbMock.select.mockReturnValueOnce(chain([lease]));
    dbMock.select.mockReturnValueOnce(
      chain([{ id: "rent-payment-uuid-1", leaseId: "lease-uuid-1", operationKey: "op-1", amountCents: 140_000, receivedAt: "2026-07-05" }]),
    );
    dbMock.transaction.mockImplementation(async () => {
      throw new Error("must not post again");
    });
    const handler = captureRentPaymentHandler();
    const res = fakeRes();
    await handler({ ...req(), headers: { "idempotency-key": "op-1" } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ replayed: true, payment: { id: "rent-payment-uuid-1" } });
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("a concurrent retry that loses the unique-key race answers with the winner's payment", async () => {
    dbMock.select.mockReturnValueOnce(chain([lease]));
    dbMock.select.mockReturnValueOnce(chain([])); // not yet recorded
    dbMock.transaction.mockImplementation(async () => {
      // drizzle wraps the driver error: the SQLSTATE is on `cause`, not the error.
      throw Object.assign(new Error("Failed query"), { cause: { code: "23505" } });
    });
    dbMock.select.mockReturnValueOnce(
      chain([{ id: "rent-payment-uuid-9", leaseId: "lease-uuid-1", operationKey: "op-2", amountCents: 140_000, receivedAt: "2026-07-05" }]),
    );
    const handler = captureRentPaymentHandler();
    const res = fakeRes();
    await handler({ ...req(), headers: { "idempotency-key": "op-2" } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ replayed: true, payment: { id: "rent-payment-uuid-9" } });
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("the same key with a DIFFERENT amount is refused (409), not answered 'already recorded'", async () => {
    dbMock.select.mockReturnValueOnce(chain([lease]));
    dbMock.select.mockReturnValueOnce(
      chain([{ id: "rent-payment-uuid-1", leaseId: "lease-uuid-1", operationKey: "op-3", amountCents: 100_000, receivedAt: "2026-07-05" }]),
    );
    dbMock.transaction.mockImplementation(async () => {
      throw new Error("must not post");
    });
    const handler = captureRentPaymentHandler();
    const res = fakeRes();
    await handler({ ...req(), headers: { "idempotency-key": "op-3" } }, res);
    expect(res.statusCode).toBe(409);
    expect(emitSpy).not.toHaveBeenCalled();
  });

  it("a failed transaction posts nothing and emits nothing", async () => {
    dbMock.select.mockReturnValueOnce(chain([lease]));
    dbMock.transaction.mockImplementation(async () => {
      throw new Error("deadlock detected");
    });
    const handler = captureRentPaymentHandler();
    const res = fakeRes();

    await handler(req(), res);

    expect(emitSpy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
  });
});

// ── Borrower portal ──────────────────────────────────────────────────────────

describe("borrower portal payments → payment.received", () => {
  it("emits exactly once with the real (numeric) payment id as entityId", () => {
    emitBorrowerPaymentReceived(postedBorrowerPayment());

    expect(emitSpy).toHaveBeenCalledTimes(1);
    const [event, orgId, entityId, data] = emitSpy.mock.calls[0];
    expect(event).toBe("payment.received");
    expect(orgId).toBe(7);
    expect(entityId).toBe(9001); // payments.id is serial
    expect(data.noteId).toBe(42);
    expect(data.amount).toBe(500);
    expect(data.isFullPayment).toBe(true);
    expect(data.daysLate).toBe(5);
    expect(data.source).toBe("borrower_portal");
  });

  it("flags a short payment as partial and a zero balance as paid off", () => {
    const partial = buildBorrowerPaymentEventData(postedBorrowerPayment({ amountCents: 10_000 }));
    expect(partial.isPartial).toBe(true);
    expect(partial.isFullPayment).toBe(false);

    const payoff = buildBorrowerPaymentEventData(postedBorrowerPayment({ remainingBalanceCents: 0 }));
    expect(payoff.isPaidOff).toBe(true);
  });

  it("never invents lateness or a full/partial verdict without stored terms", () => {
    expect(daysLateForBorrowerPayment(null, new Date())).toBeNull();
    const data = buildBorrowerPaymentEventData(
      postedBorrowerPayment({ dueDate: null, scheduledPaymentCents: null }),
    );
    expect(data.daysLate).toBeNull();
    expect(data.dueDate).toBeNull();
    expect(data.isFullPayment).toBeNull();
    expect(data.isPartial).toBeNull();
  });

  it("an emit that throws does NOT fail the payment", () => {
    emitSpy.mockImplementation(() => {
      throw new Error("workflow engine exploded");
    });
    expect(() => emitBorrowerPaymentReceived(postedBorrowerPayment())).not.toThrow();
  });
});

// ── Delinquency detection ────────────────────────────────────────────────────

describe("note payment due detector → payment.missed", () => {
  const now = new Date("2026-07-29T00:00:00.000Z");

  function overdueFinding() {
    const [finding] = classifyPaymentsDue(
      [{ id: 42, organizationId: 7, nextPaymentDate: new Date("2026-07-01T00:00:00.000Z") }],
      now,
    );
    return finding;
  }

  // DEFECT-0102 — calendar days, and the note's grace period.
  it("a payment due TODAY is not overdue at the 11:00 UTC scan", () => {
    const [f] = classifyPaymentsDue(
      [{ id: 1, organizationId: 7, nextPaymentDate: new Date("2026-09-01T00:00:00.000Z"), gracePeriodDays: 0 }],
      new Date("2026-09-01T11:00:00.000Z"),
    );
    expect(f.classification).toBe("due_soon");
    expect(f.daysUntilDue).toBe(0);
  });

  it("past due but INSIDE the note's grace period → no finding (nothing is missed yet)", () => {
    const out = classifyPaymentsDue(
      [{ id: 1, organizationId: 7, nextPaymentDate: new Date("2026-09-01T00:00:00.000Z"), gracePeriodDays: 10 }],
      new Date("2026-09-11T11:00:00.000Z"), // 10 days past, grace 10
    );
    expect(out).toEqual([]);
  });

  it("one day past grace → overdue, lateness counted from the due day", () => {
    const [f] = classifyPaymentsDue(
      [{ id: 1, organizationId: 7, nextPaymentDate: new Date("2026-09-01T00:00:00.000Z"), gracePeriodDays: 10 }],
      new Date("2026-09-12T11:00:00.000Z"),
    );
    expect(f.classification).toBe("overdue");
    expect(f.daysUntilDue).toBe(-11);
  });

  it("no stated grace is measured as zero grace — overdue the day after", () => {
    const [f] = classifyPaymentsDue(
      [{ id: 1, organizationId: 7, nextPaymentDate: new Date("2026-09-01T00:00:00.000Z"), gracePeriodDays: null }],
      new Date("2026-09-02T11:00:00.000Z"),
    );
    expect(f.classification).toBe("overdue");
  });

  it("classifies a past-due note as overdue and stages it once, durably", async () => {
    const finding = overdueFinding();
    expect(finding.classification).toBe("overdue");

    await emitPaymentMissedForFinding(finding);

    // DEFECT-0114: the in-memory emit is gone from this path.
    expect(emitSpy).not.toHaveBeenCalled();
    expect(durableSpy).toHaveBeenCalledTimes(1);
    const [event, orgId, entityId, data, opts] = durableSpy.mock.calls[0];
    expect(opts).toEqual({ dedupeKey: "note-payment:42:2026-07-01:overdue" });
    expect(event).toBe("payment.missed");
    expect(orgId).toBe(7);
    expect(entityId).toBe(42); // no payment row exists — the note IS the entity
    expect(data.noteId).toBe(42);
    expect(data.dueDate).toBe("2026-07-01");
    expect(data.daysLate).toBe(28);
    expect(data.dedupeKey).toBe("note-payment:42:2026-07-01:overdue");
  });

  it("a staging failure PROPAGATES, so the scan skips the publish and retries both (DEFECT-0114)", async () => {
    // It used to be swallowed after the publish, which lost the workflow under
    // a dedupe key that never re-emitted. Now the failure reaches the scan's
    // per-finding catch before the ledger entry is written.
    durableSpy.mockRejectedValue(new Error("outbox write failed"));
    await expect(emitPaymentMissedForFinding(overdueFinding())).rejects.toThrow("outbox write failed");
  });

  it("the scan stages only NEW overdue findings, BEFORE the ledger publish", () => {
    const src = require("fs").readFileSync(
      require("path").join(process.cwd(), "server/services/notePaymentDueDetector.ts"),
      "utf-8",
    );
    // Skip already-published findings, then stage the durable hand-off, then
    // publish the mesh event that makes the finding old news. Staging after
    // the publish is the order that lost triggers (DEFECT-0114).
    const skipIdx = src.indexOf("if (alreadyPublished.has(f.dedupeKey)) continue;");
    const emitIdx = src.indexOf("await emitPaymentMissedForFinding(f);");
    const publishIdx = src.indexOf("await eventMeshPublisher.publish(");
    expect(skipIdx).toBeGreaterThan(-1);
    expect(emitIdx).toBeGreaterThan(skipIdx);
    expect(publishIdx).toBeGreaterThan(emitIdx);
    expect(src).toContain('if (f.classification === "overdue") {');
  });
});
