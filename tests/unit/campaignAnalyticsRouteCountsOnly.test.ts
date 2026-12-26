/**
 * GET /api/campaigns/:id/analytics returns only counted engagement.
 *
 * Delivered, opened and clicked have no production writer (see
 * shared/outreach/campaignEngagement.ts and
 * campaignEngagementIsMeasuredOrAbsent.test.ts), so the route used to answer
 * `delivered: 0, opened: 0, clicked: 0` and a funnel with those stages at 0 —
 * even for a row that, as here, holds non-zero values in those columns. This
 * drives the real registered handler and asserts on what it serialises: the
 * unmeasured fields are absent (not 0), the funnel holds only counted stages,
 * and the response says what is not tracked.
 */
import { expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/middleware/idempotency", () => ({
  idempotencyMiddleware: (_q: unknown, _r: unknown, next: () => void) => next(),
}));

// A chainable query stub: every builder call returns itself; awaiting it gives `rows`.
function chain(rows: unknown[]) {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "groupBy", "innerJoin", "leftJoin", "orderBy", "limit"]) q[m] = () => q;
  q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, bad);
  return q;
}
const selects: unknown[][] = [];
vi.mock("../../server/storage", () => ({
  storage: {
    getCampaign: async () => ({
      id: 9,
      organizationId: 5,
      name: "Fall letters",
      type: "direct_mail",
      totalSent: 400,
      // Whatever the row holds here was never measured by anything.
      totalDelivered: 380,
      totalOpened: 120,
      totalClicked: 30,
      totalResponded: 8,
      spent: "1200",
    }),
  },
  db: {
    select: () => chain(selects.shift() ?? []),
  },
}));

// 2026-12-21: responses are the logged replies, not the campaign_responses count.
const reply = (leadId: number) => ({ leadId, at: "2026-10-02T15:00:00.000Z", channel: "text", content: "Call me" });
vi.mock("../../server/storage/campaignReplies", () => ({
  listLoggedReplies: async () => Array.from({ length: 8 }, (_, i) => reply(i + 1)),
  withLoggedReplies: async (_org: number, rows: unknown[]) => rows,
}));

it("serialises no delivered/opened/clicked figure and no such funnel stage", async () => {
  selects.push([{ status: "sent", count: 400 }], [{ count: 2 }]);
  const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
  const routes: Array<{ method: string; path: string; args: unknown[] }> = [];
  const app: Record<string, unknown> = {};
  for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
    app[m] = (p: string, ...args: unknown[]) => routes.push({ method: m, path: p, args });
  }
  registerCampaignRoutes(app as never);
  const r = routes.find((x) => x.method === "get" && x.path === "/api/campaigns/:id/analytics");
  expect(r).toBeDefined();
  const handler = r!.args[r!.args.length - 1] as (req: unknown, res: unknown) => Promise<unknown>;

  let body: Record<string, any> | undefined;
  const res = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: Record<string, any>) { body = b; return this; } };
  await handler({ params: { id: "9" }, organization: { id: 5 } }, res);

  expect(res.statusCode).toBe(200);
  expect(body).toBeDefined();
  for (const k of ["delivered", "opened", "clicked"]) expect(body!.metrics, k).not.toHaveProperty(k);
  expect(body!.metrics.sent).toBe(400);
  expect(body!.metrics.responsesCount).toBe(8);
  expect(body!.responses).toHaveLength(8);
  expect(body!.metrics.responseRate).toBe("2.00");
  expect(body!.funnel.map((f: { stage: string }) => f.stage)).toEqual(["Sent", "Responded", "Deal"]);
  expect(body!.notTracked).toMatch(/opens and clicks aren't tracked/);
  // The real delivery-event breakdown (a separate, written table) is untouched.
  expect(body!.deliveryBreakdown).toEqual({ sent: 400 });
});
