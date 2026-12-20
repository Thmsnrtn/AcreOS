/**
 * Founder decision 2026-12-20: a support credit returns only what a failed
 * platform action cost — never a flat goodwill gesture the support pass
 * chooses.
 *
 * supportBrain's `issue_courtesy_credit` playbook step used to add up to 200¢
 * of credits on the model's own judgment, tied to no charge (a price decision
 * made by a model, and farmable one case at a time: fraud lens FRAUD-010).
 * Failed actions the platform detects are already refunded where they fail
 * (paxTurnFunding, routes-campaigns, creditPool), and the ledger records no
 * "failed but unrefunded" charge this step could point at. So the step now
 * adds nothing, records the refusal, and fails — and a failed playbook step
 * hands the case to a person through the playbook's failure path.
 *
 * Driven through the brain's real executeAction with only I/O stubbed, so
 * the assertions are about what the step DOES, whatever params a playbook
 * row passes it (a large maxCents included).
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";

const H = vi.hoisted(() => ({
  addCredits: vi.fn(async () => ({ id: 1 })),
  getBalance: vi.fn(async () => 0),
  createSupportAction: vi.fn(async (a: unknown) => a),
}));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({ storage: { createSupportAction: H.createSupportAction } }));
vi.mock("../../server/services/credits", () => ({
  creditService: { getBalance: H.getBalance, addCredits: H.addCredits },
}));
vi.mock("openai", () => ({ default: class {} }));

const { supportBrainService } = await import("../../server/services/supportBrain");
type BrainResult = { success: boolean; message: string; data?: Record<string, unknown> };
const brainAction = (actionType: string, params: Record<string, unknown> = {}) =>
  (supportBrainService as unknown as {
    executeAction: (t: string, p: Record<string, unknown>, org: number, caseId: number) => Promise<BrainResult>;
  }).executeAction(actionType, params, 7, 41);

describe("a support credit is never a goodwill gesture", () => {
  beforeEach(() => {
    H.addCredits.mockClear();
    H.createSupportAction.mockClear();
  });

  for (const params of [{}, { maxCents: 200 }, { maxCents: 500 }, { maxCents: 100_000 }]) {
    it(`issue_courtesy_credit adds no credits (params ${JSON.stringify(params)})`, async () => {
      const r = await brainAction("issue_courtesy_credit", params);
      expect(H.addCredits).not.toHaveBeenCalled();
      expect(r.success).toBe(false);
      expect(r.data?.amount).toBe(0);
      expect(r.message).not.toMatch(/Added \$/);
      expect(r.message).toMatch(/No credit added/);
    });
  }

  it("records the refusal as an unsuccessful action with a zero amount", async () => {
    await brainAction("issue_courtesy_credit", { maxCents: 200 });
    expect(H.createSupportAction).toHaveBeenCalledTimes(1);
    const recorded = H.createSupportAction.mock.calls[0]![0] as {
      caseId: number;
      actionType: string;
      success: boolean;
      actionDetails: { amount: number; refused?: string };
    };
    expect(recorded.caseId).toBe(41);
    expect(recorded.actionType).toBe("credit_adjustment");
    expect(recorded.success).toBe(false);
    expect(recorded.actionDetails.amount).toBe(0);
    expect(recorded.actionDetails.refused).toBe("no_failed_charge_to_refund");
  });

  it("the brain has no other path to addCredits (population: the whole file)", () => {
    const src = stripComments(readFileSync("server/services/supportBrain.ts", "utf8"));
    // Vacuity: the file was read and still uses the credit service for reads.
    expect(src).toContain("creditService.getBalance(");
    expect(src).not.toMatch(/creditService\s*\.\s*addCredits\s*\(/);
    expect(src).not.toMatch(/\baddCredits\b/);
    expect(src).not.toContain('"support_credit"');
  });
});
