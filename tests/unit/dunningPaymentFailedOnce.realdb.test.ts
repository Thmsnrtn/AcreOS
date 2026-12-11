/**
 * A redelivered payment failure does not email the customer twice — against a
 * REAL database. SYNTHETIC data; the email send is a stub.
 *
 * Risk-money audit M7 (#1099): invoice.payment_failed used to swallow a
 * database failure and ack 200, so no dunning was started and Stripe never
 * retried. The webhook now fails and Stripe redelivers. That is only safe if
 * the redelivery does not repeat what the first delivery already did: the
 * day-0 "payment failed" email goes out before the org update, so a failure in
 * the org update followed by a redelivery would send it again.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dunningPaymentFailedOnce.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));

const tag = `m7${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

describe.runIf(realDbAvailable)("a redelivered payment failure is recorded and emailed once (risk-money audit M7)", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await q(`DELETE FROM dunning_events WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM system_alerts WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("the first delivery fails after the email; the redelivery finishes the stage without a second email or event", async () => {
    orgId = Number(
      (
        await q(
          `INSERT INTO organizations (name, slug, owner_id, stripe_customer_id)
           VALUES ('${tag}', '${tag}', '${tag}-o', 'cus_${tag}') RETURNING id`,
        )
      )[0].id,
    );
    const { dunningService } = await import("../../server/services/dunning");
    const { storage } = await import("../../server/storage");
    const send = vi
      .spyOn(dunningService as unknown as { sendDunningEmail: () => Promise<boolean> }, "sendDunningEmail")
      .mockResolvedValue(true);
    const update = vi.spyOn(storage, "updateOrganization").mockRejectedValueOnce(new Error("synthetic database blip"));

    const invoiceId = `in_${tag}`;
    await expect(dunningService.handlePaymentFailed(orgId, invoiceId, `sub_${tag}`, 4900, 1)).rejects.toThrow(/blip/);
    expect(send).toHaveBeenCalledTimes(1);
    const [stageAfterFailure] = await q(`SELECT dunning_stage FROM organizations WHERE id = ${orgId}`);
    expect(stageAfterFailure.dunning_stage ?? "none").toBe("none"); // the blip lost the stage

    // Stripe's redelivery of the same event.
    await dunningService.handlePaymentFailed(orgId, invoiceId, `sub_${tag}`, 4900, 1);

    expect(send).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(2);
    const events = await q(
      `SELECT notifications_sent FROM dunning_events WHERE organization_id = ${orgId} AND stripe_invoice_id = '${invoiceId}'`,
    );
    expect(events).toHaveLength(1);
    expect(events[0].notifications_sent).toEqual([expect.objectContaining({ type: "payment_failed", channel: "email" })]);
    const [org] = await q(`SELECT dunning_stage, dunning_started_at FROM organizations WHERE id = ${orgId}`);
    expect(org.dunning_stage).not.toBe("none");
    expect(org.dunning_started_at).not.toBeNull();

    // The next failed attempt of the same invoice is a new event.
    await dunningService.handlePaymentFailed(orgId, invoiceId, `sub_${tag}`, 4900, 2);
    const after = await q(`SELECT attempt_number FROM dunning_events WHERE organization_id = ${orgId} ORDER BY attempt_number`);
    expect(after.map((r) => r.attempt_number)).toEqual([1, 2]);
    send.mockRestore();
    update.mockRestore();
  });
});
