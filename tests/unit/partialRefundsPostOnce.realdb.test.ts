/**
 * Partial refunds of an AcreOS charge reach both ledgers exactly once —
 * against a REAL database (risk-money audit M8, #1099).
 *
 * `charge.refunded` carries `amount_refunded`, the charge's CUMULATIVE
 * refunded amount. The financial ledger posted that cumulative figure under
 * the latest refund id, falling back to `charge_<chargeId>` (current API
 * versions carry no refund list) — so a second partial refund was dropped on
 * the same key, or posted the whole total again. The GL was keyed on the
 * charge alone, so the second refund never reached it.
 *
 * Every case drives the real webhook handler (`processChargeRefunded`) and
 * reads both ledgers back.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("partialRefundsPostOnce.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `m8${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
const customer = `cus_${tag}`;

const event = (chargeId: string, refundedToDate: number, amount = 10_000) =>
  ({ id: chargeId, customer, amount, amount_refunded: refundedToDate, refunded: refundedToDate >= amount, invoice: `in_${chargeId}` }) as never;

async function fin(chargeId: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { financialLedger } = await import("@shared/schema");
  const { and, eq, or, sql } = await import("drizzle-orm");
  const prefix = `stripe:refund:${chargeId}:`; // new per-state keys; the legacy key is read alongside
  const rows = await db
    .select({ amount: financialLedger.amountCents })
    .from(financialLedger)
    .where(and(eq(financialLedger.organizationId, orgId), or(sql`left(${financialLedger.externalEventId}, ${prefix.length}) = ${prefix}`, eq(financialLedger.externalEventId, `stripe:refund:charge_${chargeId}`))));
  return rows.reduce((t, r) => t - r.amount, 0);
}
async function gl(chargeId: string): Promise<{ debit: number; credit: number }> {
  const { db } = await import("../../server/db");
  const { accountLedgerEntries } = await import("@shared/schema");
  const { and, eq, sql } = await import("drizzle-orm");
  const prefix = `charge.refunded:${chargeId}`; // legacy key and `:<toDate>` keys
  const rows = await db
    .select({ debit: accountLedgerEntries.debit, credit: accountLedgerEntries.credit })
    .from(accountLedgerEntries)
    .where(and(eq(accountLedgerEntries.organizationId, orgId), sql`left(${accountLedgerEntries.referenceId}, ${prefix.length}) = ${prefix}`));
  return rows.reduce((t, r) => ({ debit: t.debit + Number(r.debit), credit: t.credit + Number(r.credit) }), { debit: 0, credit: 0 });
}

describe.runIf(realDbAvailable)("partial refunds post once (risk-money audit M8)", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = await db.execute(sql.raw(`INSERT INTO organizations (name, slug, owner_id, stripe_customer_id) VALUES ('${tag}', '${tag}', '${tag}-o', '${customer}') RETURNING id`));
    orgId = Number((r as unknown as { rows: Array<{ id: number }> }).rows[0].id);
  }, 60_000);

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const s = await import("@shared/schema");
    if (orgId) {
      // Typed deletes, so the raw-SQL population (rawSqlColumnsExist) can read
      // every table this file touches. Order matters: entries before accounts.
      await db.delete(s.financialLedger).where(eq(s.financialLedger.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.accountLedgerEntries).where(eq(s.accountLedgerEntries.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.ledgerDeadLetters).where(eq(s.ledgerDeadLetters.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.chartOfAccounts).where(eq(s.chartOfAccounts.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.organizations).where(eq(s.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("two partial refunds, each delivered twice: both ledgers end at the total refunded", async () => {
    const { WebhookHandlers } = await import("../../server/webhookHandlers");
    const ch = `ch_${tag}_two`;
    await WebhookHandlers.processChargeRefunded(event(ch, 2_500));
    await WebhookHandlers.processChargeRefunded(event(ch, 2_500));
    expect(await fin(ch)).toBe(2_500);
    expect(await gl(ch)).toEqual({ debit: 2_500, credit: 2_500 });

    await WebhookHandlers.processChargeRefunded(event(ch, 6_000));
    await WebhookHandlers.processChargeRefunded(event(ch, 6_000));
    expect(await fin(ch)).toBe(6_000);
    expect(await gl(ch)).toEqual({ debit: 6_000, credit: 6_000 });
  });

  it("events out of order: the later total first, the earlier one adds nothing", async () => {
    const { WebhookHandlers } = await import("../../server/webhookHandlers");
    const ch = `ch_${tag}_ooo`;
    await WebhookHandlers.processChargeRefunded(event(ch, 7_000));
    await WebhookHandlers.processChargeRefunded(event(ch, 3_000));
    expect(await fin(ch)).toBe(7_000);
    expect(await gl(ch)).toEqual({ debit: 7_000, credit: 7_000 });
  });

  it("a refund already posted under the legacy keys is not posted again", async () => {
    const { db } = await import("../../server/db");
    const { financialLedger, accountLedgerEntries } = await import("@shared/schema");
    const { WebhookHandlers } = await import("../../server/webhookHandlers");
    const ch = `ch_${tag}_legacy`;
    // What the old code wrote for a first partial refund of $15.
    // (A refund on another charge seeds the org's chart of accounts.)
    await WebhookHandlers.processChargeRefunded(event(`ch_${tag}_seed`, 1));
    await db.insert(financialLedger).values({
      organizationId: orgId, book: "platform", bucket: "refund_reserve", category: "refund", amountCents: -1_500,
      feature: "subscription", provider: "stripe", externalEventId: `stripe:refund:charge_${ch}`, postedBy: "stripe_webhook", postedAt: new Date(),
    } as never);
    const { chartOfAccounts } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const chart = await db.select().from(chartOfAccounts).where(eq(chartOfAccounts.organizationId, orgId));
    const acct = (n: string) => chart.find((a) => a.accountNumber === n)!.id;
    await db.insert(accountLedgerEntries).values([
      { organizationId: orgId, accountId: acct("4000"), debit: 1_500, credit: 0, description: "legacy", referenceType: "stripe_event", referenceId: `charge.refunded:${ch}`, bookingDate: "2026-12-01" },
      { organizationId: orgId, accountId: acct("1000"), debit: 0, credit: 1_500, description: "legacy", referenceType: "stripe_event", referenceId: `charge.refunded:${ch}`, bookingDate: "2026-12-01" },
    ] as never);

    // The second partial refund: $40 to date.
    await WebhookHandlers.processChargeRefunded(event(ch, 4_000));
    expect(await fin(ch)).toBe(4_000);
    expect(await gl(ch)).toEqual({ debit: 4_000, credit: 4_000 });
  });

  it("two refunds of one charge processed at the same moment post the total once", async () => {
    const { WebhookHandlers } = await import("../../server/webhookHandlers");
    const ch = `ch_${tag}_race`;
    await Promise.all([
      WebhookHandlers.processChargeRefunded(event(ch, 2_000)),
      WebhookHandlers.processChargeRefunded(event(ch, 5_000)),
      WebhookHandlers.processChargeRefunded(event(ch, 5_000)),
    ]);
    expect(await fin(ch)).toBe(5_000);
    expect(await gl(ch)).toEqual({ debit: 5_000, credit: 5_000 });
  });

  it("dead-lettered refunds replay as to-date totals: a stale one adds nothing, a missing one fills the gap", async () => {
    const { recordLedgerDeadLetter, glRefundDeadLetterId, runLedgerDeadLetterSweep } = await import("../../server/services/ledgerDeadLetter");
    const { chargeRefundEventId } = await import("../../server/services/financial-ledger");
    const { WebhookHandlers } = await import("../../server/webhookHandlers");
    const ch = `ch_${tag}_dead`;
    // Both posts for the first refund ($20) failed and were dead-lettered, then
    // the second refund ($50 to date) posted live.
    const args = (toDate: number) => ({ organizationId: orgId, chargeId: ch, refundedToDateCents: toDate });
    await recordLedgerDeadLetter({ kind: "refund", externalEventId: chargeRefundEventId(ch, 2_000), organizationId: orgId, payload: args(2_000), error: new Error("db down") });
    await recordLedgerDeadLetter({
      kind: "gl_refund", externalEventId: glRefundDeadLetterId(ch, 2_000), organizationId: orgId,
      payload: { chargeId: ch, organizationId: orgId, amountRefundedCents: 2_000, refundedAt: new Date().toISOString() }, error: new Error("db down"),
    });
    await WebhookHandlers.processChargeRefunded(event(ch, 5_000));
    expect(await fin(ch)).toBe(5_000);

    await runLedgerDeadLetterSweep({ limit: 1_000 });
    expect(await fin(ch)).toBe(5_000);
    expect(await gl(ch)).toEqual({ debit: 5_000, credit: 5_000 });

    // And a refund whose only record is the dead letter is posted by the replay.
    const lost = `ch_${tag}_lost`;
    await recordLedgerDeadLetter({ kind: "refund", externalEventId: chargeRefundEventId(lost, 3_300), organizationId: orgId, payload: { ...args(3_300), chargeId: lost }, error: new Error("db down") });
    await runLedgerDeadLetterSweep({ limit: 1_000 });
    expect(await fin(lost)).toBe(3_300);
  });
});
