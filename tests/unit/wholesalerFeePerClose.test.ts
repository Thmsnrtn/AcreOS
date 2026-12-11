/**
 * Fee per close — average assignment fee per closed deal (founder ruling
 * 2026-12-08, wholesale (e)).
 *
 * THE RULE: one fee per close. The fee that counts is the DISPOSITION-
 * NAMED fee — the one signed assignment the operator named as the one the
 * deal closed on, whose fee the disposition outcome recorded. Where no
 * disposition is recorded for the close, the LATEST signed assignment on
 * the deal counts (highest id, the finance hero's convention). A close
 * with neither contributes nothing — it is excluded from the average,
 * never counted as zero (founder call B-6: zero and none are different
 * facts). A double-close outcome records a SPREAD under the same actual
 * id; a spread is not an assignment fee and never counts.
 *
 * The helper legs run the real pure computation in
 * server/services/wholesale/feePerClose.ts. The route legs run the real
 * GET /api/wholesaler/dashboard handler against a stubbed db that answers
 * selects in call order (the wholesalerDashboardProvenance pattern), plus
 * source pins that every read feeding the figure is org-scoped.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  computeFeePerClose,
  type OutcomeForFee,
} from "../../server/services/wholesale/feePerClose";

// ── The pure computation ────────────────────────────────────────────────

const outcome = (over: Partial<OutcomeForFee>): OutcomeForFee => ({
  id: 1,
  subjectId: 21,
  kind: "sold",
  summary: "Exit: assigned on 2026-01-11, 10 days after the decision. Realised fee $9,000.",
  actuals: [
    { id: "assignment_fee", value: 900_000 },
    { id: "profit", value: 900_000 },
  ],
  observedAt: "2026-01-11T00:00:00.000Z",
  ...over,
});

describe("the disposition-named branch, through computeFeePerClose", () => {
  const deal = { id: 11, propertyId: 21, closingDate: "2026-01-11" };

  it("an outcome observed on a different day names another close — this close falls back to latest signed", () => {
    const r = computeFeePerClose(
      [{ ...deal, closingDate: "2026-03-01" }],
      [{ id: 9, dealId: 11, assignmentFeeCents: 1_200_000 }],
      [outcome({})],
    );
    expect(r.feePerCloseCents).toBe(1_200_000);
  });

  it("with no closing date on the deal, the property's latest assignment-exit outcome names the fee", () => {
    const older = outcome({ id: 1, observedAt: "2026-01-11T00:00:00.000Z" });
    const newer = outcome({
      id: 2,
      observedAt: "2026-02-01T00:00:00.000Z",
      summary: "Exit: assigned on 2026-02-01, 5 days after the decision. Realised fee $7,500.",
      actuals: [{ id: "assignment_fee", value: 750_000 }],
    });
    const r = computeFeePerClose([{ ...deal, closingDate: null }], [], [older, newer]);
    expect(r.feePerCloseCents).toBe(750_000);
  });

  it("a double-close outcome records a spread, not an assignment fee — the close falls back, and alone it counts nothing", () => {
    const dc = outcome({
      summary: "Exit: double-closed, net of the funder's fee on 2026-01-11, 10 days after the decision. Realised fee $20,000.",
      actuals: [{ id: "assignment_fee", value: 2_000_000 }],
    });
    const withSigned = computeFeePerClose(
      [deal],
      [{ id: 9, dealId: 11, assignmentFeeCents: 1_200_000 }],
      [dc],
    );
    expect(withSigned.feePerCloseCents).toBe(1_200_000);
    const alone = computeFeePerClose([deal], [], [dc]);
    expect(alone.feePerCloseCents).toBeNull();
    expect(alone.feePerCloseCount).toBe(0);
  });

  it("a walked-away outcome (kind 'abandoned') names no fee", () => {
    const walked = outcome({
      kind: "abandoned",
      summary: "Exit: walked away on 2026-01-11, 10 days after the decision. No fee realised; any earnest money lost is not recorded here.",
      actuals: [
        { id: "assignment_fee", value: 0 },
        { id: "profit", value: null },
      ],
    });
    const r = computeFeePerClose([deal], [], [walked]);
    expect(r.feePerCloseCents).toBeNull();
  });

  it("another property's outcome is not this deal's disposition; a deal with no property borrows nothing", () => {
    const foreign = computeFeePerClose([deal], [], [outcome({ subjectId: 99 })]);
    expect(foreign.feePerCloseCents).toBeNull();
    const noProperty = computeFeePerClose([{ ...deal, propertyId: null }], [], [outcome({})]);
    expect(noProperty.feePerCloseCents).toBeNull();
  });

  it("an outcome whose fee was not measured (null actual) names nothing", () => {
    const unmeasured = outcome({ actuals: [{ id: "assignment_fee", value: null }] });
    const r = computeFeePerClose([deal], [], [unmeasured]);
    expect(r.feePerCloseCents).toBeNull();
  });

  it("the fallback's latest signed assignment is the highest id on the deal, and only that deal's rows count", () => {
    const r = computeFeePerClose(
      [deal],
      [
        { id: 5, dealId: 11, assignmentFeeCents: 900_000 },
        { id: 9, dealId: 11, assignmentFeeCents: 1_200_000 },
        { id: 7, dealId: 11, assignmentFeeCents: 500_000 },
        { id: 40, dealId: 99, assignmentFeeCents: 8_800_000 },
      ],
      [],
    );
    expect(r.feePerCloseCents).toBe(1_200_000);
  });
});

describe("computeFeePerClose", () => {
  it("multi-signed deal: the disposition-named fee counts, not the latest signed", () => {
    const r = computeFeePerClose(
      [{ id: 11, propertyId: 21, closingDate: "2026-01-11" }],
      [
        { id: 5, dealId: 11, assignmentFeeCents: 900_000 },
        { id: 9, dealId: 11, assignmentFeeCents: 1_200_000 },
      ],
      [outcome({})],
    );
    expect(r.feePerCloseCount).toBe(1);
    expect(r.feePerCloseCents).toBe(900_000);
  });

  it("no disposition recorded → the latest signed assignment per deal; the average is over closes that have a fee", () => {
    const r = computeFeePerClose(
      [
        { id: 11, propertyId: 21, closingDate: "2026-01-11" },
        { id: 12, propertyId: 22, closingDate: "2026-02-01" },
        { id: 13, propertyId: 23, closingDate: "2026-02-15" }, // no fee anywhere
      ],
      [
        { id: 5, dealId: 11, assignmentFeeCents: 900_000 },
        { id: 9, dealId: 11, assignmentFeeCents: 1_200_000 },
        { id: 12, dealId: 12, assignmentFeeCents: 600_000 },
        { id: 20, dealId: 99, assignmentFeeCents: 9_900_000 }, // not a closed deal here
      ],
      [],
    );
    expect(r.feePerCloseCount).toBe(2);
    expect(r.totalCountedFeesCents).toBe(1_800_000);
    expect(r.feePerCloseCents).toBe(900_000);
  });

  it("a recorded $0 fee is a fact and counts; no countable fee anywhere → null, never 0", () => {
    const zero = computeFeePerClose(
      [{ id: 11, propertyId: 21, closingDate: "2026-01-11" }],
      [{ id: 5, dealId: 11, assignmentFeeCents: 0 }],
      [],
    );
    expect(zero.feePerCloseCount).toBe(1);
    expect(zero.feePerCloseCents).toBe(0);

    const none = computeFeePerClose(
      [{ id: 11, propertyId: 21, closingDate: "2026-01-11" }],
      [],
      [],
    );
    expect(none.feePerCloseCount).toBe(0);
    expect(none.feePerCloseCents).toBeNull();

    const empty = computeFeePerClose([], [], []);
    expect(empty.feePerCloseCount).toBe(0);
    expect(empty.feePerCloseCents).toBeNull();
  });
});

// ── The route ───────────────────────────────────────────────────────────

let queue: unknown[][] = [];

function chain(rows: unknown[]) {
  const c: any = {
    from: () => c,
    where: () => c,
    groupBy: () => c,
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(ok, bad),
  };
  return c;
}

vi.mock("../../server/db", () => ({
  db: {
    select: () => {
      const rows = queue.shift();
      if (rows === undefined) throw new Error("unexpected extra select");
      return chain(rows);
    },
  },
}));
vi.mock("../../server/auth", () => ({ isAuthenticated: vi.fn() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { registerWholesalerDashboardRoutes } from "../../server/routes-wholesaler-dashboard";

function handler() {
  let h: any;
  registerWholesalerDashboardRoutes({
    get: (_p: string, ...fns: any[]) => {
      h = fns[fns.length - 1];
    },
  } as any);
  return h;
}

async function call() {
  const res: any = { body: undefined, status: vi.fn(() => res), json: (b: unknown) => ((res.body = b), res) };
  await handler()({ organization: { id: 7 }, organizationId: 7 }, res);
  return res.body as Record<string, any>;
}

const closedDeal = (over: Record<string, unknown>) => ({
  id: 11,
  propertyId: 21,
  offerDate: "2026-01-01",
  closingDate: "2026-01-11",
  analysisResults: {},
  acceptedAmount: 100000,
  ...over,
});
// select order in the route: closedDeals, assignments agg, buyer count,
// buyer engagement, lead count, deal counts by status, then the two
// fee-per-close reads (signed rows, outcome rows).
const middle = (closedN: number) => [
  [{ totalBuyers: 0 }],
  [],
  [{ leadsCount: 0 }],
  [{ status: "closed", count: closedN }],
];

beforeEach(() => {
  queue = [];
});

describe("GET /api/wholesaler/dashboard — fee per close", () => {
  it("multi-signed deal with a disposition: the named fee is the fee per close", async () => {
    queue = [
      [closedDeal({})],
      [{ total: "2100000", cnt: 2 }],
      ...middle(1),
      [
        { id: 5, dealId: 11, assignmentFeeCents: 900_000 },
        { id: 9, dealId: 11, assignmentFeeCents: 1_200_000 },
      ],
      [outcome({})],
    ];
    const b = await call();
    expect(b.feePerCloseCents).toBe(900_000);
    expect(b.feePerCloseCount).toBe(1);
    // the pre-existing fields keep their own rules, untouched
    expect(b.assignmentFeesCents).toBe(2_100_000);
    expect(b.avgAssignmentFeeCents).toBe(1_050_000);
  });

  it("no disposition: latest signed per closed deal; an open deal's signed fee never counts", async () => {
    queue = [
      [closedDeal({}), closedDeal({ id: 12, propertyId: 22, closingDate: "2026-02-01" })],
      [{ total: "1800000", cnt: 2 }],
      ...middle(2),
      [
        { id: 9, dealId: 11, assignmentFeeCents: 1_200_000 },
        { id: 12, dealId: 12, assignmentFeeCents: 600_000 },
        { id: 30, dealId: 99, assignmentFeeCents: 9_900_000 },
      ],
      [],
    ];
    const b = await call();
    expect(b.feePerCloseCount).toBe(2);
    expect(b.feePerCloseCents).toBe(900_000);
  });

  it("empty states: no closes, and a close with no fee anywhere — null, never 0", async () => {
    queue = [[], [{ total: "0", cnt: 0 }], ...middle(0), [], []];
    const b = await call();
    expect(b.feePerCloseCents).toBeNull();
    expect(b.feePerCloseCount).toBe(0);

    queue = [[closedDeal({})], [{ total: "0", cnt: 0 }], ...middle(1), [], []];
    const b2 = await call();
    expect(b2.feePerCloseCents).toBeNull();
    expect(b2.feePerCloseCount).toBe(0);
  });

  it("org isolation: both fee-per-close reads are org-scoped at the query", () => {
    const src = readFileSync(resolve(process.cwd(), "server/routes-wholesaler-dashboard.ts"), "utf8");
    const block = src.slice(src.indexOf("// Fee per close"), src.indexOf("const hasData"));
    expect(block).toContain("eq(caTable.organizationId, orgId)");
    expect(block).toContain("eq(ocTable.organizationId, orgId)");
    expect(block).toContain('eq(caTable.status, "signed")');
    expect(block).toContain('eq(ocTable.subjectType, "property")');
  });
});
