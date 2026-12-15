/**
 * Census slice 28 — the Dodd-Frank screen is computed only on facts of the
 * type it reads, and a fault is a 500.
 *
 * Measured on main 804abc17a before the change:
 *   - POST /api/dodd-frank/check checked that the required facts were
 *     PRESENT, then handed whatever was there to the checker. `hasDwelling:
 *     "false"` — a truthy string — was screened as dwelling-secured;
 *     `sellerType: "banana"` and `rateType: "weird"` fell through every
 *     exclusion; `interestRate: "abc"` produced findings reading "Rate of
 *     NaN%". Each was a 200: a compliance answer on facts nobody gave.
 *   - An optional exclusion element sent as the wrong type (e.g.
 *     `abilityToRepayDetermined: "yes"`) was silently read as unanswered.
 *   - The checker call sat in its own catch answering
 *     `Errors.badRequest(res, err.message)`: a fault was a 400 in its own
 *     words.
 *
 * Auth, org and the book are faked; the router and the checker are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-d28a";
const LEAK = new RegExp(`${SENTINEL}|Cannot read properties|NaN`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  checkerCalls: [] as unknown[],
  note: null as unknown,
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _res: unknown, next: () => void) => {
    req.organization = { id: 42 };
    next();
  },
}));
vi.mock("../../server/middleware/roleGuard", () => ({
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/storage", () => ({
  storage: { getNote: async () => h.note },
}));
vi.mock("../../server/services/notes/originationGate", () => ({
  resolveGateFacts: async () => ({
    facts: { sellerKey: "seller-1" },
    consummationDate: "2026-06-01",
    factsRecordId: 3,
  }),
}));
vi.mock("../../server/services/notes/sellerFinanceCounter", () => ({
  SELLER_KEY_LIMITATION: "limitation",
  countSellerFinance: async () => ({
    sellerKey: "seller-1",
    trackA: 2,
    trackBRolling: 1,
    trackBCalendarYear: 1,
    trackC: 2,
    unknownDwelling: 0,
    unknownDwellingCalendarYear: 0,
    legacyFlagged: 0,
    contributing: { trackA: [] },
  }),
}));
vi.mock("../../server/services/doddFrankChecker", async (orig) => {
  const real = await orig<typeof import("../../server/services/doddFrankChecker")>();
  return {
    ...real,
    checkDoddFrankCompliance: (input: Parameters<typeof real.checkDoddFrankCompliance>[0]) => {
      h.checkerCalls.push(input);
      if (h.fault) throw h.fault;
      return real.checkDoddFrankCompliance(input);
    },
  };
});

import router from "../../server/routes-dodd-frank";
import { checkDoddFrankCompliance as realCheck } from "../../server/services/doddFrankChecker";

const app = express();
app.use(express.json());
app.use("/api/dodd-frank", router);

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.checkerCalls = [];
  h.note = null;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const check = (body: unknown) => request(app).post("/api/dodd-frank/check").send(body as object);

/** Exactly what client/src/pages/dodd-frank-checker.tsx posts on first load. */
const PAGE_BODY = {
  sellerFinancedDealsLast12Months: 1,
  sellerType: "natural_person",
  hasDwelling: false,
  sellerConstructedDwelling: false,
  rateType: "fixed",
  interestRate: 0.08,
};

const DWELLING = {
  sellerFinancedDealsLast12Months: 2,
  sellerType: "entity",
  hasDwelling: true,
  sellerConstructedDwelling: false,
  rateType: "adjustable",
  interestRate: 0.09,
  firstRateAdjustmentMonths: 72,
  abilityToRepayDetermined: true,
  negativeAmortization: false,
  loanTermMonths: 120,
};

describe("a well-typed request is screened exactly as the checker screens it", () => {
  it("the page's own first-load body is a 200, land-only, hypothetical", async () => {
    const res = await check(PAGE_BODY);
    expect(res.status).toBe(200);
    expect(res.body.exemptionApplicable).toBe("non_dwelling_land");
    expect(res.body.countSource).toBe("hypothetical");
  });

  it.each([
    ["land-only", PAGE_BODY],
    ["a dwelling with every element answered", DWELLING],
    ["a dwelling with elements unanswered", { ...DWELLING, abilityToRepayDetermined: undefined, negativeAmortization: undefined }],
    ["a balloon", { ...DWELLING, rateType: "balloon_5yr_plus", balloonAfterMonths: 84, firstRateAdjustmentMonths: undefined }],
    // The balloon here comes ONLY from balloonAfterMonths, so dropping that
    // field on the way to the checker changes the answer.
    ["a seller who built the dwelling", { ...DWELLING, sellerConstructedDwelling: true }],
    ["a fixed-rate note with a balloon month", { ...DWELLING, rateType: "fixed", balloonAfterMonths: 84, firstRateAdjustmentMonths: undefined }],
  ])("%s: the route's answer equals the checker's on the same facts", async (_label, body) => {
    const res = await check(body);
    expect(res.status).toBe(200);
    const { countSource, ...rest } = res.body;
    expect(countSource).toBe("hypothetical");
    const direct = realCheck({
      ...body,
      sellerConstructedDwelling: body.sellerConstructedDwelling ?? false,
      loanTermMonths: (body as { loanTermMonths?: number }).loanTermMonths ?? 60,
    } as Parameters<typeof realCheck>[0]);
    expect(rest).toEqual(JSON.parse(JSON.stringify(direct)));
  });

  it("null for an optional element is 'not answered', the same as omitting it", async () => {
    const omitted = await check({ ...DWELLING, abilityToRepayDetermined: undefined });
    const nulled = await check({ ...DWELLING, abilityToRepayDetermined: null });
    expect(nulled.status).toBe(200);
    expect(nulled.body).toEqual(omitted.body);
    expect((h.checkerCalls[1] as { abilityToRepayDetermined?: unknown }).abilityToRepayDetermined).toBeUndefined();
  });
});

describe("a wrong-typed fact is refused before the screen runs", () => {
  it.each([
    ["hasDwelling as the string \"false\"", { hasDwelling: "false" }],
    ["an unknown seller type", { sellerType: "banana" }],
    ["an unknown rate type", { rateType: "weird" }],
    ["a non-number interest rate", { interestRate: "abc" }],
    ["a negative interest rate", { interestRate: -0.01 }],
    ["a string count", { sellerFinancedDealsLast12Months: "3" }],
    ["a negative count", { sellerFinancedDealsLast12Months: -1 }],
    ["a fractional count", { sellerFinancedDealsLast12Months: 1.5 }],
    ["ability-to-repay as \"yes\"", { abilityToRepayDetermined: "yes" }],
    ["negative amortization as 0", { negativeAmortization: 0 }],
    ["first adjustment as a string", { firstRateAdjustmentMonths: "72" }],
    ["a string loan term", { loanTermMonths: "60" }],
    ["constructed-dwelling as \"no\"", { sellerConstructedDwelling: "no" }],
  ])("%s is a 422 and the checker never runs", async (_label, patch) => {
    const res = await check({ ...DWELLING, ...patch });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("VALIDATION_FAILED");
    expect(h.checkerCalls).toHaveLength(0);
    expect(JSON.stringify(res.body)).not.toMatch(/Rate of/);
  });
});

describe("the existing refusals keep their words", () => {
  it("a missing required fact is the route's 400, unchanged", async () => {
    const { interestRate: _omit, ...body } = PAGE_BODY;
    const res = await check(body);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      "Required: sellerFinancedDealsLast12Months, sellerType, hasDwelling, rateType, interestRate",
    );
    expect(h.checkerCalls).toHaveLength(0);
  });

  it("the page's NaN count (sent as null) is the same 400", async () => {
    const res = await check({ ...PAGE_BODY, sellerFinancedDealsLast12Months: null });
    expect(res.status).toBe(400);
    expect(h.checkerCalls).toHaveLength(0);
  });

  it("a non-integer noteId is the route's 400, unchanged", async () => {
    const res = await check({ ...PAGE_BODY, noteId: "x" });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("noteId must be a positive integer note id");
  });
});

describe("the book path", () => {
  it("a note not in the org is a 404 and the checker never runs", async () => {
    const res = await check({ ...DWELLING, noteId: 5 });
    expect(res.status).toBe(404);
    expect(h.checkerCalls).toHaveLength(0);
  });

  it("the book count replaces the typed one, which is echoed typed", async () => {
    h.note = { id: 5 };
    const res = await check({ ...DWELLING, noteId: 5 });
    expect(res.status).toBe(200);
    expect(res.body.countSource).toBe("book");
    // track (a) = 2, this deal not yet counted → 3.
    expect(res.body.sellerFinancedDealsLast12Months).toBe(3);
    expect((h.checkerCalls[0] as { sellerFinancedDealsLast12Months: number }).sellerFinancedDealsLast12Months).toBe(3);
    expect(res.body.typedCountIgnored).toBe(2);
  });

  it("the book path still refuses a wrong-typed fact", async () => {
    h.note = { id: 5 };
    const res = await check({ ...DWELLING, noteId: 5, hasDwelling: "true" });
    expect(res.status).toBe(422);
    expect(h.checkerCalls).toHaveLength(0);
  });
});

describe("a fault is a 500", () => {
  it.each([
    ["an Error", () => new Error(`Cannot read properties of undefined ${SENTINEL}`)],
    ["a thrown string", () => `boom ${SENTINEL}`],
  ])("%s from the checker is a 500 that never quotes it", async (_label, make) => {
    h.fault = make();
    const res = await check(PAGE_BODY);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});
