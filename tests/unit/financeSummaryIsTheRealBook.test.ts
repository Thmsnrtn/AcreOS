/**
 * Quality directive 2026-09-29 (money/demo truth) — the finance summary counts
 * what the customer earned, not the demonstration book, and names a fee as a
 * fee.
 *
 *  - "Try with sample data" seeds notes, payments and CLOSED deals; the
 *    portfolio summary counted them, so a demo workspace showed collected
 *    fees and a note portfolio no customer earned.
 *  - "Collected MTD" was the sum of closed deals' ACCEPTED AMOUNT — the
 *    contract price. A $60,000 contract read as a $60,000 assignment fee.
 *  - Unsold properties' LIST price counted as sale proceeds in the margin.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { contractAssignments, deals } from "@shared/schema";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const W = vi.hoisted(() => ({
  calls: [] as Array<{ fn: string; opts: unknown }>,
  deals: [] as unknown[],
  properties: [] as unknown[],
  assignments: [] as unknown[],
  lastWhere: null as unknown,
  failAssignments: false,
  failProperties: false,
}));

vi.mock("../../server/storage/wholeBookReads", () => ({
  readAllNotes: async (_o: number, opts?: unknown) => (W.calls.push({ fn: "notes", opts }), []),
  readAllPayments: async (_o: number, opts?: unknown) => (W.calls.push({ fn: "payments", opts }), []),
  readAllDeals: async (_o: number, opts?: unknown) => (W.calls.push({ fn: "deals", opts }), W.deals),
  readAllProperties: async (_o: number, opts?: unknown) => {
    W.calls.push({ fn: "properties", opts });
    if (W.failProperties) throw new Error("properties read failed");
    return W.properties;
  },
}));
// (2026-12-28) The fees come from the reader the profit reports share, which has its own connection.
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({
      from: (t: unknown) => ({
        where: async () => {
          if (t === contractAssignments && W.failAssignments) throw new Error("assignments read failed");
          return t === contractAssignments ? W.assignments : t === deals ? W.deals : [];
        },
      }),
    }),
  },
}));
vi.mock("../../server/storage", () => ({
  storage: {},
  calculateMonthlyPayment: () => 0,
  db: {
    select: () => ({
      from: (t: unknown) => ({
        where: async () => (t === contractAssignments ? [] : [{ c: 2 }]),
      }),
    }),
  },
}));

// (2026-12-21) Late is counted from the lender's calendar day, which reads the org's zone.
vi.mock("../../server/services/notes/lenderCalendarDay", () => ({
  lenderCalendarDay: async () => new Date("2026-12-21T00:00:00.000Z"),
}));

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function summaryHandler(): Promise<Handler> {
  const { registerFinanceRoutes } = await import("../../server/routes-finance");
  const routes: Array<{ path: string; args: unknown[] }> = [];
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (path: string, ...args: unknown[]) => routes.push({ path, args });
  }
  registerFinanceRoutes(app as never);
  const r = routes.find((x) => x.path === "/api/finance/portfolio-summary");
  if (!r) throw new Error("portfolio-summary not registered");
  return r.args[r.args.length - 1] as Handler;
}
async function run() {
  const res: { body?: Record<string, any>; statusCode: number; status: (c: number) => unknown; json: (b: any) => unknown } = {
    statusCode: 200,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  await (await summaryHandler())({ organization: { id: 5 }, user: { id: "u" } }, res);
  return res;
}

beforeEach(() => {
  W.calls = [];
  W.deals = [];
  W.properties = [];
  W.assignments = [];
  W.failAssignments = false;
  W.failProperties = false;
});

describe("the summary reads the real book", () => {
  // (2026-12-28) Fees leave the sample book out in assignmentFeesAreIncome.realdb.test.ts.
  it("every whole-book read it makes asks for the real book only, and it says what it left out", async () => {
    const r = await run();
    expect(W.calls.map((c) => c.fn).sort()).toEqual(["notes", "payments", "properties"]);
    for (const c of W.calls) expect(c.opts, c.fn).toEqual({ realOnly: true });
    expect(r.body?.sampleExcluded).toEqual({ notes: 2, deals: 2, properties: 2 });
  });

});

describe("a fee is a fee", () => {
  it("a closed $60,000 deal with a $5,000 recorded assignment fee is $5,000 of fees — not $60,000", async () => {
    W.deals = [{ id: 1, propertyId: 7, type: "acquisition", status: "closed", acceptedAmount: "60000", closingDate: new Date(), updatedAt: new Date() }];
    // The route asks for SIGNED rows only; two signed rows for one deal count once (the latest).
    W.assignments = [
      { id: 1, dealId: 1, feeCents: 300_000, createdAt: new Date() },
      { id: 2, dealId: 1, feeCents: 500_000, createdAt: new Date() },
    ];
    const r = await run();
    expect(r.body?.assignmentFees).toMatchObject({ mtdClosedFees: 5000, closedCount: 1, avgFeePerClose: 5000 });
    expect(r.body?.assignmentFees).not.toHaveProperty("mtdCollected");
  });

  it("a closed deal with no recorded assignment contributes no fee", async () => {
    W.deals = [{ id: 1, status: "closed", acceptedAmount: "60000", closingDate: new Date(), updatedAt: new Date() }];
    const r = await run();
    expect(r.body?.assignmentFees.mtdClosedFees).toBe(0);
  });
});

describe("an asking price is not a sale", () => {
  it("an unsold property's list price is neither margin nor realized net — it is flagged projected", async () => {
    W.properties = [{ id: 3, county: "Llano", state: "TX", purchasePrice: "10000", listPrice: "30000", soldPrice: null, status: "listed" }];
    const r = await run();
    // Nothing has SOLD, so there is no margin: null (the hero renders "—"),
    // not 0% — and certainly not the asking-price margin.
    expect(r.body?.projects.grossMarginPct).toBeNull();
    expect(r.body?.projects.netMtd).toBe(0);
    expect(r.body?.projects.top[0]).toMatchObject({ id: 3, net: 20000, projected: true });
  });
});

describe("a figure that does not exist is null, and a failed read is not zeros", () => {
  it("no closed deal: the average fee per close is null, never $0 (founder ratification 2026-12-08)", async () => {
    W.deals = [{ id: 1, status: "under_contract", closingDate: null, updatedAt: new Date() }];
    W.assignments = [{ id: 1, dealId: 1, feeCents: 400_000 }];
    const r = await run();
    expect(r.body?.assignmentFees).toEqual({ mtdClosedFees: 0, pendingCount: 1, pendingFees: 4000, avgFeePerClose: null, closedCount: 0 });
  });

  it("an assignments read that FAILS leaves the fees null — not a row of real-looking zeros", async () => {
    W.failAssignments = true;
    const r = await run();
    expect(r.statusCode).toBe(200);
    expect(r.body?.assignmentFees).toBeNull();
  });

  it("a properties read that FAILS leaves the project P&L null — not zeros", async () => {
    W.failProperties = true;
    const r = await run();
    expect(r.statusCode).toBe(200);
    expect(r.body?.projects).toBeNull();
  });

  it("something sold: the margin is the realized figure", async () => {
    W.properties = [{ id: 4, county: "Llano", state: "TX", purchasePrice: "10000", listPrice: "30000", soldPrice: "15000", soldDate: new Date(), status: "sold" }];
    const r = await run();
    expect(r.body?.projects.grossMarginPct).toBe(33.3);
    expect(r.body?.projects.salesWithoutPurchasePrice).toBe(0);
  });

  const sale = (id: number, purchasePrice: string | null, soldPrice = "15000", extra: object = {}) =>
    ({ id, county: "Llano", state: "TX", purchasePrice, listPrice: null, soldPrice, soldDate: new Date(), status: "sold", ...extra });

  it("a sale with no purchase price recorded is left out of net and margin, and counted as left out", async () => {
    W.properties = [sale(4, "10000"), sale(5, null, "90000"), sale(6, null, "80000", { soldDate: new Date("2020-01-05") })];
    const r = await run();
    expect(r.body?.projects).toMatchObject({ netMtd: 5000, grossMarginPct: 33.3, salesWithoutPurchasePrice: 2 });
  });

  it("a purchase price of a real $0 counts: inherited land is all gain", async () => {
    W.properties = [sale(4, "0")];
    const r = await run();
    expect(r.body?.projects).toMatchObject({ netMtd: 15000, grossMarginPct: 100, salesWithoutPurchasePrice: 0 });
  });

  it("this month's only sale has no purchase price: the net is not known, not $0", async () => {
    W.properties = [sale(5, null)];
    const r = await run();
    expect(r.body?.projects).toMatchObject({ netMtd: null, grossMarginPct: null, salesWithoutPurchasePrice: 1 });
    // One sold in an earlier month leaves this month's net a true $0.
    W.properties = [sale(5, null, "15000", { soldDate: new Date("2020-01-05") })];
    expect((await run()).body?.projects).toMatchObject({ netMtd: 0, salesWithoutPurchasePrice: 1 });
  });

  it("an unsold property with no purchase price shows no net at its asking price", async () => {
    W.properties = [sale(7, null, "", { soldPrice: null, soldDate: null, listPrice: "30000", status: "listed" })];
    expect((await run()).body?.projects).toMatchObject({ top: [], salesWithoutPurchasePrice: 0 });
  });
});

// Last: it swaps the whole-book mock for the real module.
describe("the predicate is in the SQL, not only the option", () => {
  it("realOnly adds the sample-lineage predicate to the query itself", async () => {
    vi.resetModules();
    vi.doUnmock("../../server/storage/wholeBookReads");
    let where: unknown = null;
    vi.doMock("../../server/db", () => ({
      db: {
        select: () => {
          const q: Record<string, unknown> = {};
          q.from = () => q;
          q.where = (w: unknown) => ((where = w), q);
          q.orderBy = () => q;
          q.limit = async () => [];
          return q;
        },
      },
    }));
    const wb = await import("../../server/storage/wholeBookReads");
    const render = () => {
      const q = new PgDialect().sqlToQuery(where as never);
      return { sql: q.sql, params: q.params };
    };
    for (const read of [wb.readAllNotes, wb.readAllDeals, wb.readAllPayments, wb.readAllProperties]) {
      await read(5, { realOnly: true });
      const withSample = render();
      expect(withSample.params).toContain("SAMPLE-%");
      await read(5);
      expect(render().params).not.toContain("SAMPLE-%");
    }
    vi.doUnmock("../../server/db");
  });
});
