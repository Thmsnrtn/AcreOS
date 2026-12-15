/**
 * Census slice 5 (tests/unit/caughtErrorText.baseline.json): six catches in
 * server/routes-epic-services.ts answered a throw with its own text as a 400.
 * Converting those catches alone would have left the larger defect: the five
 * calculators behind them never validated their bodies and mostly do not throw
 * on bad input — they compute through it. Measured before this change:
 *
 *   - 1031 status with no closing date: 200, null deadlines, alertLevel "green";
 *   - deal P&L with an empty body: 200, zero profit, zero ROI;
 *   - amortization with an unparseable first-payment date: 200, null due dates;
 *   - note payoff with a non-numeric rate: 400 whose text was the payoff
 *     engine's own assertion, naming an internal function.
 *
 * So this pins, per endpoint: malformed input is REFUSED (400 invalid_fields,
 * naming the field), never answered as a green status or a zero; a well-formed
 * body still computes; and a fault is a 500 carrying no host text. The share-
 * deal outer catch is pinned as a 500 (that endpoint shares nothing, whatever
 * it is sent). The calculators are the REAL services; a fault is injected by
 * wrapping them, never by replacing what they compute.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = 'SENTINEL-thrown-text relation "note_payments" at db.internal:5432';
const LEAK = /SENTINEL|note_payments|db\.internal|computePayoffQuote|annualRateBps/;

const FAULT = vi.hoisted(() => ({ on: false }));
const boom = () => {
  throw new Error(SENTINEL);
};

vi.mock("../../server/services/featureFlags", () => ({
  featureFlagService: { isEnabled: vi.fn(async () => true) },
  buildFlagContext: () => ({ isFounder: false, email: "operator@example.com" }),
}));
vi.mock("../../server/services/founder", () => ({ isFounderEmail: () => false }));
vi.mock("../../server/services/financialOSService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/financialOSService")>();
  const faultable = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => (FAULT.on ? boom() : fn(...a));
  return {
    ...real,
    calculateDealPnL: faultable(real.calculateDealPnL),
    generateAmortizationSchedule: faultable(real.generateAmortizationSchedule),
    calculateNotePayoff: faultable(real.calculateNotePayoff),
    computeExchange1031Status: faultable(real.computeExchange1031Status),
  };
});
vi.mock("../../server/services/sellerMotivationEngine", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/sellerMotivationEngine")>();
  return {
    ...real,
    computeSellerMotivationScore: (...a: Parameters<typeof real.computeSellerMotivationScore>) =>
      FAULT.on ? boom() : real.computeSellerMotivationScore(...a),
  };
});
vi.mock("../../server/services/investorNetworkService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/investorNetworkService")>();
  return {
    ...real,
    shareDealWithPartner: (...a: Parameters<typeof real.shareDealWithPartner>) =>
      FAULT.on ? Promise.reject(new Error(SENTINEL)) : real.shareDealWithPartner(...a),
  };
});

const { default: epicServicesRouter } = await import("../../server/routes-epic-services");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    Object.assign(req, { organization: { id: 1 }, user: { id: "u1", email: "operator@example.com" } });
    next();
  });
  a.use("/api", epicServicesRouter);
  return a;
}
const post = (path: string, body: unknown) => request(app()).post(path).send(body as object);
const issuePaths = (res: request.Response): string[] =>
  (res.body?.details?.issues ?? []).map((i: { path: string }) => i.path);

afterEach(() => {
  FAULT.on = false;
  vi.unstubAllEnvs();
});

const PAST = "2026-11-01";
const VALID = {
  "/api/seller-motivation/score": { isTaxDelinquent: true, taxDelinquentYears: 3, ownershipYears: 22 },
  "/api/financial/deal-pnl": {
    purchasePrice: 10000, closingCostsAtPurchase: 500, dueDiligenceCosts: 200, mailingCosts: 300, travelCosts: 0,
    holdingMonths: 6, annualTaxes: 400, insuranceCost: 0, lienPayoffs: 0,
    salePrice: 25000, closingCostsAtSale: 600, agentCommission: 0, marketingCosts: 150,
    loanAmount: 0, interestPaid: 0, isOwnerFinanced: false,
  },
  "/api/financial/note-amortization": { principal: 20000, annualInterestRate: 0.099, termMonths: 12, firstPaymentDate: "2027-01-01" },
  "/api/financial/note-payoff": { currentBalanceCents: 1500000, annualInterestRate: 0.09, lastPaymentDate: PAST, payoffDate: "2026-12-01" },
  "/api/financial/1031-status": { relinquishedClosingDate: PAST },
} as const;
type Path = keyof typeof VALID;
const ENTITY: Record<Path, string> = {
  "/api/seller-motivation/score": "seller-motivation",
  "/api/financial/deal-pnl": "deal P&L",
  "/api/financial/note-amortization": "amortization",
  "/api/financial/note-payoff": "payoff",
  "/api/financial/1031-status": "1031 exchange",
};

describe("each compute endpoint refuses malformed input instead of computing through it", () => {
  const CASES: Array<{ name: string; path: Path; body: unknown; field: string }> = [
    { name: "1031 with no closing date (was: 200, alertLevel green, null deadlines)", path: "/api/financial/1031-status", body: {}, field: "relinquishedClosingDate" },
    { name: "1031 with an unparseable closing date", path: "/api/financial/1031-status", body: { relinquishedClosingDate: "soon" }, field: "relinquishedClosingDate" },
    { name: "1031 with identified properties that are not records", path: "/api/financial/1031-status", body: { relinquishedClosingDate: PAST, identifiedProperties: "abc" }, field: "identifiedProperties" },
    { name: "deal P&L with an empty body (was: 200, zero profit, zero ROI)", path: "/api/financial/deal-pnl", body: {}, field: "purchasePrice" },
    { name: "deal P&L with an omitted cost (an omitted cost is not a zero cost)", path: "/api/financial/deal-pnl", body: { ...VALID["/api/financial/deal-pnl"], mailingCosts: undefined }, field: "mailingCosts" },
    { name: "owner-financed deal P&L without its terms", path: "/api/financial/deal-pnl", body: { ...VALID["/api/financial/deal-pnl"], isOwnerFinanced: true }, field: "monthlyPayment" },
    { name: "amortization with an unparseable first-payment date (was: 200, null due dates)", path: "/api/financial/note-amortization", body: { ...VALID["/api/financial/note-amortization"], firstPaymentDate: "x" }, field: "firstPaymentDate" },
    { name: "amortization with a percentage where a fraction belongs", path: "/api/financial/note-amortization", body: { ...VALID["/api/financial/note-amortization"], annualInterestRate: 9.9 }, field: "annualInterestRate" },
    { name: "amortization with an unbounded term", path: "/api/financial/note-amortization", body: { ...VALID["/api/financial/note-amortization"], termMonths: 1e9 }, field: "termMonths" },
    { name: "amortization with numbers sent as strings", path: "/api/financial/note-amortization", body: { ...VALID["/api/financial/note-amortization"], principal: "20000" }, field: "principal" },
    { name: "payoff with a non-numeric rate (was: the payoff engine's own assertion text)", path: "/api/financial/note-payoff", body: { ...VALID["/api/financial/note-payoff"], annualInterestRate: "abc" }, field: "annualInterestRate" },
    { name: "payoff dated before the date interest was paid through", path: "/api/financial/note-payoff", body: { ...VALID["/api/financial/note-payoff"], payoffDate: "2026-10-01" }, field: "payoffDate" },
    { name: "payoff with an unparseable payoff date", path: "/api/financial/note-payoff", body: { ...VALID["/api/financial/note-payoff"], payoffDate: "later" }, field: "payoffDate" },
    { name: "seller score from no signals at all", path: "/api/seller-motivation/score", body: {}, field: "" },
    { name: "seller score with a field the engine does not take", path: "/api/seller-motivation/score", body: { isTaxDelinquent: true, assessedValu: 5000 }, field: "" },
    { name: "seller score with a signal of the wrong type", path: "/api/seller-motivation/score", body: { isTaxDelinquent: "yes" }, field: "isTaxDelinquent" },
  ];

  for (const c of CASES) {
    it(c.name, async () => {
      const res = await post(c.path, c.body);
      expect(res.status).toBe(400);
      expect(res.body.details.reason).toBe("invalid_fields");
      expect(res.body.message).toBe(`Some of the ${ENTITY[c.path]} fields are missing or invalid.`);
      if (c.field) expect(issuePaths(res)).toContain(c.field);
      else expect(issuePaths(res).length).toBeGreaterThan(0);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });
  }

  it("a payoff balance in fractional cents is refused by the existing DEFECT-0100 check, not the engine's assertion", async () => {
    const res = await post("/api/financial/note-payoff", { ...VALID["/api/financial/note-payoff"], currentBalanceCents: 100.5 });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/^currentBalanceCents \(or currentBalance\) is required/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("a well-formed body still computes", () => {
  it("1031: real deadlines, not nulls", async () => {
    const res = await post("/api/financial/1031-status", VALID["/api/financial/1031-status"]);
    expect(res.status).toBe(200);
    expect(res.body.identificationDeadline).toMatch(/^2026-12-16/);
    expect(res.body.exchangeDeadline).toMatch(/^2027-04-30/);
  });

  it("deal P&L: the profit the inputs imply", async () => {
    const res = await post("/api/financial/deal-pnl", VALID["/api/financial/deal-pnl"]);
    expect(res.status).toBe(200);
    expect(Number.isFinite(res.body.netProfit)).toBe(true);
    expect(res.body.netProfit).toBeGreaterThan(0);
    expect(res.body.netProfit).toBeLessThan(15000);
  });

  it("amortization: one row per month, every row dated", async () => {
    const res = await post("/api/financial/note-amortization", VALID["/api/financial/note-amortization"]);
    expect(res.status).toBe(200);
    expect(res.body.paymentCount).toBe(12);
    expect(res.body.schedule.every((r: { dueDate: unknown }) => typeof r.dueDate === "string")).toBe(true);
  });

  it("payoff: balance plus 30 days of interest", async () => {
    const res = await post("/api/financial/note-payoff", VALID["/api/financial/note-payoff"]);
    expect(res.status).toBe(200);
    expect(res.body.principalBalance).toBe(15000);
    expect(res.body.accruedInterest).toBeGreaterThan(0);
  });

  it("seller score: a score from the signals given", async () => {
    const res = await post("/api/seller-motivation/score", VALID["/api/seller-motivation/score"]);
    expect(res.status).toBe(200);
    expect(typeof res.body.score).toBe("number");
  });
});

describe("a fault inside a calculator is a 500 carrying no host text", () => {
  for (const path of Object.keys(VALID) as Path[]) {
    it(path, async () => {
      vi.stubEnv("NODE_ENV", "production");
      FAULT.on = true;
      const res = await post(path, VALID[path]);
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });
  }

  it("share-deal: a fault other than the honest refusal is a 500, not a 400 echoing it", async () => {
    vi.stubEnv("NODE_ENV", "production");
    FAULT.on = true;
    const res = await post("/api/investor-network/share-deal", { toOrganizationId: 2, dealSummary: {} });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("share-deal: the honest refusal is still a 501", async () => {
    const res = await post("/api/investor-network/share-deal", { toOrganizationId: 2, dealSummary: {} });
    expect(res.status).toBe(501);
  });
});
