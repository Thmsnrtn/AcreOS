/**
 * The buy-and-hold journey — rehearsed through the journey-proof harness
 * (tests/journey), against a REAL database built from this repository.
 * The spec is tests/journey/specs/buy-and-hold.ts.
 *
 * The rehearsal is PARTIAL by design, not green. Four legs cannot happen
 * in a rehearsal and are recorded NOT RUN rather than faked:
 * - pax-buy-and-hold — a Pax turn needs a model (realdb-manual; runs on staging);
 * - stripe-charges-disabled — needs Stripe's live answer on a real connected
 *   account (realdb-manual; runs on staging);
 * - payment-legs — hosted Connect onboarding and hosted checkouts are browser
 *   acts (manual everywhere; the operator collects the session ids);
 * - payment-verify — verifies those payments, which the rehearsal never made
 *   (realdb-manual; runs on staging).
 * Every other leg must pass, and the walk must send nothing.
 *
 * NO SEND: the email and SMS transports are spies that must never be
 * called. The fixture workflow's one action is an in-app notification.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { runWalk, renderWalkRecord } from "./runner";
import { validateWalkSpec } from "./walk-spec";
import { RealDbDriver } from "./drivers/realdb";
import { buyAndHoldWalk, RENT_ROLL_CSV, RENT_ROLL_ROWS } from "./specs/buy-and-hold";
import { parseRentRollPaste } from "@shared/rental/unitInventory";

useRealDb("buy-and-hold.harness.test.ts");

const sent = vi.hoisted(() => ({ emails: 0, texts: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/emailService", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendEmail: vi.fn(async () => {
    sent.emails += 1;
    return { success: true };
  }),
}));
vi.mock("../../server/services/smsService", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendOrgSMS: vi.fn(async () => {
    sent.texts += 1;
    return { success: true };
  }),
  sendSMSToLead: vi.fn(async () => {
    sent.texts += 1;
    return { success: true };
  }),
}));

// The payment leg collects the hosted checkout session ids. No hosted
// checkout runs in a rehearsal, so the rehearsal supplies a value that says
// exactly that — it is recorded under the step's `collected`, on a step
// whose status is MANUAL (not run), and no later rehearsed leg reads it.
const NOT_COLLECTED = "not-collected:realdb-rehearsal-runs-no-hosted-checkout";

describe.runIf(realDbAvailable)("the buy-and-hold journey — harness rehearsal on a real database", () => {
  vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    // audit_log is hash-chained and refuses DELETE, so a walk org whose
    // routes wrote audit rows (property and workflow creates) could never be
    // cleaned up. The audit write is not what this walk is about; it is
    // stubbed, as serverOwnedTimestampsStayServerOwned.realdb.test.ts does.
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue(undefined as never);
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  it("the spec is valid", () => {
    expect(validateWalkSpec(buyAndHoldWalk)).toEqual([]);
  });

  it("the rent-roll leg posts exactly what the units panel's own parser makes of the CSV", () => {
    const parsed = parseRentRollPaste(RENT_ROLL_CSV);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toEqual(RENT_ROLL_ROWS);
  });

  it("walks every rehearsable leg through the harness, and never sends", async () => {
    const driver = new RealDbDriver({
      sentCount: () => sent.emails + sent.texts,
      manualInputs: { checkoutSessionA: NOT_COLLECTED, checkoutSessionB: NOT_COLLECTED, checkoutSessionC: NOT_COLLECTED },
    });
    const report = await runWalk(buyAndHoldWalk, driver);

    const ids = (status: string) => report.steps.filter((s) => s.status === status).map((s) => s.id);
    const failed = report.steps.filter((s) => s.status === "fail");
    expect(failed.map((s) => `${s.id}: ${s.error}`)).toEqual([]);
    expect(ids("pass")).toEqual([
      "onboard",
      "property",
      "underwrite",
      "units-tenants-leases",
      "rent-received-workflow",
      "scheduled-charges",
      "late-rent-trigger",
      "record-payment",
      "stripe-not-connected",
      "rent-roll-import",
      "finance-reads",
      "rent-roll-malformed",
    ]);
    expect(ids("manual")).toEqual(["pax-buy-and-hold", "stripe-charges-disabled", "payment-legs", "payment-verify"]);
    expect(ids("blocked")).toEqual([]);
    expect(report.sentCount, "the journey sends nothing").toBe(0);
    expect(sent).toEqual({ emails: 0, texts: 0 });
    expect(report.passed).toBe(false);
    expect(report.verdict).toBe(
      "PARTIAL — manual steps not run by this runner (pax-buy-and-hold, stripe-charges-disabled, payment-legs, payment-verify)",
    );

    // The manual legs are recorded as what they are: the operator act, and —
    // for the payment leg — the explicit not-collected marker, never a payment.
    const step = (id: string) => report.steps.find((s) => s.id === id)!;
    expect(String(step("pax-buy-and-hold").observed.operatorAct)).toMatch(/needs a model/);
    expect(step("payment-legs").observed.collected).toEqual({
      checkoutSessionA: NOT_COLLECTED,
      checkoutSessionB: NOT_COLLECTED,
      checkoutSessionC: NOT_COLLECTED,
    });

    // The two import defects are carried in the record as found.
    expect(String(step("rent-roll-malformed").observed.b)).toMatch(/^KNOWN DEFECT: 500 INTERNAL_ERROR/);
    expect(String(step("rent-roll-malformed").observed.c)).toMatch(/^KNOWN DEFECT: 201/);

    const record = renderWalkRecord(report);
    expect(record).toContain(report.runId);
    expect(record).toContain("PARTIAL — manual steps not run by this runner");
  });
});
