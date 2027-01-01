/**
 * achAutopayMoneyPath.test.ts — the invariants that keep borrower ACH autopay
 * from becoming either a lie or a double charge.
 *
 * Wave C ("Money moves", 2026-07-29). The borrower portal shipped an autopay
 * Switch that wrote one boolean and debited nothing, while telling the borrower
 * "Autopay is on — we'll collect this payment automatically". Making it real
 * means a debit path exists, so these tests pin the four properties that must
 * hold for a real debit path:
 *
 *   1. ONE debit per (note, period) — a double-click, a job re-run, a retry and
 *      a crash-and-retry all collapse before the processor is contacted.
 *   2. NO MANDATE ⇒ NO DEBIT. Refusal, never a debit "we'll paper over later".
 *   3. Autopay off ⇒ no debit, and an amount above the authorized ceiling ⇒ no
 *      debit (an over-authorization is the classic unauthorized-debit claim).
 *   4. `payment.received` is emitted AFTER the posting transaction commits and
 *      ONLY on the branch that actually created the ledger row.
 *
 * Everything is driven through the injected `AchAutopayStore` / `AchProcessor`
 * ports, so the suite needs no DATABASE_URL beyond the dummy in tests/setup.ts
 * and never reaches Stripe or any ACH rail.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  submitDebitForNote,
  submitDueDebits,
  applyProcessorState,
  applyReturn,
  evaluateDebitEligibility,
  planReturnDisposition,
  idempotencyKeyFor,
  periodKeyForDueDate,
  scheduledDebitAmountCents,
  buildAchPaymentReceivedEventData,
  buildAuthorizationText,
  MAX_ATTEMPTS_PER_PERIOD,
  type AchAutopayDeps,
  type AchAutopayStore,
  type AchProcessor,
  type AutopayNote,
  type ClaimAttemptInput,
  type FindDebitInput,
  type PostSettlementInput,
  type PostSettlementResult,
  type PostReversalInput,
  type PostReversalResult,
  type ProcessorDebitState,
  type SubmitDebitInput,
  type SubmitDebitResult,
} from "../../server/services/achAutopay";
import { classifyAchReturn } from "../../server/services/actumProcessing";
import type { AchDebitAttempt, AchMandate } from "../../shared/schema/ach-autopay";
import type { ServicingPhase } from "../../server/services/borrower/servicingPhase";
import type { CardCheckoutState } from "../../server/services/borrower/cardCheckoutGuard";
import type { LedgerRow } from "../../server/services/notes/servicedPaymentAllocation";

// ───────────────────────────────────────────────────────────────────────────
// Fixtures
// ───────────────────────────────────────────────────────────────────────────

const NOW = new Date("2026-08-01T12:00:00.000Z");
const DUE = new Date("2026-08-01T00:00:00.000Z");
/** An hour on: any request made at NOW has long been answered or lost. */
const LATER = new Date("2026-08-01T13:00:00.000Z");

function makeNote(overrides: Partial<AutopayNote> = {}): AutopayNote {
  return {
    id: 42,
    organizationId: 7,
    borrowerId: 99,
    status: "active",
    autoPayEnabled: true,
    monthlyPayment: "1000.00",
    serviceFee: "25.00",
    taxEscrowEnabled: false,
    monthlyTaxEscrow: "0",
    currentBalance: "100000.00",
    interestRate: "8.5",
    lateFee: "50.00",
    gracePeriodDays: 10,
    nextPaymentDate: DUE,
    pendingCheckoutSessionId: null,
    ...overrides,
  };
}

function makeMandate(overrides: Partial<AchMandate> = {}): AchMandate {
  return {
    id: 5,
    organizationId: 7,
    noteId: 42,
    borrowerLeadId: 99,
    rail: "stripe_us_bank_account",
    processorAccountId: "acct_test",
    processorCustomerId: "cus_test",
    processorPaymentMethodId: "pm_test",
    processorMandateId: "mandate_test",
    processorSetupIntentId: "seti_test",
    setupReference: "cs_test",
    bankName: "Test Bank",
    accountLast4: "6789",
    accountType: "checking",
    authorizationText: "I authorize…",
    authorizationTextVersion: "2026-07-29.v1",
    authorizationChallengeId: null,
    authorizationMethod: "web",
    agreedAt: new Date("2026-07-20T00:00:00.000Z"),
    agreedIpAddress: "203.0.113.9",
    agreedUserAgent: "vitest",
    agreedByEmail: "borrower@example.com",
    debitType: "recurring",
    maxAmountCents: 200_000,
    frequency: "monthly",
    scheduleDescription: "monthly, on the 1st of each month",
    status: "active",
    confirmedAt: new Date("2026-07-20T00:05:00.000Z"),
    revokedAt: null,
    revokedReason: null,
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    updatedAt: new Date("2026-07-20T00:05:00.000Z"),
    ...overrides,
  };
}

function makeAttemptRow(input: ClaimAttemptInput, id: number): AchDebitAttempt {
  return {
    id,
    organizationId: input.organizationId,
    noteId: input.noteId,
    mandateId: input.mandateId,
    periodKey: input.periodKey,
    attemptNumber: input.attemptNumber,
    idempotencyKey: input.idempotencyKey,
    amountCents: input.amountCents,
    dueDate: input.dueDate,
    status: "created",
    processorPaymentIntentId: null,
    processorChargeId: null,
    returnCode: null,
    returnCategory: null,
    returnedAt: null,
    failureReason: null,
    nextRetryAt: null,
    retryOfAttemptId: input.retryOfAttemptId,
    paymentId: null,
    reversalPaymentId: null,
    submittedAt: null,
    settledAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/**
 * An in-memory store that enforces the SAME uniqueness the DB does:
 * `claimAttempt` is INSERT … ON CONFLICT (note_id, period_key, attempt_number)
 * DO NOTHING, and `postSettlement` is idempotent on the PaymentIntent id (the
 * stand-in for the unique `payments.transaction_id`). If those two guarantees
 * hold, the whole engine is at-most-once.
 */
class FakeStore implements AchAutopayStore {
  attempts: AchDebitAttempt[] = [];
  notes: AutopayNote[] = [];
  mandates: AchMandate[] = [];
  /** Ordered log of side effects, so commit-then-emit ordering is provable. */
  events: string[] = [];
  postedTransactionIds = new Set<string>();
  autopayFlagWrites: Array<{ noteId: number; enabled: boolean }> = [];
  mandateStatusWrites: Array<{ mandateId: number; status: string }> = [];
  reversalsPosted = 0;
  private nextAttemptId = 1;
  private nextPaymentId = 500;

  /** The lender's servicing phase per org; absent = full servicing. */
  phases = new Map<number, ServicingPhase>();
  async lenderServicingPhase(organizationId: number): Promise<ServicingPhase> {
    return this.phases.get(organizationId) ?? { phase: "full" };
  }

  async listAutopayDueNotes(through: Date): Promise<AutopayNote[]> {
    return this.notes.filter(
      (n) =>
        n.status === "active" &&
        n.autoPayEnabled === true &&
        n.nextPaymentDate != null &&
        n.nextPaymentDate.getTime() <= through.getTime(),
    );
  }

  async getNote(noteId: number): Promise<AutopayNote | null> {
    return this.notes.find((n) => n.id === noteId) ?? null;
  }

  async getActiveMandateForNote(noteId: number): Promise<AchMandate | null> {
    return this.mandates.find((m) => m.noteId === noteId && m.status === "active") ?? null;
  }

  /** The lender's connected Stripe account now; null after a disconnect. */
  connectedAccountId: string | null = "acct_test";
  async getConnectedAccountId(): Promise<string | null> {
    return this.connectedAccountId;
  }

  async getMandateById(mandateId: number): Promise<AchMandate | null> {
    return this.mandates.find((m) => m.id === mandateId) ?? null;
  }

  async listAttemptsForPeriod(noteId: number, periodKey: string): Promise<AchDebitAttempt[]> {
    return this.attempts
      .filter((a) => a.noteId === noteId && a.periodKey === periodKey)
      .sort((a, b) => a.attemptNumber - b.attemptNumber);
  }

  async claimAttempt(input: ClaimAttemptInput): Promise<AchDebitAttempt | null> {
    const clash = this.attempts.some(
      (a) =>
        a.noteId === input.noteId &&
        a.periodKey === input.periodKey &&
        a.attemptNumber === input.attemptNumber,
    );
    if (clash) {
      this.events.push("claimLost");
      return null;
    }
    const row = makeAttemptRow(input, this.nextAttemptId++);
    this.attempts.push(row);
    this.events.push("claimWon");
    this.afterClaim?.();
    return row;
  }

  /** Runs right after a claim is won — lets a test open a card checkout in that gap. */
  afterClaim: (() => void) | null = null;
  slotClears: Array<{ noteId: number; sessionId: string; cleared: boolean }> = [];

  async readNoteAfterClaim(noteId: number, organizationId: number) {
    return this.notes.find((x) => x.id === noteId && x.organizationId === organizationId) ?? null;
  }

  /** The note's payments, newest first as the real read returns them. */
  ledger: LedgerRow[] = [];
  async readNoteLedger(): Promise<LedgerRow[]> {
    return [...this.ledger];
  }

  async clearPendingCheckout(noteId: number, organizationId: number, sessionId: string): Promise<boolean> {
    const n = this.notes.find((x) => x.id === noteId && x.organizationId === organizationId);
    const cleared = n != null && n.pendingCheckoutSessionId === sessionId;
    if (cleared) n.pendingCheckoutSessionId = null;
    this.slotClears.push({ noteId, sessionId, cleared });
    return cleared;
  }

  async releaseUnsubmittedClaim(attemptId: number, organizationId: number): Promise<void> {
    const idx = this.attempts.findIndex(
      (a) =>
        a.id === attemptId &&
        a.organizationId === organizationId &&
        a.status === "created" &&
        a.processorPaymentIntentId == null,
    );
    if (idx >= 0) {
      this.attempts.splice(idx, 1);
      this.events.push("claimReleased");
    }
  }

  async markAttemptSubmitted(attemptId: number, paymentIntentId: string, submittedAt: Date) {
    this.patch(attemptId, { status: "submitted", processorPaymentIntentId: paymentIntentId, submittedAt });
  }

  async markAttemptFailed(attemptId: number, failureReason: string) {
    this.patch(attemptId, { status: "failed", failureReason });
  }

  async listInFlightAttempts(limit: number): Promise<AchDebitAttempt[]> {
    return this.attempts
      .filter((a) => ["created", "submitted", "processing"].includes(a.status))
      .slice(0, limit);
  }

  async findAttemptByPaymentIntent(paymentIntentId: string): Promise<AchDebitAttempt | null> {
    return this.attempts.find((a) => a.processorPaymentIntentId === paymentIntentId) ?? null;
  }

  async recordReturn(input: {
    attemptId: number;
    returnCode: { code: string; category: string; description: string };
    returnedAt: Date;
    disposition: { nextRetryAt: Date | null };
    reversalPaymentId: number | null;
  }) {
    this.events.push("recordReturn");
    this.patch(input.attemptId, {
      status: "returned",
      returnCode: input.returnCode.code,
      returnCategory: input.returnCode.category,
      returnedAt: input.returnedAt,
      nextRetryAt: input.disposition.nextRetryAt,
      reversalPaymentId: input.reversalPaymentId,
    });
  }

  async postSettlement(input: PostSettlementInput): Promise<PostSettlementResult> {
    // The whole point: this resolves only once the "transaction" has committed.
    const created = !this.postedTransactionIds.has(input.paymentIntentId);
    if (created) this.postedTransactionIds.add(input.paymentIntentId);
    this.events.push(created ? "postSettlement:created" : "postSettlement:duplicate");
    return {
      paymentId: this.nextPaymentId,
      created,
      amountCents: input.attempt.amountCents,
      principalCents: input.attempt.amountCents - 700,
      interestCents: 700,
      lateFeeCents: 0,
      remainingBalanceCents: 9_900_000,
      dueDate: input.attempt.dueDate,
      paymentDate: input.settledAt,
    };
  }

  async postReversal(input: PostReversalInput): Promise<PostReversalResult> {
    this.reversalsPosted += 1;
    this.events.push("postReversal");
    return { reversalPaymentId: 900, created: true, dueAgainOn: null };
  }

  async setMandateStatus(mandateId: number, status: "revoked" | "invalid") {
    this.mandateStatusWrites.push({ mandateId, status });
    const m = this.mandates.find((x) => x.id === mandateId);
    if (m) m.status = status;
  }

  async setAutopayEnabled(noteId: number, _organizationId: number, enabled: boolean) {
    this.autopayFlagWrites.push({ noteId, enabled });
    const n = this.notes.find((x) => x.id === noteId);
    if (n) n.autoPayEnabled = enabled;
  }

  async markAttemptSettled(attemptId: number, paymentId: number | null, settledAt: Date) {
    this.events.push("markAttemptSettled");
    this.patch(attemptId, { status: "succeeded", paymentId, settledAt });
  }

  private patch(attemptId: number, patch: Partial<AchDebitAttempt>) {
    const idx = this.attempts.findIndex((a) => a.id === attemptId);
    if (idx >= 0) this.attempts[idx] = { ...this.attempts[idx], ...patch };
  }
}

class FakeProcessor implements AchProcessor {
  submissions: SubmitDebitInput[] = [];
  nextState: ProcessorDebitState = { state: "pending" };
  states: ProcessorDebitState[] = [];
  /** The debits that exist at the processor, whether or not we heard back. */
  debits = new Map<string, ProcessorDebitState>();
  /** "lost": the debit is made and the answer never arrives. "unsent": nothing is made. */
  line: "up" | "lost" | "unsent" | "down" = "up";
  finds: FindDebitInput[] = [];

  async findDebit(input: FindDebitInput) {
    this.finds.push(input);
    if (this.line === "down") throw new Error("connection refused");
    const key = `${input.noteId}|${input.periodKey}|${input.attemptNumber}`;
    const state = this.debits.get(key);
    return state ? { paymentIntentId: `pi_found_${key}`, state } : null;
  }

  async submitDebit(input: SubmitDebitInput): Promise<SubmitDebitResult> {
    this.submissions.push(input);
    if (this.line !== "unsent") this.debits.set(`${input.metadata.noteId}|${input.metadata.periodKey}|${input.metadata.attemptNumber}`, this.nextState);
    if (this.line !== "up") return { ok: false, error: "socket hang up", failureCode: null, answer: "none" };
    // Stripe returns the SAME PaymentIntent for a replayed idempotency key.
    return {
      ok: true as const,
      paymentIntentId: `pi_${input.idempotencyKey}`,
      state: this.nextState,
    };
  }

  async getDebitState(): Promise<ProcessorDebitState> {
    return this.states.shift() ?? { state: "pending" };
  }

  /** The answer per Checkout session id; an Error is thrown (processor unreachable). */
  checkoutStates = new Map<string, CardCheckoutState | Error>();
  checkoutQueries: Array<{ organizationId: number; mandateAccountId: string; sessionId: string }> = [];

  async getCardCheckoutState(input: { organizationId: number; mandateAccountId: string; sessionId: string }): Promise<CardCheckoutState> {
    this.checkoutQueries.push(input);
    const answer = this.checkoutStates.get(input.sessionId);
    if (answer instanceof Error) throw answer;
    return answer ?? "absent";
  }

  // The link itself is exercised in notePaymentLink.realdb.test.ts.
  async closePaymentLink(): Promise<"off"> {
    return "off";
  }
}

function makeDeps(store: FakeStore, processor: FakeProcessor, simulated = false): AchAutopayDeps & {
  emitted: Array<{ paymentId: number }>;
} {
  const emitted: Array<{ paymentId: number }> = [];
  // Mirrors the real hand-off: an outbox row keyed by payment id, so a second
  // stage of the same payment is a no-op ("emit:dup") (DEFECT-0114).
  const staged = new Set<number>();
  return {
    store,
    processor,
    emitPaymentReceived: (event) => {
      if (staged.has(event.paymentId)) {
        store.events.push("emit:dup");
        return;
      }
      staged.add(event.paymentId);
      store.events.push("emit");
      emitted.push({ paymentId: event.paymentId });
    },
    tellLender: async () => undefined,
    tellLenderNotRecorded: async () => undefined,
    tellLenderAutopayStopped: async () => undefined,
    isSimulated: () => simulated,
    now: () => NOW,
    emitted,
  };
}

// ───────────────────────────────────────────────────────────────────────────

describe("ACH autopay — pure helpers", () => {
  it("derives the period key from the due date's UTC day", () => {
    expect(periodKeyForDueDate(DUE)).toBe("2026-08-01");
  });

  // (2026-12-28) The amount is part of the key: a debit prepared again after a
  // part payment asks for less, and the processor refuses a key replayed with
  // a different amount.
  it("builds a deterministic idempotency key per (note, period, attempt, amount)", () => {
    expect(idempotencyKeyFor(42, "2026-08-01", 1, 102_500)).toBe("ach:note:42:2026-08-01:a1:102500");
    expect(idempotencyKeyFor(42, "2026-08-01", 1, 62_500)).toBe("ach:note:42:2026-08-01:a1:62500");
    // The attempt number is part of the key — a permitted re-presentment is a
    // DIFFERENT debit, not a retry of the same one.
    expect(idempotencyKeyFor(42, "2026-08-01", 2, 102_500)).toBe("ach:note:42:2026-08-01:a2:102500");
  });

  it("sums payment + service fee + escrow with independent cent rounding", () => {
    expect(scheduledDebitAmountCents(makeNote())).toBe(102_500);
    expect(
      scheduledDebitAmountCents(makeNote({ taxEscrowEnabled: true, monthlyTaxEscrow: "83.34" })),
    ).toBe(110_834);
  });

  it("states who debits, how much, how often, and how to cancel", () => {
    const text = buildAuthorizationText({
      lenderName: "Acme Land Co",
      amountCents: 117_875,
      scheduleDescription: "monthly, on the 1st of each month",
      noteReference: "Note #42",
    });
    expect(text).toContain("Acme Land Co");
    expect(text).toContain("$1,178.75");
    expect(text).toContain("monthly, on the 1st of each month");
    expect(text.toLowerCase()).toContain("cancel");
  });
});

describe("ACH autopay — a debit requires a stored authorization", () => {
  let store: FakeStore;
  let processor: FakeProcessor;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
  });

  it("REFUSES and never contacts the processor when no mandate exists", async () => {
    const note = makeNote();
    store.notes.push(note);
    // Deliberately no mandate row.
    const deps = makeDeps(store, processor);

    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("no_mandate");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("REFUSES when the stored mandate is only pending (bank not confirmed)", async () => {
    const note = makeNote();
    store.notes.push(note);
    store.mandates.push(makeMandate({ status: "pending", confirmedAt: null }));
    const deps = makeDeps(store, processor);

    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.reason).toBe("no_mandate"); // no ACTIVE mandate is visible at all
    expect(processor.submissions).toHaveLength(0);
  });

  it("REFUSES when the amount exceeds the authorized ceiling", async () => {
    const note = makeNote({ monthlyPayment: "5000.00" });
    store.notes.push(note);
    store.mandates.push(makeMandate({ maxAmountCents: 110_000 }));
    const deps = makeDeps(store, processor);

    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("amount_exceeds_mandate");
    expect(processor.submissions).toHaveLength(0);
  });

  it("REFUSES when a revoked mandate is the only record", () => {
    const result = evaluateDebitEligibility({
      note: makeNote(),
      mandate: makeMandate({ status: "revoked" }),
      connectedAccountId: "acct_test",
      amountCents: 102_500,
      now: NOW,
      priorAttempts: 0,
    });
    expect(result).toMatchObject({ eligible: false, reason: "mandate_not_active" });
  });

  it("REFUSES a mandate belonging to a different note", () => {
    const result = evaluateDebitEligibility({
      note: makeNote({ id: 42 }),
      mandate: makeMandate({ noteId: 43 }),
      connectedAccountId: "acct_test",
      amountCents: 102_500,
      now: NOW,
      priorAttempts: 0,
    });
    expect(result).toMatchObject({ eligible: false, reason: "mandate_wrong_note" });
  });
});

describe("ACH autopay — autopay off means no debit", () => {
  it("REFUSES a note whose autopay flag is off, even with an active mandate", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    const note = makeNote({ autoPayEnabled: false });
    store.notes.push(note);
    store.mandates.push(makeMandate());
    const deps = makeDeps(store, processor);

    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("autopay_disabled");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("never even scans a note with autopay off in the full cycle", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote({ id: 1, autoPayEnabled: false }));
    store.notes.push(makeNote({ id: 2, autoPayEnabled: null }));
    store.mandates.push(makeMandate({ id: 11, noteId: 1 }));
    store.mandates.push(makeMandate({ id: 12, noteId: 2 }));

    const result = await submitDueDebits(makeDeps(store, processor));

    expect(result.scanned).toBe(0);
    expect(result.submitted).toBe(0);
    expect(processor.submissions).toHaveLength(0);
  });

  it("creates NOTHING under simulation mode", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());

    const result = await submitDueDebits(makeDeps(store, processor, /* simulated */ true));

    expect(result.submitted).toBe(0);
    expect(result.scanned).toBe(0);
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("REFUSES a note that is not yet due", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    const note = makeNote({ nextPaymentDate: new Date("2026-09-01T00:00:00.000Z") });
    store.notes.push(note);
    store.mandates.push(makeMandate());

    const outcome = await submitDebitForNote(makeDeps(store, processor), note, NOW);

    expect(outcome.reason).toBe("not_yet_due");
    expect(processor.submissions).toHaveLength(0);
  });
});

describe("ACH autopay — the 90-day wind-down after a lender's subscription ends (ruling #3, DEFECT-0106)", () => {
  const endedAt = new Date("2026-04-01T00:00:00.000Z");
  const windDownEndsAt = new Date("2026-06-30T00:00:00.000Z");

  function setup(phase: ServicingPhase | null) {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    const note = makeNote();
    store.notes.push(note);
    store.mandates.push(makeMandate());
    if (phase) store.phases.set(note.organizationId, phase);
    return { store, processor, note, deps: makeDeps(store, processor) };
  }

  it("after the wind-down, NO new debit starts — refused with a reason, processor never contacted, nothing claimed", async () => {
    const { store, processor, deps } = setup({ phase: "ended", endedAt, windDownEndsAt });
    const cycle = await submitDueDebits(deps);
    expect(cycle.scanned).toBe(1);
    expect(cycle.submitted).toBe(0);
    expect(cycle.outcomes[0]).toMatchObject({ status: "refused", reason: "lender_servicing_ended" });
    expect(cycle.outcomes[0].message).toMatch(/2026-04-01.*2026-06-30/);
    expect(processor.submissions).toEqual([]);
    expect(store.attempts).toEqual([]);
  });

  it("DURING the wind-down the borrower's autopay continues", async () => {
    const { processor, deps } = setup({ phase: "wind_down", endedAt, windDownEndsAt });
    const cycle = await submitDueDebits(deps);
    expect(cycle.submitted).toBe(1);
    expect(processor.submissions).toHaveLength(1);
  });

  it("the phase is read for the NOTE's own lender", async () => {
    const { store, deps, note } = setup(null);
    store.phases.set(note.organizationId + 1, { phase: "ended", endedAt, windDownEndsAt });
    expect((await submitDebitForNote(deps, note, NOW)).status).toBe("submitted");
  });
});

describe("ACH autopay — IDEMPOTENCY: exactly one debit per (note, period)", () => {
  let store: FakeStore;
  let processor: FakeProcessor;
  let deps: AchAutopayDeps;
  let note: AutopayNote;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
    note = makeNote();
    store.notes.push(note);
    store.mandates.push(makeMandate());
    deps = makeDeps(store, processor);
  });

  it("a DOUBLE SUBMIT produces ONE debit (second call is refused as already-attempted)", async () => {
    const first = await submitDebitForNote(deps, note, NOW);
    const second = await submitDebitForNote(deps, note, NOW);

    expect(first.status).toBe("submitted");
    expect(second.status).toBe("refused");
    expect(second.reason).toBe("already_attempted");
    expect(processor.submissions).toHaveLength(1);
    expect(store.attempts).toHaveLength(1);
  });

  it("CONCURRENT submits produce ONE debit — the claim loser never reaches the processor", async () => {
    const [a, b] = await Promise.all([
      submitDebitForNote(deps, note, NOW),
      submitDebitForNote(deps, note, NOW),
    ]);

    const submitted = [a, b].filter((o) => o.status === "submitted");
    const refused = [a, b].filter((o) => o.status === "refused");
    expect(submitted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBe("already_attempted");
    expect(processor.submissions).toHaveLength(1);
    expect(store.attempts).toHaveLength(1);
    expect(store.events.filter((e) => e === "claimLost")).toHaveLength(1);
  });

  it("a JOB RE-RUN over the same due note produces ONE debit", async () => {
    const first = await submitDueDebits(deps);
    const second = await submitDueDebits(deps);

    expect(first.submitted).toBe(1);
    expect(second.submitted).toBe(0);
    expect(second.refused).toBe(1);
    expect(processor.submissions).toHaveLength(1);
  });

  it("replays the SAME idempotency key to the processor as the claimed row carries", async () => {
    await submitDebitForNote(deps, note, NOW);
    expect(processor.submissions[0].idempotencyKey).toBe("ach:note:42:2026-08-01:a1:102500");
    expect(store.attempts[0].idempotencyKey).toBe(processor.submissions[0].idempotencyKey);
  });

  it("a CRASH between claim and submit is looked up, given back, and tried again", async () => {
    // Reconciliation sees a `created` attempt with no PaymentIntent — the exact
    // residue of a crash after the claim. It must ask the processor, give the
    // claim back when there is no debit (so the period is not wedged), and
    // must never invent a settlement.
    const { reconcileInFlightDebits } = await import("../../server/services/achAutopay");
    await store.claimAttempt({
      organizationId: note.organizationId,
      noteId: note.id,
      mandateId: 5,
      periodKey: "2026-08-01",
      attemptNumber: 1,
      idempotencyKey: idempotencyKeyFor(note.id, "2026-08-01", 1, 102_500),
      amountCents: 102_500,
      dueDate: DUE,
      retryOfAttemptId: null,
    });

    // Just claimed: the request that made it may still be under way.
    expect(await reconcileInFlightDebits(deps)).toMatchObject({ stillPending: 1, released: 0 });
    expect(processor.finds).toHaveLength(0);

    // (2026-12-29) It used to be marked canceled with "No debit was created",
    // without asking, and the month was never tried again.
    const later = { ...deps, now: () => LATER };
    expect(await reconcileInFlightDebits(later)).toMatchObject({ checked: 1, released: 1, errors: 0 });
    expect(processor.finds).toEqual([{
      processorAccountId: "acct_test", processorCustomerId: "cus_test", claimedAt: NOW, noteId: note.id, periodKey: "2026-08-01", attemptNumber: 1,
    }]);
    expect(store.attempts).toHaveLength(0);
    expect(store.postedTransactionIds.size).toBe(0);
    expect(processor.submissions).toHaveLength(0);
    expect((await submitDebitForNote(later, note, LATER)).status).toBe("submitted");
  });

  it("the bank took the debit and the answer was lost: it is found, posted once, and never taken twice", async () => {
    const { reconcileInFlightDebits } = await import("../../server/services/achAutopay");
    processor.line = "lost";
    expect(await submitDebitForNote(deps, note, NOW)).toMatchObject({ status: "error", reason: "processor_unconfirmed" });
    expect(store.attempts[0]).toMatchObject({ status: "created", processorPaymentIntentId: null });

    processor.line = "up";
    const later = { ...deps, now: () => LATER };
    expect(await submitDebitForNote(later, note, LATER)).toMatchObject({ status: "refused", reason: "already_attempted" });
    expect(processor.submissions).toHaveLength(1);

    processor.debits.set("42|2026-08-01|1", { state: "succeeded", chargeId: "ch_1" });
    expect(await reconcileInFlightDebits(later)).toMatchObject({ settled: 1, released: 0 });
    expect(store.attempts[0]).toMatchObject({ status: "succeeded", processorPaymentIntentId: "pi_found_42|2026-08-01|1", submittedAt: NOW });
    expect(store.postedTransactionIds.size).toBe(1);
    expect(processor.submissions).toHaveLength(1);
  });

  it("the request never arrived: the claim is given back and the next cycle debits once", async () => {
    const { reconcileInFlightDebits } = await import("../../server/services/achAutopay");
    processor.line = "unsent";
    await submitDebitForNote(deps, note, NOW);
    processor.line = "up";
    const later = { ...deps, now: () => LATER };
    expect(await reconcileInFlightDebits(later)).toMatchObject({ released: 1 });
    expect(await submitDebitForNote(later, note, LATER)).toMatchObject({ status: "submitted", attemptNumber: 1 });
  });

  it("the processor can't be asked: nothing is decided, and nothing new is taken", async () => {
    const { reconcileInFlightDebits } = await import("../../server/services/achAutopay");
    processor.line = "down";
    await submitDebitForNote(deps, note, NOW);
    const later = { ...deps, now: () => LATER };
    expect(await reconcileInFlightDebits(later)).toMatchObject({ errors: 1, released: 0, settled: 0 });
    expect(store.attempts[0].status).toBe("created");
    expect(await submitDebitForNote(later, note, LATER)).toMatchObject({ reason: "already_attempted" });
  });

  it("a plain refusal is still a failure, not a question", async () => {
    vi.spyOn(processor, "submitDebit").mockResolvedValueOnce({ ok: false, error: "No such payment method", failureCode: "resource_missing", answer: "refused" });
    expect(await submitDebitForNote(deps, note, NOW)).toMatchObject({ status: "error", reason: "processor_error" });
    expect(store.attempts[0].status).toBe("failed");
  });

  it("a problem on our side doesn't end the month: nothing was taken, and the next cycle debits", async () => {
    vi.spyOn(processor, "submitDebit").mockResolvedValueOnce({ ok: false, error: "Invalid API key", failureCode: null, answer: "not_tried" });
    expect(await submitDebitForNote(deps, note, NOW)).toMatchObject({ status: "error", reason: "processor_error" });
    expect(store.attempts).toHaveLength(0);
    expect(await submitDebitForNote(deps, note, LATER)).toMatchObject({ status: "submitted", attemptNumber: 1 });
  });

  it("a settlement processed TWICE posts one ledger row and emits once", async () => {
    await submitDebitForNote(deps, note, NOW);
    const attempt = store.attempts[0];
    const settled: ProcessorDebitState = { state: "succeeded", chargeId: "ch_1" };

    await applyProcessorState(deps, attempt, settled, NOW);
    await applyProcessorState(deps, store.attempts[0], settled, NOW);

    expect(store.events.filter((e) => e === "postSettlement:created")).toHaveLength(1);
    expect(store.events.filter((e) => e === "postSettlement:duplicate")).toHaveLength(1);
    expect(store.events.filter((e) => e === "emit")).toHaveLength(1);
    // The second pass re-stages; the payment-id key makes it a no-op.
    expect(store.events.filter((e) => e === "emit:dup")).toHaveLength(1);
  });

  it("never exceeds the NACHA presentment limit for a period", () => {
    const result = evaluateDebitEligibility({
      note: makeNote(),
      mandate: makeMandate(),
      connectedAccountId: "acct_test",
      amountCents: 102_500,
      now: NOW,
      priorAttempts: MAX_ATTEMPTS_PER_PERIOD,
      nextRetryAt: new Date(NOW.getTime() - 1000),
    });
    expect(result).toMatchObject({ eligible: false, reason: "max_attempts_exhausted" });
  });
});

describe("ACH autopay — payment.received is emitted only AFTER the commit", () => {
  let store: FakeStore;
  let processor: FakeProcessor;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());
  });

  it("hands off strictly after postSettlement commits and BEFORE the attempt is linked (DEFECT-0114)", async () => {
    // It used to emit after the link, in memory. A crash between the link and
    // the drain lost payment.received, because a linked attempt is never
    // revisited. Staging before the link keeps the attempt in flight until
    // the hand-off is durable.
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);
    store.events.length = 0;

    await applyProcessorState(deps, store.attempts[0], { state: "succeeded", chargeId: "ch_1" }, NOW);

    expect(store.events).toEqual([
      "postSettlement:created",
      "emit",
      "markAttemptSettled",
    ]);
  });

  it("the duplicate branch still hands off, idempotently — crash recovery (DEFECT-0114)", async () => {
    // created=false is exactly what a pass sees after a crash between the
    // commit and the hand-off. It used to emit nothing here, which made that
    // crash lose the event; now it re-stages, and the key makes a repeat a no-op.
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);
    // Pre-poison the ledger so postSettlement reports created: false.
    store.postedTransactionIds.add(`pi_ach:note:42:2026-08-01:a1:102500`);
    store.events.length = 0;

    await applyProcessorState(deps, store.attempts[0], { state: "succeeded", chargeId: "ch_1" }, NOW);

    expect(store.events).toEqual(["postSettlement:duplicate", "emit", "markAttemptSettled"]);
  });

  it("a failed hand-off leaves the attempt unlinked (retried next pass) and the money posted", async () => {
    const deps = makeDeps(store, processor);
    deps.emitPaymentReceived = () => Promise.reject(new Error("outbox write failed"));
    await expect(
      applyProcessorState(deps, (await submitDebitForNote(makeDeps(store, processor), makeNote(), NOW), store.attempts[0]), { state: "succeeded", chargeId: "ch_1" }, NOW),
    ).rejects.toThrow("outbox write failed");
    expect(store.events).toContain("postSettlement:created");
    expect(store.events).not.toContain("markAttemptSettled");
  });

  it("does NOT emit while the debit is still in flight", async () => {
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);
    store.events.length = 0;

    const applied = await applyProcessorState(deps, store.attempts[0], { state: "pending" }, NOW);

    expect(applied).toBe("pending");
    expect(store.events).not.toContain("emit");
    expect(store.postedTransactionIds.size).toBe(0);
  });

  it("does NOT emit for an unrecognised processor state — it stays in flight", async () => {
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);
    store.events.length = 0;

    const applied = await applyProcessorState(
      deps,
      store.attempts[0],
      { state: "unknown", detail: "some_new_stripe_status" },
      NOW,
    );

    expect(applied).toBe("pending");
    expect(store.events).toEqual([]);
  });
});

describe("ACH autopay — returns (NSF) never fabricate a reversal", () => {
  it("posts NO reversal when the returned debit had never posted", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);

    // paymentId is still null — nothing was ever posted to the ledger.
    await applyReturn(deps, store.attempts[0], classifyAchReturn("R01"), NOW, "pi_x");

    expect(store.reversalsPosted).toBe(0);
    expect(store.attempts[0].status).toBe("returned");
    expect(store.attempts[0].returnCode).toBe("R01");
  });

  it("posts exactly one reversal when the debit HAD posted", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);
    store.attempts[0] = { ...store.attempts[0], paymentId: 500 };

    await applyReturn(deps, store.attempts[0], classifyAchReturn("R01"), NOW, "pi_x");

    expect(store.reversalsPosted).toBe(1);
  });

  it("R01 (insufficient funds) schedules a bounded re-presentment and leaves autopay on", () => {
    const disposition = planReturnDisposition({
      returnCode: classifyAchReturn("R01"),
      attemptNumber: 1,
      returnedAt: NOW,
    });
    expect(disposition.retry).toBe(true);
    expect(disposition.nextRetryAt).toBeInstanceOf(Date);
    expect(disposition.disableAutopay).toBe(false);
    expect(disposition.revokeMandate).toBe(false);
  });

  it("R10 (unauthorized) revokes the mandate AND turns autopay off", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);

    await applyReturn(deps, store.attempts[0], classifyAchReturn("R10"), NOW, "pi_x");

    expect(store.mandateStatusWrites).toEqual([{ mandateId: 5, status: "revoked" }]);
    expect(store.autopayFlagWrites).toEqual([{ noteId: 42, enabled: false }]);
    // And with autopay off + mandate revoked, the next cycle debits nothing.
    const result = await submitDueDebits(deps);
    expect(result.submitted).toBe(0);
    expect(processor.submissions).toHaveLength(1); // still just the original
  });

  it("R02 (account closed) invalidates the instrument and turns autopay off", async () => {
    const store = new FakeStore();
    const processor = new FakeProcessor();
    store.notes.push(makeNote());
    store.mandates.push(makeMandate());
    const deps = makeDeps(store, processor);
    await submitDebitForNote(deps, makeNote(), NOW);

    await applyReturn(deps, store.attempts[0], classifyAchReturn("R02"), NOW, "pi_x");

    expect(store.mandateStatusWrites).toEqual([{ mandateId: 5, status: "invalid" }]);
    expect(store.autopayFlagWrites).toEqual([{ noteId: 42, enabled: false }]);
  });
});

describe("ACH autopay — a card Checkout for the installment comes first (DEFECT-0265)", () => {
  let store: FakeStore;
  let processor: FakeProcessor;
  let deps: AchAutopayDeps;
  let note: AutopayNote;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
    note = makeNote({ pendingCheckoutSessionId: "cs_open_1" });
    store.notes.push(note);
    store.mandates.push(makeMandate());
    deps = makeDeps(store, processor);
  });

  it("an OPEN checkout defers the debit: refused, nothing claimed, the bank never contacted", async () => {
    processor.checkoutStates.set("cs_open_1", "open");
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("card_checkout_in_progress");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
    expect(note.pendingCheckoutSessionId).toBe("cs_open_1");
    // Asked on the org's account with the mandate's as fallback.
    expect(processor.checkoutQueries).toEqual([{ organizationId: 7, mandateAccountId: "acct_test", sessionId: "cs_open_1" }]);
  });

  it("a COMPLETE checkout whose posting has not landed also defers — the card already paid", async () => {
    processor.checkoutStates.set("cs_open_1", "complete");
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.reason).toBe("card_checkout_in_progress");
    expect(outcome.message).toMatch(/has not posted yet/);
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("a processor that cannot be asked defers too — fail closed, the next cycle asks again", async () => {
    processor.checkoutStates.set("cs_open_1", new Error("stripe unreachable"));
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("card_checkout_unverified");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
    expect(store.slotClears).toHaveLength(0);
  });

  it.each(["expired", "absent"] as const)("an %s checkout is stale: the slot is cleared and the debit goes ahead", async (state) => {
    processor.checkoutStates.set("cs_open_1", state);
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("submitted");
    expect(processor.submissions).toHaveLength(1);
    expect(store.slotClears).toEqual([{ noteId: 42, sessionId: "cs_open_1", cleared: true }]);
    expect(note.pendingCheckoutSessionId).toBeNull();
  });

  it("an abandoned checkout does not stop autopay for good — the next cycle debits", async () => {
    processor.checkoutStates.set("cs_open_1", "open");
    const first = await submitDueDebits(deps);
    expect(first.submitted).toBe(0);
    expect(first.outcomes[0].reason).toBe("card_checkout_in_progress");

    processor.checkoutStates.set("cs_open_1", "expired");
    const second = await submitDueDebits(deps);
    expect(second.submitted).toBe(1);
    expect(processor.submissions).toHaveLength(1);
  });

  it("no checkout named: the processor is not asked at all", async () => {
    note.pendingCheckoutSessionId = null;
    const outcome = await submitDebitForNote(deps, note, NOW);
    expect(outcome.status).toBe("submitted");
    expect(processor.checkoutQueries).toHaveLength(0);
  });

  it("a checkout opened BETWEEN the check and the claim withdraws the debit before the bank sees it", async () => {
    note.pendingCheckoutSessionId = null;
    store.afterClaim = () => {
      note.pendingCheckoutSessionId = "cs_opened_during_claim";
    };
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("card_checkout_in_progress");
    expect(processor.submissions).toHaveLength(0);
    // The withdrawn claim is gone, so it does not use up a presentment.
    expect(store.attempts).toHaveLength(0);
    expect(store.events).toEqual(["claimWon", "claimReleased"]);
  });

  it("a withdrawn claim leaves the period's full presentment budget: the next cycle debits as attempt 1", async () => {
    note.pendingCheckoutSessionId = null;
    store.afterClaim = () => {
      note.pendingCheckoutSessionId = "cs_opened_during_claim";
    };
    await submitDebitForNote(deps, note, NOW);

    store.afterClaim = null;
    processor.checkoutStates.set("cs_opened_during_claim", "expired");
    const outcome = await submitDebitForNote(deps, note, NOW);
    expect(outcome.status).toBe("submitted");
    expect(outcome.attemptNumber).toBe(1);
    expect(processor.submissions).toHaveLength(1);
  });

  it("a slot that changed while it was being cleared is not wiped, and the re-read catches it", async () => {
    processor.checkoutStates.set("cs_open_1", "expired");
    // The borrower opens a NEW checkout between the processor answer and the clear.
    const originalClear = store.clearPendingCheckout.bind(store);
    store.clearPendingCheckout = async (noteId, orgId, sessionId) => {
      note.pendingCheckoutSessionId = "cs_newer";
      return originalClear(noteId, orgId, sessionId);
    };
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(store.slotClears).toEqual([{ noteId: 42, sessionId: "cs_open_1", cleared: false }]);
    expect(note.pendingCheckoutSessionId).toBe("cs_newer");
    expect(outcome.reason).toBe("card_checkout_in_progress");
    expect(processor.submissions).toHaveLength(0);
  });
});

describe("ACH autopay — an installment paid by hand while the debit was prepared (DEFECT-0265)", () => {
  let store: FakeStore;
  let processor: FakeProcessor;
  let deps: AchAutopayDeps;
  let note: AutopayNote;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
    note = makeNote({ pendingCheckoutSessionId: null });
    store.notes.push(note);
    store.mandates.push(makeMandate());
    deps = makeDeps(store, processor);
  });

  it("a payment posted BETWEEN the eligibility read and the claim withdraws the debit before the bank sees it", async () => {
    // The lender's posting advances the due date a month past the claimed period.
    store.afterClaim = () => {
      note.nextPaymentDate = new Date("2026-10-01T00:00:00.000Z");
    };
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(outcome.reason).toBe("installment_paid_meanwhile");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
    expect(store.events).toEqual(["claimWon", "claimReleased"]);
  });

  it("a payment that paid the note off (no next due date) withdraws it too", async () => {
    store.afterClaim = () => {
      note.nextPaymentDate = null;
    };
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.reason).toBe("installment_paid_meanwhile");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("a note that vanished after the claim is not debited", async () => {
    store.afterClaim = () => {
      store.notes = [];
    };
    const outcome = await submitDebitForNote(deps, note, NOW);

    expect(outcome.status).toBe("refused");
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("an unchanged due date goes ahead — the check does not refuse the ordinary debit", async () => {
    store.afterClaim = () => {};
    const outcome = await submitDebitForNote(deps, note, NOW);
    expect(outcome.status).toBe("submitted");
    expect(processor.submissions).toHaveLength(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// (2026-12-28) Part of the installment has already been paid.
// The note: $1,000.00 a month, $25.00 service fee, $100,000.00 at 8.5%.
// ───────────────────────────────────────────────────────────────────────────

let ledgerId = 0;
function paid(amount: string, overrides: Partial<LedgerRow> = {}): LedgerRow {
  return {
    id: ++ledgerId, status: "completed", paymentMethod: "card", dueDate: DUE,
    amount, interestAmount: "0", transactionId: null, ...overrides,
  };
}

describe("ACH autopay — debits what is still owed for the installment, never more", () => {
  let store: FakeStore;
  let processor: FakeProcessor;
  let deps: ReturnType<typeof makeDeps>;
  let note: AutopayNote;

  beforeEach(() => {
    store = new FakeStore();
    processor = new FakeProcessor();
    note = makeNote();
    store.notes.push(note);
    store.mandates.push(makeMandate());
    deps = makeDeps(store, processor);
  });

  it("$400.00 of $1,000.00 was paid by card: the debit is $600.00 and the $25.00 fee", async () => {
    store.ledger = [paid("400.00")];
    expect((await submitDebitForNote(deps, note, NOW)).status).toBe("submitted");
    expect(processor.submissions.map((s) => s.amountCents)).toEqual([62_500]);
    expect(store.attempts[0]).toMatchObject({ amountCents: 62_500, idempotencyKey: "ach:note:42:2026-08-01:a1:62500" });
  });

  it.each([
    ["a refunded part payment", () => [paid("400.00"), paid("-400.00", { paymentMethod: "card_refund" })], 102_500],
    ["a returned bank payment", () => [paid("400.00", { status: "failed", paymentMethod: "ach" }), paid("-400.00", { paymentMethod: "ach_return" })], 102_500],
    ["a payment taken back by hand", () => [paid("400.00", { status: "reversed" }), paid("-400.00", { status: "reversed" })], 102_500],
    ["extra principal", () => [paid("400.00", { transactionId: "op:7:extra-principal:abc" })], 102_500],
    ["last month's payment", () => [paid("1000.00", { dueDate: new Date("2026-07-01T00:00:00Z") })], 102_500],
    ["two part payments", () => [paid("400.00"), paid("350.00")], 27_500],
  ])("%s counts for what it is", async (_what, rows, expected) => {
    store.ledger = rows();
    await submitDebitForNote(deps, note, NOW);
    expect(processor.submissions.map((s) => s.amountCents)).toEqual([expected]);
  });

  it("the installment is already paid: nothing is debited, not even the fee, and the run says why", async () => {
    store.ledger = [paid("400.00"), paid("600.00")];
    const summary = await submitDueDebits(deps);
    expect(summary.outcomes).toMatchObject([{ status: "refused", reason: "installment_already_paid" }]);
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
  });

  it("less is left than the processor will debit: refused and said so, one cent more is debited", async () => {
    note.serviceFee = "0";
    store.ledger = [paid("999.51")];
    expect(await submitDebitForNote(deps, note, NOW)).toMatchObject({ status: "refused", reason: "below_processor_minimum" });
    expect(processor.submissions).toHaveLength(0);
    store.ledger = [paid("999.50")];
    expect((await submitDebitForNote(deps, note, NOW)).status).toBe("submitted");
    expect(processor.submissions.map((s) => s.amountCents)).toEqual([50]);
  });

  it("a part payment posted while the claim was written: withdrawn before the bank, and the next run asks for the rest", async () => {
    store.afterClaim = () => { store.ledger = [paid("400.00")]; };
    expect(await submitDebitForNote(deps, note, NOW)).toMatchObject({ status: "refused", reason: "amount_changed_meanwhile" });
    expect(processor.submissions).toHaveLength(0);
    expect(store.attempts).toHaveLength(0);
    store.afterClaim = null;
    await submitDebitForNote(deps, note, NOW);
    expect(processor.submissions).toMatchObject([{ amountCents: 62_500, idempotencyKey: "ach:note:42:2026-08-01:a1:62500" }]);
  });

  it("the last payment is capped at what is left on the loan, after a part payment too", async () => {
    // $300.00 left at 12%: $3.00 interest. $100.00 was paid, $3.00 of it interest.
    Object.assign(note, { currentBalance: "203.00", interestRate: "12", serviceFee: "0" });
    store.ledger = [paid("100.00", { interestAmount: "3.00" })];
    await submitDebitForNote(deps, note, NOW);
    expect(processor.submissions.map((s) => s.amountCents)).toEqual([20_300]);
  });

  it("the workflow event calls the rest of an installment a full payment, not a partial one", () => {
    const facts = {
      organizationId: 7, noteId: 42, paymentId: 1, amountCents: 62_500, principalCents: 0, interestCents: 60_000, lateFeeCents: 0,
      scheduledPaymentCents: 100_000, dueDate: DUE, paymentDate: NOW, remainingBalanceCents: 9_900_000,
    };
    const nobody = { borrowerName: null, borrowerEmail: null, orgName: null, onTimeStreak: null, nextDueDate: null };
    expect(buildAchPaymentReceivedEventData({ ...facts, installmentSettled: true }, nobody)).toMatchObject({ isFullPayment: true, isPartial: false });
    expect(buildAchPaymentReceivedEventData({ ...facts, installmentSettled: false }, nobody)).toMatchObject({ isFullPayment: false, isPartial: true });
  });
});
