/**
 * Audits of 92bf405 and 224a5c0 — `POST /api/payments` (the finance page's
 * "Record payment").
 *
 * It answered 400 to every submit (JSON dates), split in the browser in
 * float, and ignored its Idempotency-Key. Once it worked it was a second-class
 * writer: it lowered the balance and nothing else — the installment and due
 * date never moved (the note stayed overdue; autopay could debit the same
 * installment), no late-fee rule, no payment.received — and any member could
 * post. It now posts through THE serviced-note rule (postServicedNotePayment),
 * owner/admin only, keyed by a required Idempotency-Key.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const S = vi.hoisted(() => ({
  posted: [] as Array<Record<string, unknown>>,
  byTxn: new Map<string, Record<string, unknown>>(),
  audit: 0,
  assessed: 0,
  /** What the note can take today; the posting rule refuses more when asked to. */
  payoffCents: 1_005_000,
  lookupTxn: "",
  noteStatus: "active",
  balance: "10000.00",
  paysDown: false,
  /** An ACH debit attempt for the note still processing (DEFECT-0265). */
  achInFlight: null as null | { id: number; status: string },
  /** A debit claimed AFTER the route's fast-path check: the posting's own check (under the lock) finds it. */
  achClaimedUnderLock: null as null | { id: number; status: string },
}));

vi.mock("../../server/services/notes/servicedLateFees", async (orig) => ({
  ...(await orig<typeof import("../../server/services/notes/servicedLateFees")>()),
  assessServicedNoteLateFee: async () => {
    S.assessed++;
  },
}));

vi.mock("../../server/middleware/roleGuard", () => ({
  requireRole: (roles: string[]) => Object.assign((_q: unknown, _r: unknown, next: () => void) => next(), { roles }),
}));
vi.mock("../../server/services/borrower/portalPaymentPosting", async (orig) => {
  const real = await orig<typeof import("../../server/services/borrower/portalPaymentPosting")>();
  return {
  // The status predicate and the refusal's error type are the real ones.
  servicedNoteTakesPayment: real.servicedNoteTakesPayment,
  AchDebitInFlightError: real.AchDebitInFlightError,
  MoreThanPayoffError: real.MoreThanPayoffError,
  ExtraPrincipalTooMuchError: real.ExtraPrincipalTooMuchError,
  postServicedNotePayment: async (input: Record<string, unknown>) => {
    // The real rule throws this from inside its locked transaction, which
    // rolls the posting back; only when asked to refuse.
    if (S.achClaimedUnderLock && input.refuseIfAchDebitInFlight === true) {
      throw new real.AchDebitInFlightError(S.achClaimedUnderLock.id, S.achClaimedUnderLock.status);
    }
    const txn = input.transactionId as string;
    const prior = S.byTxn.get(txn);
    if (prior) return { outcome: "already_recorded", payment: prior };
    // Likewise thrown from under the lock, by the allocation about to post.
    if (input.refuseMoreThanPayoff === true && (input.amountCents as number) > S.payoffCents) {
      throw new real.MoreThanPayoffError(S.payoffCents, 2_500);
    }
    const payment = {
      id: S.posted.length + 1,
      noteId: (input.note as { id: number }).id,
      amount: ((input.amountCents as number) / 100).toFixed(2),
      transactionId: txn,
    };
    S.posted.push(input);
    S.byTxn.set(txn, payment);
    // A payoff pays the note down, as the real posting does.
    if (S.paysDown && (input.amountCents as number) >= 1_005_000) S.balance = "0.00";
    // 2026-12-21: a posting also says what it found and left on the note, which
    // the route keeps in the audit entry for a later reversal.
    const note = { statusBefore: S.noteStatus, nextPaymentDateBefore: null, statusAfter: S.noteStatus, nextPaymentDateAfter: null, scheduleRowsMarked: 1 };
    return { outcome: "posted", payment, installment: "applied", nextPaymentDate: null, remainingBalanceCents: 0, lateFeeCents: 0, note };
  },
  };
});
vi.mock("../../server/storage", async () => {
  const { achDebitAttempts } = await import("@shared/schema/ach-autopay");
  return {
  storage: {
    getNote: async (orgId: number, id: number) =>
      orgId === 5 && id === 77
        ? { id: 77, organizationId: 5, status: S.noteStatus, currentBalance: S.balance, interestRate: "6", monthlyPayment: "100.00", nextPaymentDate: new Date("2026-10-01T00:00:00Z"), startDate: new Date("2026-01-15T00:00:00Z") }
        : undefined,
    createAuditLogEntry: async () => void S.audit++,
  },
  calculateMonthlyPayment: () => 0,
  // The replay lookup reads the payment recorded under this request's
  // transactionId (org-scoped) before anything else runs.
  // The ACH in-flight check reads achDebitAttempts the same way.
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () => {
            if (table === achDebitAttempts) return S.achInFlight ? [S.achInFlight] : [];
            const row = S.byTxn.get(S.lookupTxn);
            return row ? [row] : [];
          },
        }),
      }),
    }),
  },
  };
});

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function registration(): Promise<unknown[]> {
  const { registerFinanceRoutes } = await import("../../server/routes-finance");
  const routes: Array<{ method: string; path: string; args: unknown[] }> = [];
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...args: unknown[]) => routes.push({ method: m, path, args });
  }
  registerFinanceRoutes(app as never);
  const r = routes.find((x) => x.method === "post" && x.path === "/api/payments");
  if (!r) throw new Error("POST /api/payments not registered");
  return r.args;
}
async function handler(): Promise<Handler> {
  const args = await registration();
  return args[args.length - 1] as Handler;
}
function res() {
  const r = { statusCode: 200, body: undefined as Record<string, unknown> | undefined } as {
    statusCode: number;
    body?: Record<string, unknown>;
    status: (c: number) => unknown;
    json: (b: Record<string, unknown>) => unknown;
  };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: Record<string, unknown>) => ((r.body = b), r);
  return r;
}
const body = (amount: string) => ({ noteId: 77, amount, paymentMethod: "check" });
const req = (b: Record<string, unknown>, key: string | null = "op-key-0001") => (S.lookupTxn = `op:5:${key}`, {
  body: b,
  headers: key ? { "idempotency-key": key } : {},
  organization: { id: 5 },
  user: { id: "u1" },
  ip: "127.0.0.1",
});

beforeEach(() => {
  S.posted = [];
  S.byTxn = new Map();
  S.audit = 0;
  S.assessed = 0;
  S.payoffCents = 1_005_000;
  S.lookupTxn = "";
  S.noteStatus = "active";
  S.balance = "10000.00";
  S.paysDown = false;
  S.achInFlight = null;
  S.achClaimedUnderLock = null;
});

describe("a recorded payment is a real posting", () => {
  it("posts through the serviced-note rule — the one that advances the installment and emits payment.received", async () => {
    const r = res();
    await (await handler())(req(body("100.00")), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted).toHaveLength(1);
    expect(S.posted[0]).toMatchObject({
      amountCents: 10_000,
      transactionId: "op:5:op-key-0001",
      source: "operator_recorded",
      paymentMethod: "check",
      sendReceipt: false,
    });
    expect(r.body).toMatchObject({ installment: "applied" });
  });

  it("is owner/admin only", async () => {
    const args = await registration();
    const guards = args.slice(0, -1).filter((a) => Array.isArray((a as { roles?: unknown }).roles));
    expect(guards.map((g) => (g as { roles: string[] }).roles)).toEqual([["owner", "admin"]]);
  });

  it("the browser's split, status, fee and transactionId are not read", async () => {
    await (await handler())(
      req({ ...body("100.00"), principalAmount: "99.00", status: "completed", lateFeeAmount: "500", transactionId: "pi_forged" }),
      res(),
    );
    expect(S.posted[0].transactionId).toBe("op:5:op-key-0001");
    // `now` is the server's: the moment recorded, or the validated day the
    // money was received (DEFECT-0265 (3)) — never a browser timestamp.
    expect(Object.keys(S.posted[0]).sort()).toEqual(["amountCents", "note", "now", "paymentMethod", "refuseIfAchDebitInFlight", "refuseMoreThanPayoff", "sendReceipt", "source", "transactionId"]);
    expect(S.posted[0].now).toBeInstanceOf(Date);
  });

  it("more than the payoff is refused — nothing posted", async () => {
    const r = res();
    await (await handler())(req(body("20000.00")), r);
    expect(r.statusCode).toBe(400);
    expect(S.posted).toHaveLength(0);
  });

  // 2026-12-21: this pinned the defect. "The quoted payoff" was built by hand
  // here as balance + ONE MONTH's interest, a number the payoff quote never
  // gives, and the route measured it with its own copy of the split. The
  // posting rule measures now; servicedPayoffAndPartials.realdb.test.ts takes
  // the real quote, posts it through this route and refuses a cent more.
  it("the posting rule's payoff is the limit — that amount is accepted, a cent more is refused with the payoff", async () => {
    S.payoffCents = 1_007_500;
    const exact = res();
    await (await handler())(req(body("10075.00"), "op-key-0100"), exact);
    expect(exact.statusCode).toBe(201);
    const over = res();
    await (await handler())(req(body("10075.01"), "op-key-0101"), over);
    expect(over.statusCode).toBe(400);
    expect(over.body).toMatchObject({ details: { payoffCents: 1_007_500, lateFeesIncludedCents: 2_500 } });
    expect(S.posted).toHaveLength(1);
  });

  it("a retried payoff is replayed — not refused as 'more than the payoff' by the balance it just paid (audit of 9ed61f4)", async () => {
    S.paysDown = true;
    const h = await handler();
    const first = res();
    await h(req(body("10050.00"), "op-key-0200"), first);
    expect(first.statusCode).toBe(201);
    const retry = res();
    await h(req(body("10050.00"), "op-key-0200"), retry);
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true });
    expect(S.posted).toHaveLength(1);
  });

  it("a paid-off note takes no payment, and the attempt assesses no fee (audit of 9ed61f4)", async () => {
    S.noteStatus = "paid_off";
    const r = res();
    await (await handler())(req(body("100.00"), "op-key-0201"), r);
    expect(r.statusCode).toBe(400);
    expect(S.assessed).toBe(0);
    expect(S.posted).toHaveLength(0);
  });

  it("a defaulted note takes a payment — that money is a cure (audit of 1694a0b)", async () => {
    S.noteStatus = "defaulted";
    const r = res();
    await (await handler())(req(body("100.00"), "op-key-0202"), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted).toHaveLength(1);
  });

  it("a note not yet originated, foreclosed or sold takes no payment here", async () => {
    for (const [i, status] of ["pending", "foreclosed", "sold"].entries()) {
      S.noteStatus = status;
      const r = res();
      await (await handler())(req(body("100.00"), `op-key-030${i}`), r);
      expect(r.statusCode).toBe(400);
    }
    expect(S.posted).toHaveLength(0);
  });

  it("an autopay debit still in flight for the note refuses a hand-recorded payment (DEFECT-0265)", async () => {
    S.achInFlight = { id: 31, status: "submitted" };
    const r = res();
    await (await handler())(req(body("100.00"), "op-key-0400"), r);
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ error: "ACH_DEBIT_IN_FLIGHT" });
    expect(S.posted).toHaveLength(0);
    expect(S.assessed).toBe(0);
  });

  it("a debit claimed AFTER the fast-path check is refused by the posting's own check under the lock (DEFECT-0265)", async () => {
    S.achClaimedUnderLock = { id: 32, status: "created" };
    const r = res();
    await (await handler())(req(body("100.00"), "op-key-0401"), r);
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ error: "ACH_DEBIT_IN_FLIGHT", details: { achAttemptId: 32, achStatus: "created" } });
    expect(S.posted).toHaveLength(0);
    expect(S.audit).toBe(0);
  });

  it("the route asks the posting rule to refuse an in-flight debit", async () => {
    const r = res();
    await (await handler())(req(body("100.00"), "op-key-0402"), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted).toHaveLength(1);
    expect(S.posted[0].refuseIfAchDebitInFlight).toBe(true);
  });

  it("another org's note is not found", async () => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), noteId: 78 }), r);
    expect(r.statusCode).toBe(404);
    expect(S.posted).toHaveLength(0);
  });
});

describe("a recorded payment is dated the day the money was received (DEFECT-0265 (3))", () => {
  const NOW = new Date("2026-10-12T15:30:00.000Z");
  let restore: () => void;
  beforeEach(async () => {
    const { clock } = await import("../../server/utils/clock");
    const spy = vi.spyOn(clock, "now").mockReturnValue(NOW);
    restore = () => spy.mockRestore();
  });
  afterEach(() => restore());

  // 2026-12-21: the route no longer assesses the fee itself; the posting rule
  // does, from the same instant (backdatedPaymentLateFee.realdb.test.ts).
  it("a named past day dates the posting — noon UTC of that day", async () => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), receivedDate: "2026-10-03" }), r);
    expect(r.statusCode).toBe(201);
    const at = new Date("2026-10-03T12:00:00.000Z");
    expect(S.posted[0].now).toEqual(at);
  });

  it("no date is the moment it is recorded, as before", async () => {
    const r = res();
    await (await handler())(req(body("100.00")), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted[0].now).toEqual(NOW);
  });

  it("today is the moment it is recorded, not noon", async () => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), receivedDate: "2026-10-12" }), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted[0].now).toEqual(NOW);
  });

  it.each([
    ["tomorrow", "2026-10-13", /future/],
    ["before the note began", "2026-01-14", /before this note began/],
    ["not a calendar day", "2026-02-30", /real calendar date/],
  ])("%s is refused — nothing assessed, nothing posted", async (_label, receivedDate, message) => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), receivedDate }), r);
    expect(r.statusCode).toBe(400);
    expect(String(r.body?.message)).toMatch(message);
    expect(S.posted).toHaveLength(0);
    expect(S.assessed).toBe(0);
  });

  it("a malformed date is refused", async () => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), receivedDate: "10/03/2026" }), r);
    expect(r.statusCode).toBe(400);
    expect(String(r.body?.message)).toMatch(/real calendar date/);
    expect(S.posted).toHaveLength(0);
  });

  it("the helper itself refuses a day that does not exist, whoever calls it", async () => {
    const { receivedAtFor } = await import("../../server/services/notes/paymentReceivedDate");
    for (const bad of ["2026-02-30", "2026-04-31", "2026-13-01", "2026-1-01"]) {
      expect(receivedAtFor(bad, NOW, null).ok, bad).toBe(false);
    }
    expect(receivedAtFor("2024-02-29", NOW, null)).toEqual({ ok: true, at: new Date("2024-02-29T12:00:00.000Z") });
  });

  it("the day the note began is accepted", async () => {
    const r = res();
    await (await handler())(req({ ...body("100.00"), receivedDate: "2026-01-15" }), r);
    expect(r.statusCode).toBe(201);
    expect(S.posted[0].now).toEqual(new Date("2026-01-15T12:00:00.000Z"));
  });
});

describe("a finance payment is recorded once per operation", () => {
  it("no key (or a malformed one) is refused — nothing posted", async () => {
    for (const key of [null, "short", "has spaces in it"]) {
      const r = res();
      await (await handler())(req(body("100.00"), key), r);
      expect(r.statusCode).toBe(400);
    }
    expect(S.posted).toHaveLength(0);
  });

  it("a retry under the same key is answered with the recorded payment — no second posting", async () => {
    const h = await handler();
    const first = res();
    await h(req(body("100.00")), first);
    const retry = res();
    await h(req(body("100.00")), retry);
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toMatchObject({ replayed: true, id: first.body!.id });
    expect(S.posted).toHaveLength(1);
    expect(S.audit).toBe(1);
  });

  it("the same key for a different amount is refused (409)", async () => {
    const h = await handler();
    await h(req(body("100.00"), "op-key-0003"), res());
    const other = res();
    await h(req(body("250.00"), "op-key-0003"), other);
    expect(other.statusCode).toBe(409);
    expect(other.body).toMatchObject({ error: "IDEMPOTENCY_KEY_REUSED" });
  });
});

describe("every client that records a payment holds one key per operation", () => {
  it("useRecordPayment keys on the payment, not the body (whose paymentDate changes per click), and settles", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync(resolve(__dirname, "../../client/src/hooks/use-payments.ts"), "utf8"));
    expect(src).not.toMatch(/idempotent:\s*true/);
    expect(src).toMatch(/operationKey\.keyFor\(\{\s*noteId: data\.noteId,\s*amount:/);
    expect(src).toMatch(/onSuccess:[\s\S]*operationKey\.settle\(\)/);
  });

  it("the finance page holds the key above the modal, so close → reopen → retry keeps it", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync(resolve(__dirname, "../../client/src/pages/finance.tsx"), "utf8"));
    // The modal lives in its own component file (so it can be rendered under
    // test); it is handed the mutation and must never mint its own.
    const modal = stripComments(readFileSync(resolve(__dirname, "../../client/src/components/record-payment-modal.tsx"), "utf8"));
    expect(modal.length).toBeGreaterThan(100);
    expect(modal).toContain("export function RecordPaymentModal(");
    expect(modal).not.toMatch(/useRecordPayment\(\)/);
    expect(src).not.toContain("function RecordPaymentModal(");
    expect(src).toMatch(/const recordPayment = useRecordPayment\(\);/);
  });

  // The population: every client module that POSTs a payment. A new one that
  // does not hold a key per operation is the thing that fails.
  const PAYMENT_CLIENTS: Array<{ file: string; keyed: RegExp }> = [
    { file: "client/src/hooks/use-payments.ts", keyed: /keyFor\(\{\s*noteId: data\.noteId/ },
    { file: "client/src/components/note-record-payment-modal.tsx", keyed: /keyFor\(\{\s*noteId: note\.id,\s*\.\.\.body\s*\}\)/ },
    { file: "client/src/components/mobile/QuickAddSheet.tsx", keyed: /keyFor\(\{\s*noteId,\s*\.\.\.body\s*\}\)/ },
    { file: "client/src/pages/rent-roll.tsx", keyed: /keyFor\(\{\s*leaseId,\s*\.\.\.paymentBody\s*\}\)/ },
  ];
  it.each(PAYMENT_CLIENTS)("$file keys each operation by what makes it the same payment", async ({ file, keyed }) => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
    expect(src).toMatch(/useOperationKey\(\)/);
    expect(src).toMatch(keyed);
    expect(src).toMatch(/\.settle\(\)/);
  });
});
