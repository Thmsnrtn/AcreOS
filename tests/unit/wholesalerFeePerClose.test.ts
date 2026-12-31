/**
 * Fee per close: the average assignment fee over the deals that closed.
 *
 * Rewritten 2026-12-30 for the founder decision of that day: every fee
 * RangeMeridian shows is the one in the deal's LATEST signed assignment. It
 * replaces the 2026-12-08 rule this file pinned, which took the assignment
 * named when the sale was recorded, so the dashboard and Finance could show two
 * different fees for one deal. The dashboard now asks Finance's own function
 * (server/storage/assignmentFees.ts); which deals count and which assignment
 * wins are tested against a real database in assignmentFeesAreIncome.realdb.
 *
 * What stays from the first version: a close with no fee is left out of the
 * average, never counted as zero; an open deal's fee is not a close; and $0 is
 * a fact, not an absence.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => ({ queue: [] as unknown[][], fees: vi.fn() }));

function chain(rows: unknown[]) {
  const c = {
    from: () => c,
    where: () => c,
    groupBy: () => c,
    then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, bad),
  };
  return c;
}
vi.mock("../../server/db", () => ({
  db: {
    select: () => {
      const rows = H.queue.shift();
      if (rows === undefined) throw new Error("unexpected extra select");
      return chain(rows);
    },
  },
}));
vi.mock("../../server/storage/assignmentFees", () => ({ readAssignmentFees: H.fees }));
vi.mock("../../server/auth", () => ({ isAuthenticated: vi.fn() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { registerWholesalerDashboardRoutes } from "../../server/routes-wholesaler-dashboard";

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
async function call() {
  let handler: Handler | undefined;
  registerWholesalerDashboardRoutes({ get: (_p: string, ...fns: Handler[]) => { handler = fns[fns.length - 1]; } } as never);
  let body: Record<string, unknown> = {};
  const res = { status: () => res, json: (b: Record<string, unknown>) => { body = b; return res; } };
  await handler!({ organization: { id: 7, timezone: "America/Denver" }, organizationId: 7 }, res);
  return body;
}
const fee = (dealId: number, feeCents: number) => ({ dealId, feeCents, day: "2026-01-11" });
const answers = (earned: unknown[], pending: unknown[] = []) =>
  H.fees.mockResolvedValue({ earned, pending, otherHalves: new Set(), priceNotCounted: new Set() });

beforeEach(() => {
  H.fees.mockReset();
  // The route's own reads: closed deals, buyer count, buyer engagement, lead count, deals by status.
  H.queue = [[], [{ totalBuyers: 0 }], [], [{ leadsCount: 0 }], [{ status: "closed", count: 2 }]];
});

describe("GET /api/wholesaler/dashboard, fee per close", () => {
  it("asks Finance's function, for this organization and its own calendar", async () => {
    answers([fee(11, 1_200_000)]);
    await call();
    expect(H.fees).toHaveBeenCalledWith(7, "America/Denver");
  });

  it("averages the closed deals' fees; an open deal's signed fee is in the total and not in the closes", async () => {
    answers([fee(11, 1_200_000), fee(12, 600_000)], [{ dealId: 13, feeCents: 300_000 }]);
    const b = await call();
    expect(b.feePerCloseCents).toBe(900_000);
    expect(b.feePerCloseCount).toBe(2);
    expect(b.assignmentFeesCents).toBe(2_100_000);
    expect(b.avgAssignmentFeeCents).toBe(700_000);
    expect(b.signedAssignmentCount).toBe(3);
  });

  it("only open deals have a fee: a total, and no fee per close rather than $0", async () => {
    answers([], [{ dealId: 13, feeCents: 300_000 }]);
    const b = await call();
    expect(b.assignmentFeesCents).toBe(300_000);
    expect(b.feePerCloseCents).toBeNull();
    expect(b.feePerCloseCount).toBe(0);
  });

  it("a recorded $0 fee is a fact and counts; no fee anywhere is null, never 0", async () => {
    answers([fee(11, 0)]);
    const zero = await call();
    expect(zero.feePerCloseCents).toBe(0);
    expect(zero.feePerCloseCount).toBe(1);
    expect(zero.assignmentFeesCents).toBe(0);

    H.queue = [[], [{ totalBuyers: 0 }], [], [{ leadsCount: 0 }], []];
    answers([]);
    const none = await call();
    expect(none.feePerCloseCents).toBeNull();
    expect(none.assignmentFeesCents).toBeNull();
    expect(none.assignmentFeeSource).toBe("none");
  });
});
