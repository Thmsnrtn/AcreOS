/**
 * F1 (desk 7720622427): `POST /api/sms/send` draws the credit pool BEFORE it
 * calls sendOrgSMS. A send that came back with `success: false` was refunded,
 * but a send that THREW — sendOrgSMS opens with the consent read
 * (smsPurposeGate), outside any try — propagated to the route's catch with the
 * pool still charged for a text that never reached the carrier.
 *
 * Pinned here, through the real route with the pool and SMS service faked:
 *   - a throwing send refunds the draw, keyed on the SAME debit key the draw
 *     used, for the amount drawn;
 *   - a draw of zero (nothing taken from the pool) is not "refunded";
 *   - the result-refusal refund is unchanged and still happens exactly once;
 *   - a successful send refunds nothing.
 * The refund's own idempotency and cap (one refund key, never more than the
 * original) are refundPoolDebit's, covered by its own tests.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express, { type RequestHandler } from "express";
import request from "supertest";

const SVC = vi.hoisted(() => ({
  sms: {
    checkTwilioConfiguration: vi.fn(async () => ({ configured: false })),
    saveTwilioCredentials: vi.fn(async () => ({ success: true })),
    sendOrgSMS: vi.fn(async (): Promise<{ success: boolean; error?: string; messageId?: string }> => ({ success: true, messageId: "SM1" })),
    sendSMSToLead: vi.fn(async () => ({ success: true })),
    isSmsGateRefusal: vi.fn(() => false),
    handleIncomingSMS: vi.fn(),
  },
  pool: {
    poolDebit: vi.fn(async (_args: { externalEventId: string }) => ({ allowed: true, debitedCents: 5, remaining: 95, poolMonthly: 100 })),
    refundPoolDebit: vi.fn(async (_args: { originalEventId: string; amountCents: number }) => undefined),
    poolRefusalDetails: vi.fn(() => ({})),
  },
}));

const pass: RequestHandler = (_req, _res, next) => next();

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/auth", () => ({ isAuthenticated: pass }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: pass }));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: pass }));
vi.mock("../../server/middleware/featureGate", () => ({ requireLadderFlag: () => pass }));
vi.mock("../../server/utils/permissions", () => ({ requireAdminOrAbove: () => pass, requirePermission: () => pass }));
vi.mock("../../server/routes-ai-operations", () => ({ registerAIOperationsRoutes: () => undefined }));
vi.mock("../../server/services/leadQualification", () => ({}));
vi.mock("../../server/services/smsService", () => SVC.sms);
vi.mock("../../server/services/creditPool", () => SVC.pool);

const { registerMiscRoutes } = await import("../../server/routes-misc");

let app: express.Express;
beforeEach(async () => {
  vi.clearAllMocks();
  if (!app) {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: 20 }, user: { id: "u1" }, isFounder: false });
      next();
    });
    await registerMiscRoutes(app);
  }
});

const send = () => request(app).post("/api/sms/send").send({ to: "(555) 555-0100", message: "hi" });
const drawKey = () => SVC.pool.poolDebit.mock.calls[0][0].externalEventId;

describe("POST /api/sms/send returns the pool draw when the send never reached the carrier", () => {
  it("a send that THROWS refunds the draw, keyed on the draw's own key, for the amount drawn", async () => {
    SVC.sms.sendOrgSMS.mockRejectedValueOnce(new Error("consent read failed"));
    const res = await send();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(SVC.pool.refundPoolDebit).toHaveBeenCalledTimes(1);
    const refund = SVC.pool.refundPoolDebit.mock.calls[0][0];
    expect(refund).toMatchObject({ organizationId: 20, originalEventId: drawKey(), amountCents: 5 });
    expect(drawKey()).toMatch(/^sms:send:20:5555550100:\d+$/);
  });

  it("a throw after a draw of zero refunds nothing (nothing was taken)", async () => {
    SVC.pool.poolDebit.mockResolvedValueOnce({ allowed: true, debitedCents: 0, remaining: 100, poolMonthly: 100 });
    SVC.sms.sendOrgSMS.mockRejectedValueOnce(new Error("consent read failed"));
    await send();
    expect(SVC.pool.refundPoolDebit).not.toHaveBeenCalled();
  });

  it("a send REFUSED by its result is still refunded exactly once (unchanged)", async () => {
    SVC.sms.sendOrgSMS.mockResolvedValueOnce({ success: false, error: "Twilio not configured" });
    const res = await send();
    expect(res.status).toBe(400);
    expect(SVC.pool.refundPoolDebit).toHaveBeenCalledTimes(1);
    expect(SVC.pool.refundPoolDebit.mock.calls[0][0].originalEventId).toBe(drawKey());
  });

  it("a successful send refunds nothing", async () => {
    const res = await send();
    expect(res.status).toBe(200);
    expect(SVC.pool.refundPoolDebit).not.toHaveBeenCalled();
  });

  it("a pool refusal never reaches the send and refunds nothing", async () => {
    SVC.pool.poolDebit.mockResolvedValueOnce({ allowed: false, debitedCents: 0, remaining: 0, poolMonthly: 100 } as never);
    const res = await send();
    expect(res.status).toBe(429);
    expect(SVC.sms.sendOrgSMS).not.toHaveBeenCalled();
    expect(SVC.pool.refundPoolDebit).not.toHaveBeenCalled();
  });
});
