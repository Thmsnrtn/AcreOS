/**
 * reconciliationLedgerDivergence.test.ts — Tier 2B: Stripe reconciliation
 * against the financial_ledger money spine.
 *
 * Covers:
 *   - the mtd_paid_ledger rule compares Stripe MTD-paid invoices vs the sum
 *     of financial_ledger category='revenue' rows;
 *   - divergence beyond tolerance on the LEDGER rule raises a CRITICAL
 *     alert through the 1D spine regardless of dollar size (the other rules
 *     keep the $100 critical threshold);
 *   - within-tolerance runs stay quiet (status='ok', no alert);
 *   - ensureDefaultRules provisions BOTH Stripe rules (activation — the
 *     rules table was never seeded before, so the daily cron was a no-op).
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────────

const state = vi.hoisted(() => ({
  rules: [] as any[],
  ledgerSumCents: 0,
  runInserts: [] as any[],
  ruleInserts: [] as any[],
  // Shared-Stripe-account isolation (commit 4ad77411): reconciliation only
  // counts invoices whose customer resolves to an Eighty Chains org. Each invoice
  // carries a customer id; `acreosCustomers` decides which ones count.
  stripeInvoices: [] as Array<{ id: string; amount_paid: number; customer: string }>,
  acreosCustomers: new Set<string>(),
  // mtd_paid Eighty Chains side: SUM(recognized_cents) for the current period.
  recognitionSumCents: 0,
}));

vi.mock("../../server/db", () => {
  // Tables are matched lazily by drizzle table name to avoid import-order
  // games in the mock factory.
  function tableName(t: any): string {
    try {
      const sym = Object.getOwnPropertySymbols(t).find((s) => s.description === "drizzle:Name");
      return sym ? t[sym] : String(t);
    } catch {
      return String(t);
    }
  }
  function selectBuilder() {
    const b: any = {
      _table: undefined as any,
      from(t: any) { b._table = t; return b; },
      where() { return b; },
      then(onFulfilled: (rows: unknown[]) => unknown) {
        const name = tableName(b._table);
        if (name === "reconciliation_rules") return Promise.resolve(onFulfilled(state.rules));
        if (name === "financial_ledger") {
          return Promise.resolve(onFulfilled([{ sum: String(state.ledgerSumCents) }]));
        }
        if (name === "revenue_recognition_periods") {
          return Promise.resolve(onFulfilled([{ sum: String(state.recognitionSumCents) }]));
        }
        return Promise.resolve(onFulfilled([]));
      },
    };
    return b;
  }
  return {
    db: {
      select: () => selectBuilder(),
      insert: (t: any) => ({
        values: (v: any) => {
          const name = tableName(t);
          const sink = name === "reconciliation_rules" ? state.ruleInserts : state.runInserts;
          const rows = Array.isArray(v) ? v : [v];
          const chain = {
            onConflictDoNothing: () => { sink.push(...rows); return Promise.resolve(); },
            then: (onFulfilled: (x: unknown) => unknown) => {
              sink.push(...rows);
              return Promise.resolve(onFulfilled(undefined));
            },
          };
          return chain;
        },
      }),
      update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    },
    withTransaction: async (fn: (tx: unknown) => unknown) => fn({}),
  };
});

// Stripe SDK — paginated invoices.list.
vi.mock("stripe", () => ({
  default: class StripeMock {
    invoices = {
      list: vi.fn(async () => ({ data: state.stripeInvoices, has_more: false })),
    };
  },
}));

const raiseAlert = vi.hoisted(() => vi.fn(async () => ({ paged: true, findingRecorded: true, systemAlertWritten: true })));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert }));

// Shared-account isolation: the reconciliation service resolves each invoice's
// customer to an Eighty Chains org via storage.getOrganizationByStripeCustomerId.
// Only customers in state.acreosCustomers resolve (count as Eighty Chains revenue).
vi.mock("../../server/storage", () => ({
  storage: {
    getOrganizationByStripeCustomerId: vi.fn(async (id: string) =>
      state.acreosCustomers.has(id) ? { id: 1, name: "Eighty Chains Test Org" } : undefined,
    ),
  },
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  runReconciliation,
  ensureDefaultRules,
  LEDGER_AGGREGATION_KEY,
} from "../../server/services/reconciliation";

const PRIOR_STRIPE_KEY = process.env.STRIPE_SECRET_KEY;
const PRIOR_FLY_APP_NAME = process.env.FLY_APP_NAME;

function mtdPaidRule(overrides: Partial<any> = {}) {
  return {
    id: "rule-mtd-paid-1",
    sourceSystem: "stripe",
    entityType: "invoice",
    aggregationKey: "mtd_paid",
    toleranceDollars: "1.00",
    enabled: true,
    ...overrides,
  };
}

function ledgerRule(overrides: Partial<any> = {}) {
  return {
    id: "rule-ledger-1",
    sourceSystem: "stripe",
    entityType: "invoice",
    aggregationKey: LEDGER_AGGREGATION_KEY,
    toleranceDollars: "1.00",
    enabled: true,
    ...overrides,
  };
}

beforeEach(() => {
  state.rules = [];
  state.ledgerSumCents = 0;
  state.runInserts = [];
  state.ruleInserts = [];
  state.stripeInvoices = [];
  state.acreosCustomers = new Set();
  state.recognitionSumCents = 0;
  raiseAlert.mockClear();
  // Default: production app identity, so the pre-existing CRITICAL
  // expectations below keep their meaning (prod pages; staging does not).
  // Staging tests override this per-test.
  process.env.FLY_APP_NAME = "acreos";
  // Dummy test-only value; never logged or asserted on by content.
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy_for_unit_tests";
});

afterAll(() => {
  if (PRIOR_STRIPE_KEY === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = PRIOR_STRIPE_KEY;
  if (PRIOR_FLY_APP_NAME === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = PRIOR_FLY_APP_NAME;
});

describe("Stripe-truth vs financial_ledger reconciliation", () => {
  it("raises CRITICAL via the alert spine on beyond-tolerance divergence — even a small one", async () => {
    state.rules = [ledgerRule()];
    // Stripe truth: $49.00 collected from an Eighty Chains customer. Ledger: only
    // $46.50 landed (diff $2.50 — under the old $100 critical threshold, but
    // the ledger rule always pages).
    state.stripeInvoices = [{ id: "in_1", amount_paid: 4900, customer: "cus_acme" }];
    state.acreosCustomers = new Set(["cus_acme"]);
    state.ledgerSumCents = 4650;

    const results = await runReconciliation();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("divergent");
    expect(results[0].sourceTotal).toBe(49);
    expect(results[0].acreosTotal).toBe(46.5);
    expect(results[0].differenceDollars).toBeCloseTo(2.5, 6);

    // Run row persisted as divergent.
    expect(state.runInserts).toHaveLength(1);
    expect(state.runInserts[0].status).toBe("divergent");

    // CRITICAL through the 1D spine (critical pages the founder).
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const input = raiseAlert.mock.calls[0][0] as any;
    expect(input.severity).toBe("critical");
    expect(input.source).toBe("reconciliation");
    expect(input.domain).toBe("finance");
    expect(input.dedupeKey).toBe(`divergent:stripe:invoice:${LEDGER_AGGREGATION_KEY}`);
  });

  it("stays quiet when Stripe and the ledger agree within tolerance", async () => {
    state.rules = [ledgerRule()];
    state.stripeInvoices = [{ id: "in_1", amount_paid: 4900, customer: "cus_acme" }];
    state.acreosCustomers = new Set(["cus_acme"]);
    state.ledgerSumCents = 4900; // exact match — every posting landed

    const results = await runReconciliation();

    expect(results[0].status).toBe("ok");
    expect(state.runInserts[0].status).toBe("ok");
    expect(raiseAlert).not.toHaveBeenCalled();
  });

  it("records status=failing (no alert) when the Stripe credential is absent", async () => {
    delete process.env.STRIPE_SECRET_KEY;
    state.rules = [ledgerRule()];
    state.ledgerSumCents = 4900;

    const results = await runReconciliation();

    expect(results[0].status).toBe("failing");
    expect(raiseAlert).not.toHaveBeenCalled();
  });
});

describe("REC-DEF-1 follow-up (2026-12-03): fetcher honesty + staging report-only", () => {
  it("November signature: paid invoices, none attributable -> indeterminate, no page", async () => {
    // November 2026 fixture data (re-proven 2026-12-03): 2 paid invoices,
    // $98.00, neither customer's org mapping exists — the resolver
    // collapse. Recognition holds org 107's $99 row. The run must NOT
    // manufacture a divergence against the $0 resolved total.
    state.rules = [mtdPaidRule()];
    state.stripeInvoices = [
      { id: "in_nov_1", amount_paid: 4900, customer: "cus_org23" },
      { id: "in_nov_2", amount_paid: 4900, customer: "cus_org25" },
    ];
    state.acreosCustomers = new Set(); // nobody resolves
    state.recognitionSumCents = 9900;

    const results = await runReconciliation();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("indeterminate");
    expect(results[0].sourceTotal).toBe(0);
    expect(results[0].acreosTotal).toBe(99);
    expect(results[0].differenceDollars).toBeNull();
    expect(results[0].unresolvedCount).toBe(2);
    expect(results[0].unresolvedCents).toBe(9800);
    expect(results[0].errorMessage).toContain("INDETERMINATE");
    expect(state.runInserts).toHaveLength(1);
    expect(state.runInserts[0].status).toBe("indeterminate");
    expect(raiseAlert).not.toHaveBeenCalled();
  });

  it("December signature on staging: empty paid set, $198 recognition -> divergent row, warning only, no page", async () => {
    // December 2026 fixture data (re-proven 2026-12-03): 0 paid invoices
    // on the sandbox platform account, recognition $198 (org 107 + org 154
    // fixture tier-lifts). The divergence is real as a record but every
    // dollar is test money — staging must not page.
    process.env.FLY_APP_NAME = "acreos-staging";
    state.rules = [mtdPaidRule()];
    state.stripeInvoices = [];
    state.recognitionSumCents = 19800;

    const results = await runReconciliation();

    expect(results).toHaveLength(1);
    expect(results[0].status).toBe("divergent");
    expect(results[0].sourceTotal).toBe(0);
    expect(results[0].acreosTotal).toBe(198);
    expect(results[0].differenceDollars).toBeCloseTo(-198, 6);
    expect(state.runInserts).toHaveLength(1);
    expect(state.runInserts[0].status).toBe("divergent");
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const input = (raiseAlert.mock.calls as unknown as Array<[any]>)[0][0];
    expect(input.severity).toBe("warning");
    expect(input.pagePriority).toBeUndefined();
    expect(input.detail).toContain("report-only");
    expect(input.metadata.reportOnly).toBe(true);
  });

  it("December signature on production: same $198 divergence -> CRITICAL, pages exactly as before", async () => {
    process.env.FLY_APP_NAME = "acreos";
    state.rules = [mtdPaidRule()];
    state.stripeInvoices = [];
    state.recognitionSumCents = 19800;

    const results = await runReconciliation();

    expect(results[0].status).toBe("divergent");
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const input = (raiseAlert.mock.calls as unknown as Array<[any]>)[0][0];
    expect(input.severity).toBe("critical");
    expect(input.pagePriority).toBe("P1");
    expect(input.detail).not.toContain("report-only");
    expect(input.metadata.reportOnly).toBeUndefined();
  });

  it("ledger rule on staging: divergence stays divergent but never critical", async () => {
    // The Tier 2B always-critical rule is gated the same way: staging
    // records the divergence and raises a warning finding, no page.
    process.env.FLY_APP_NAME = "acreos-staging";
    state.rules = [ledgerRule()];
    state.stripeInvoices = [{ id: "in_1", amount_paid: 4900, customer: "cus_acme" }];
    state.acreosCustomers = new Set(["cus_acme"]);
    state.ledgerSumCents = 4650;

    const results = await runReconciliation();

    expect(results[0].status).toBe("divergent");
    expect(state.runInserts[0].status).toBe("divergent");
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const input = (raiseAlert.mock.calls as unknown as Array<[any]>)[0][0];
    expect(input.severity).toBe("warning");
    expect(input.pagePriority).toBeUndefined();
  });

  it("small mtd_paid divergence on production stays warning (the $100 threshold is untouched)", async () => {
    process.env.FLY_APP_NAME = "acreos";
    state.rules = [mtdPaidRule()];
    state.stripeInvoices = [{ id: "in_1", amount_paid: 4900, customer: "cus_acme" }];
    state.acreosCustomers = new Set(["cus_acme"]);
    state.recognitionSumCents = 4650; // diff $2.50, under the $100 critical threshold

    const results = await runReconciliation();

    expect(results[0].status).toBe("divergent");
    expect(raiseAlert).toHaveBeenCalledTimes(1);
    const input = (raiseAlert.mock.calls as unknown as Array<[any]>)[0][0];
    expect(input.severity).toBe("warning");
    expect(input.pagePriority).toBeUndefined();
  });
});

describe("ensureDefaultRules (activation)", () => {
  it("provisions both Stripe rules, including the money-spine rule", async () => {
    await ensureDefaultRules();
    const keys = state.ruleInserts.map((r) => r.aggregationKey).sort();
    expect(keys).toEqual(["mtd_paid", LEDGER_AGGREGATION_KEY].sort());
    for (const r of state.ruleInserts) {
      expect(r.sourceSystem).toBe("stripe");
      expect(r.enabled).toBe(true);
    }
  });
});
