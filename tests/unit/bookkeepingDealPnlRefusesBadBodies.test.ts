/**
 * Census slice 31 — `POST /api/bookkeeping/deal-pnl` refuses a body it cannot
 * compute from, instead of computing through it.
 *
 * `calculateDealPnL` does not validate. Measured against main before this
 * change, on this door:
 *   - `purchasePrice: "abc"` → 200, the text read as zero: on a 140,000 sale the
 *     whole price came back as `netProfit`, with ROI and cash-on-cash zeroed;
 *   - an unparseable date → 200 with `holdingDays: null` (NaN) labelled
 *     "ordinary_income";
 *   - `dealType: "pirate"` → 200, echoed as the deal type;
 *   - `expenses: 5` → a TypeError whose own text became the 400.
 *
 * The sibling door, `POST /api/financial/deal-pnl`, refuses such bodies with
 * 400 `invalid_fields` (census slice 5). This door now answers the same way.
 * The calculator itself is the REAL one; only a fault is injected, by a
 * sentinel purchase price, so the 500 path can be reached.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const FAULT_PRICE = 424242;
const SENTINEL = "deal_pnl_fault_sentinel_31";

vi.mock("../../server/services/bookkeeping", async (orig) => {
  const real = await orig<typeof import("../../server/services/bookkeeping")>();
  return {
    ...real,
    calculateDealPnL: (...args: Parameters<typeof real.calculateDealPnL>) => {
      if (args[0] === FAULT_PRICE) throw new Error(`Failed: ${SENTINEL}`);
      return real.calculateDealPnL(...args);
    },
  };
});

let app: express.Express;
const prevEnv = process.env.NODE_ENV;

beforeAll(async () => {
  process.env.NODE_ENV = "production";
  const router = (await import("../../server/routes-bookkeeping")).default;
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: 7 };
    next();
  });
  app.use("/api/bookkeeping", router);
});
afterAll(() => {
  process.env.NODE_ENV = prevEnv;
});

const GOOD = {
  purchasePrice: 100000,
  sellingPrice: 140000,
  expenses: [
    { category: "title", description: "title search", amount: 800, date: "2024-01-05" },
    { category: "marketing", amount: 1200 },
  ],
  purchaseDate: "2024-01-01",
  saleDate: "2025-03-01",
  dealType: "flip",
};
const post = (body: unknown) => request(app).post("/api/bookkeeping/deal-pnl").send(body as object);

function expectFieldRefusal(res: request.Response, field: string) {
  expect(res.status).toBe(400);
  expect(res.body.details?.reason).toBe("invalid_fields");
  const paths = (res.body.details?.issues ?? []).map((i: { path: string }) => i.path);
  expect(paths.some((p: string) => p === field || p.startsWith(`${field}.`))).toBe(true);
}

describe("POST /api/bookkeeping/deal-pnl", () => {
  it("a well-formed deal is computed by the real calculator", async () => {
    const res = await post(GOOD);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      purchasePrice: 100000,
      sellingPrice: 140000,
      totalCosts: 2000,
      grossProfit: 40000,
      netProfit: 38000,
      dealType: "flip",
      taxTreatment: "capital_gain_long",
    });
    expect(res.body.holdingDays).toBe(425);
    // The expenses are echoed by category and amount as given.
    expect(res.body.expenses[1]).toMatchObject({ category: "marketing", amount: 1200 });
  });

  it("seller_finance is computed as an installment sale (the deal type is read, not defaulted)", async () => {
    const res = await post({ ...GOOD, dealType: "seller_finance", downPaymentReceived: 10000 });
    expect(res.status).toBe(200);
    expect(res.body.taxTreatment).toBe("installment_sale");
    expect(res.body.downPaymentReceived).toBe(10000);
  });

  it.each([
    ["a price sent as text", { purchasePrice: "abc" }, "purchasePrice"],
    ["a negative selling price", { sellingPrice: -1 }, "sellingPrice"],
    ["an unparseable purchase date", { purchaseDate: "not a date" }, "purchaseDate"],
    ["an unknown deal type", { dealType: "pirate" }, "dealType"],
    ["expenses that are not a list", { expenses: 5 }, "expenses"],
    ["an expense amount sent as text", { expenses: [{ category: "title", amount: "lots" }] }, "expenses"],
    ["an unknown expense category", { expenses: [{ category: "yacht", amount: 1 }] }, "expenses"],
    ["a sale before the purchase", { saleDate: "2023-01-01" }, "saleDate"],
    ["a text down payment", { downPaymentReceived: "10k" }, "downPaymentReceived"],
  ] as const)("%s is a 400 naming the field, never a computed P&L", async (_label, patch, field) => {
    const res = await post({ ...GOOD, ...patch });
    expectFieldRefusal(res, field);
    expect(res.body.netProfit).toBeUndefined();
  });

  it.each([
    ["dealType", "dealType"],
    ["expenses", "expenses"],
    ["saleDate", "saleDate"],
    ["purchasePrice", "purchasePrice"],
  ] as const)("an omitted %s is refused, not defaulted", async (key, field) => {
    const body: Record<string, unknown> = { ...GOOD };
    delete body[key];
    const res = await post(body);
    expectFieldRefusal(res, field);
  });

  it("a fault in the calculation is a logged 500 that never quotes it", async () => {
    const res = await post({ ...GOOD, purchasePrice: FAULT_PRICE });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
  });
});
