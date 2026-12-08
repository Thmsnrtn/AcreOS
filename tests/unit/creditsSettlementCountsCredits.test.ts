/**
 * The founder's credits-to-settle item counts CREDITS (risk-money audit M14,
 * #1099).
 *
 * An org's credit balance is a count of credits, 1.5¢ each at the pack price.
 * The item raised after a guarantee refund printed it as dollars
 * (`balance / 100`), so a $10 pack — 666 credits — read as "$6.66", and the
 * founder would settle the wrong amount.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ balance: "666" as string | null, alerts: [] as Array<{ title: string; message: string }> }));

vi.mock("../../server/storage", () => ({ storage: { getOrganization: async () => ({ id: 7, creditBalance: h.balance }) } }));
vi.mock("../../server/services/refunds/refundAlerts", () => ({
  raiseRefundPipelineAlert: async (a: { title: string; message: string }) => {
    h.alerts.push(a);
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { queueCreditsSettlementForFounder } from "../../server/services/refunds/creditsSettlementHook";

const ctx = { organizationId: 7, organizationName: "Mesa Land", refundRequestId: 31 };

beforeEach(() => {
  h.alerts = [];
});

describe("M14: credits are counted as credits", () => {
  it("a $10 pack's 666 credits reads as 666 credits (at most $9.99), never $6.66", async () => {
    h.balance = "666";
    expect(await queueCreditsSettlementForFounder(ctx)).toEqual({ state: "queued_for_founder", balanceCredits: 666 });
    expect(h.alerts).toHaveLength(1);
    const [a] = h.alerts;
    expect(a.title).toBe("Credits to settle: 666 credits (refund request #31)");
    expect(a.message).toContain("still holds 666 credits ($9.99 at the 1.5¢ pack price if every one was bought");
    expect(`${a.title} ${a.message}`).not.toContain("$6.66");
  });

  it("no balance raises nothing", async () => {
    h.balance = "0";
    expect(await queueCreditsSettlementForFounder(ctx)).toEqual({ state: "none", balanceCredits: 0 });
    expect(h.alerts).toHaveLength(0);
  });
});
