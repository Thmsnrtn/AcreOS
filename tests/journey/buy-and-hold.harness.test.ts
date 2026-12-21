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

    // The rehearsal provisions no templates, so the provisioned rent receipt
    // is recorded as absent here; on staging the wizard provisions it and the
    // leg then requires its email to be refused for want of an identity.
    expect(step("record-payment").observed.receipt).toEqual({ provisioned: false });

    // The two import defects the walk found are cured (2026-12-08): the
    // record now shows the 422 refusals, not the 500 / silent acceptance.
    expect(String(step("rent-roll-malformed").observed.b)).toMatch(/^422 VALIDATION_FAILED \(leaseEnd\), nothing written/);
    expect(String(step("rent-roll-malformed").observed.c)).toMatch(/^422 VALIDATION_FAILED \(leaseEnd\), nothing written/);

    const record = renderWalkRecord(report);
    expect(record).toContain(report.runId);
    expect(record).toContain("PARTIAL — manual steps not run by this runner");
  });

  it("the rent-cycle job hook refuses while another org holds a generatable lease, and moves none of its rows", async () => {
    // Falsifies the foreign-row guard in drivers/realdb-jobs.ts: seed a
    // FOREIGN org with an active lease that the platform cycle would bill,
    // and show the hook refuses rather than sweep it.
    const express = (await import("express")).default;
    const request = (await import("supertest")).default;
    const { pool } = await import("../../server/db");
    const tag = `bh-guard-${Date.now()}`;
    const org = async (suffix: string) =>
      (await pool.query(`INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id`, [`${tag}-${suffix}`, `${tag}-owner`])).rows[0].id as number;
    const walkOrg = await org("walk");
    const foreignOrg = await org("foreign");
    try {
      const [prop] = (
        await pool.query(
          `INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES ($1, $2, 'Harris', 'TX', '0.25') RETURNING id`,
          [foreignOrg, `${tag}-apn`],
        )
      ).rows;
      const [lease] = (
        await pool.query(
          `INSERT INTO rental_leases (organization_id, property_id, status, start_date, monthly_rent_cents, rent_due_day_of_month, state)
           VALUES ($1, $2, 'active', $3, 100000, 1, 'TX') RETURNING id`,
          [foreignOrg, prop.id, new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1)).toISOString().slice(0, 10)],
        )
      ).rows;
      const app = express();
      app.use((req: any, _res, next) => {
        req.organizationId = walkOrg;
        next();
      });
      app.use("/__walk/jobs", (await import("./drivers/realdb-jobs")).default);
      const res = await request(app).post("/__walk/jobs/rent-cycle?waitMs=0").send({});
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("FOREIGN_GENERATABLE_LEASES");
      const charges = await pool.query(`SELECT count(*)::int AS n FROM rent_charges WHERE lease_id = $1`, [lease.id]);
      expect(charges.rows[0].n, "the refused cycle billed nothing on the foreign lease").toBe(0);
    } finally {
      await pool.query(`DELETE FROM event_mesh_events WHERE org_id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
      await pool.query(`DELETE FROM rent_charges WHERE organization_id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
      await pool.query(`DELETE FROM rental_leases WHERE organization_id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
      await pool.query(`DELETE FROM rental_units WHERE organization_id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
      await pool.query(`DELETE FROM properties WHERE organization_id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
      await pool.query(`DELETE FROM organizations WHERE id = ANY($1::int[])`, [[walkOrg, foreignOrg]]);
    }
  });
});
