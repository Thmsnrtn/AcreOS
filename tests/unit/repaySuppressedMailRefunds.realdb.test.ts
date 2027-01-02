/**
 * DEFECT-0277: the founder-run repayment of suppressed-piece refunds that
 * were skipped before DEFECT-0271, proved on a REAL database.
 *
 * The script reads the flusher's own rows (`mail_shipments`, the shipment's
 * `suppressed` pieces, `financial_ledger`) and refunds the suppressed share
 * through `refundPoolDebit` under `<debit>:suppressed:refund`, the key the
 * flusher would have written. The tests pin these rules:
 *  - a shipment that already has that refund row is not owed;
 *  - only the shipment's OWN suppressed pieces count, in its own org;
 *  - the original debit must be in the shipment's own org, or the shipment
 *    is listed as unbounded and nothing is written;
 *  - the share is floor(debited × suppressed / pieces), capped at what an
 *    earlier refund of the same debit left;
 *  - the purse decides where the money goes: purchased credits come back
 *    to the balance, and this month's pool usage is netted. An earlier
 *    month's pool debit is recorded and returns nothing to spend;
 *  - the dry run writes nothing, and a second --apply finds nothing.
 *
 * financial_ledger is append-only (migration 0316): fixture rows are never
 * deleted. They are keyed by a per-run tag and the orgs are deleted at the end,
 * so the shipments cascade away and the ledger rows detach. Each run is
 * limited to this test's orgs (`organizationIds`), so leftovers elsewhere in
 * the database are never refunded.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("repaySuppressedMailRefunds");

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: log }));

const tag = `rsm_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("suppressed pieces skipped before DEFECT-0271 are repaid (real DB)", () => {
  let db: any;
  let pg: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let script: typeof import("../../scripts/data/repay-suppressed-mail-refunds");
  const orgIds: number[] = [];
  let n = 0;

  const newOrg = async (label: string) => {
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Repay ${label} ${tag}`, slug: `repay-${label}-${tag}-${++n}`, ownerId: `repay-${label}-${tag}-${n}` })
      .returning();
    orgIds.push(org.id);
    return org.id as number;
  };

  /** A debit as poolDebit / chargeHouseMail writes one. */
  const debit = async (organizationId: number, cents: number, opts: { purchased?: boolean; postedAt?: Date } = {}) => {
    const key = `${tag}:mail:${++n}`;
    await db.insert(schema.financialLedger).values({
      organizationId,
      bucket: "opex_available",
      category: "opex_spent",
      amountCents: -cents,
      feature: "mail",
      provider: null,
      externalEventId: key,
      postedAt: opts.postedAt ?? new Date(),
      postedBy: opts.purchased ? "system:house-mail:postcard_4x6:purchased-overflow" : "system:credit-pool:mail",
      notes: tag,
    } as any);
    return key;
  };

  /** A refund row as refundPoolDebit writes one. */
  const priorRefund = async (organizationId: number, key: string, cents: number) => {
    await db.insert(schema.financialLedger).values({
      organizationId,
      bucket: "opex_available",
      category: "opex_spent",
      amountCents: cents,
      feature: "refund",
      provider: null,
      externalEventId: key,
      postedAt: new Date(),
      postedBy: "system:credit-pool:refund",
      notes: tag,
    } as any);
  };

  /** A sent shipment of `pieces`, debited `debitedCents` under `key`, with `suppressed` of them suppressed. */
  const shipment = async (
    organizationId: number,
    key: string | null,
    debitedCents: number,
    pieces: number,
    suppressed: number,
    opts: { pieceOrg?: number; otherStatus?: string; status?: string } = {},
  ) => {
    const [s] = await db
      .insert(schema.mailShipments)
      .values({
        organizationId,
        status: opts.status ?? "sent",
        pieceType: "postcard_4x6",
        speed: "standard",
        pieceCount: pieces,
        perPieceCents: Math.floor(debitedCents / Math.max(1, pieces)),
        totalCents: debitedCents,
        leavesAt: new Date(),
        debitEventKey: key,
        debitedCents,
        label: tag,
      } as any)
      .returning({ id: schema.mailShipments.id });
    const rows = Array.from({ length: pieces }, (_, i) => ({
      shipmentId: s.id,
      organizationId: i < suppressed ? opts.pieceOrg ?? organizationId : organizationId,
      recipientName: `Recipient ${i}`,
      addressLine1: `${i} Main St`,
      city: "Austin",
      state: "TX",
      zip: "78701",
      status: i < suppressed ? "suppressed" : opts.otherStatus ?? "sent",
    }));
    if (rows.length > 0) await db.insert(schema.mailShipmentPieces).values(rows as any);
    return s.id as number;
  };

  const ledgerRow = async (key: string) => {
    const { rows } = await pg.query(
      `SELECT organization_id, amount_cents::int AS cents, feature FROM financial_ledger WHERE book = 'platform' AND external_event_id = $1`,
      [key],
    );
    return rows[0] as { organization_id: number; cents: number; feature: string } | undefined;
  };
  const balance = async (organizationId: number) => {
    const { rows } = await pg.query(`SELECT coalesce(credit_balance, '0')::numeric::int AS b FROM organizations WHERE id = $1`, [organizationId]);
    return Number(rows[0].b);
  };

  const outDir = () => mkdtempSync(join(tmpdir(), `${tag}-`));
  const dry = (orgs: number[]) => script.repaySuppressedMailRefunds(pg, { apply: false, outDir: outDir(), organizationIds: orgs });
  const apply = (orgs: number[], dir = outDir()) =>
    script.repaySuppressedMailRefunds(pg, { apply: true, outDir: dir, organizationIds: orgs });

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    const dbm = await import("../../server/db");
    db = dbm.db;
    pg = dbm.pool as unknown as typeof pg;
    script = await import("../../scripts/data/repay-suppressed-mail-refunds");
  }, 60_000);

  // refundPoolDebit swallows its failures: a case expecting "nothing written"
  // must not pass because the refund threw.
  afterEach(() => {
    expect(log.error, "a refund logged a failure").not.toHaveBeenCalled();
    log.error.mockClear();
    log.warn.mockClear();
  });

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  it("control: the dry run lists the share and writes nothing; --apply exports, then writes it under the flusher's key", async () => {
    const org = await newOrg("control");
    const key = await debit(org, 1000);
    const id = await shipment(org, key, 1000, 10, 3);

    const d = await dry([org]);
    expect(d.applied).toBe(false);
    expect(d.candidates.map((c) => [c.shipment_id, c.suppressed_pieces, c.share_cents, c.refundable_cents, c.purse])).toEqual([
      [id, 3, 300, 300, "pool_this_month"],
    ]);
    expect(await ledgerRow(`${key}:suppressed:refund`)).toBeUndefined();

    const dir = outDir();
    const a = await apply([org], dir);
    expect(a.applied).toBe(true);
    expect(a.exportPath && existsSync(a.exportPath)).toBeTruthy();
    expect(JSON.parse(readFileSync(a.exportPath!, "utf8")).map((r: { shipment_id: number }) => r.shipment_id)).toEqual([id]);
    expect(a.written).toEqual([{ shipment_id: id, refund_key: `${key}:suppressed:refund`, cents: 300 }]);
    const row = await ledgerRow(`${key}:suppressed:refund`);
    expect(row).toMatchObject({ organization_id: org, cents: 300, feature: "refund" });
    // Nothing under the failure-refund key: the parts stay apart.
    expect(await ledgerRow(`${key}:refund`)).toBeUndefined();
  });

  it("a second --apply finds nothing, and a shipment already refunded is not owed", async () => {
    const org = await newOrg("replay");
    const keyA = await debit(org, 900);
    await shipment(org, keyA, 900, 9, 2);
    await apply([org]);
    expect((await ledgerRow(`${keyA}:suppressed:refund`))?.cents).toBe(200);

    const keyB = await debit(org, 500);
    await shipment(org, keyB, 500, 5, 1);
    await priorRefund(org, `${keyB}:suppressed:refund`, 100);

    const again = await apply([org]);
    expect(again.candidates).toEqual([]);
    expect(again.applied).toBe(false);
    expect((await ledgerRow(`${keyA}:suppressed:refund`))?.cents).toBe(200);
  });

  it("only the shipment's own suppressed pieces count — not its sent pieces, not a piece stamped with another org", async () => {
    const org = await newOrg("pieces");
    const other = await newOrg("pieces-other");
    // 2 of 10 pieces are suppressed but carry another org's id: not this shipment's.
    const keyForeign = await debit(org, 1000);
    await shipment(org, keyForeign, 1000, 10, 2, { pieceOrg: other });
    // Failed (not suppressed) pieces are a different refund's business.
    const keyFailed = await debit(org, 1000);
    await shipment(org, keyFailed, 1000, 10, 0, { otherStatus: "failed" });

    const d = await dry([org, other]);
    expect(d.candidates).toEqual([]);
  });

  it("a mailing still being sent is left alone: it gives the share back itself when it ends", async () => {
    const org = await newOrg("sending");
    await shipment(org, await debit(org, 1000), 1000, 10, 3, { status: "sending" });
    expect((await dry([org])).candidates).toEqual([]);
  });

  it("a debit in another org bounds nothing: the shipment is listed as unbounded and nothing is written", async () => {
    const org = await newOrg("foreign-debit");
    const other = await newOrg("foreign-debit-other");
    const key = await debit(other, 1000);
    const id = await shipment(org, key, 1000, 10, 4);

    const a = await apply([org]);
    expect(a.candidates).toEqual([]);
    expect(a.unbounded.map((c) => c.shipment_id)).toEqual([id]);
    expect(await ledgerRow(`${key}:suppressed:refund`)).toBeUndefined();
  });

  it("the share is capped at what an earlier refund of the same debit left", async () => {
    const org = await newOrg("cap");
    const key = await debit(org, 1000);
    await shipment(org, key, 1000, 10, 3);
    // The failed remainder was already refunded: 800 of 1000.
    await priorRefund(org, `${key}:refund`, 800);

    const d = await dry([org]);
    expect(d.candidates.map((c) => [c.share_cents, c.prior_refunded_cents, c.refundable_cents])).toEqual([[300, 800, 200]]);
    await apply([org]);
    expect((await ledgerRow(`${key}:suppressed:refund`))?.cents).toBe(200);
  });

  it("only this org's refunds of this debit count as earlier refunds — not another org's row, not a debit whose key extends it", async () => {
    const org = await newOrg("prior-scope");
    const other = await newOrg("prior-scope-other");
    const key = await debit(org, 1000);
    await shipment(org, key, 1000, 10, 3);
    // Another org's refund row under this debit's prefix.
    await priorRefund(other, `${key}:cancel:refund`, 900);
    // A debit (not a refund) whose key starts with this one's.
    await debit(org, 900).then(async () => {
      await db.insert(schema.financialLedger).values({
        organizationId: org,
        bucket: "opex_available",
        category: "opex_spent",
        amountCents: -900,
        feature: "mail",
        provider: null,
        externalEventId: `${key}:2`,
        postedAt: new Date(),
        postedBy: "system:credit-pool:mail",
        notes: tag,
      } as any);
    });

    const d = await dry([org]);
    expect(d.candidates.map((c) => [c.prior_refunded_cents, c.refundable_cents])).toEqual([[0, 300]]);
  });

  it("a debit fully refunded already is not owed", async () => {
    const org = await newOrg("spent");
    const key = await debit(org, 1000);
    await shipment(org, key, 1000, 10, 3);
    await priorRefund(org, `${key}:cancel:refund`, 1000);
    expect((await dry([org])).candidates).toEqual([]);
  });

  it("a debit paid from purchased credits returns the credits to the balance", async () => {
    const org = await newOrg("purchased");
    const key = await debit(org, 1200, { purchased: true });
    await shipment(org, key, 1200, 4, 1);
    const before = await balance(org);

    const d = await dry([org]);
    expect(d.candidates.map((c) => [c.refundable_cents, c.purse])).toEqual([[300, "purchased"]]);
    await apply([org]);
    expect(await ledgerRow(`${key}:suppressed:refund`)).toMatchObject({ cents: 300, feature: "refund_purchased_credits" });
    expect((await balance(org)) - before).toBe(300);
  });

  it("an earlier month's pool debit is recorded under refund_prior_period and returns nothing to spend", async () => {
    const org = await newOrg("prior");
    const longAgo = new Date(Date.now() - 62 * 24 * 3600 * 1000);
    const key = await debit(org, 600, { postedAt: longAgo });
    await shipment(org, key, 600, 6, 2);
    const before = await balance(org);

    const d = await dry([org]);
    expect(d.candidates.map((c) => [c.refundable_cents, c.purse])).toEqual([[200, "pool_prior_period"]]);
    await apply([org]);
    expect(await ledgerRow(`${key}:suppressed:refund`)).toMatchObject({ cents: 200, feature: "refund_prior_period" });
    expect(await balance(org)).toBe(before);
  });

  it("the share rounds down as the flusher's does, and a shipment with no debit is not owed", async () => {
    const org = await newOrg("round");
    const key = await debit(org, 1000);
    await shipment(org, key, 1000, 3, 1);
    // A house letter charged at send: no queue debit, nothing owed.
    await shipment(org, null, 0, 3, 3);

    const d = await dry([org]);
    expect(d.candidates.map((c) => c.share_cents)).toEqual([333]);
  });

  it("a run limited to some organizations leaves the others alone", async () => {
    const mine = await newOrg("scope-mine");
    const theirs = await newOrg("scope-theirs");
    const keyMine = await debit(mine, 1000);
    await shipment(mine, keyMine, 1000, 10, 1);
    const keyTheirs = await debit(theirs, 1000);
    await shipment(theirs, keyTheirs, 1000, 10, 1);

    await apply([mine]);
    expect((await ledgerRow(`${keyMine}:suppressed:refund`))?.cents).toBe(100);
    expect(await ledgerRow(`${keyTheirs}:suppressed:refund`)).toBeUndefined();
    await apply([theirs]);
    expect((await ledgerRow(`${keyTheirs}:suppressed:refund`))?.cents).toBe(100);
  });

  // ── The boot one-shot (founder word 2026-12-17): the same repayment runs once
  // at boot, marker-guarded, so the next release repays what is owed. ──
  const markerRows = async (key: string) => {
    const { rows } = await pg.query(`SELECT value FROM platform_settings WHERE key = $1 AND scope = 'global' AND scope_ref IS NULL`, [key]);
    return rows as Array<{ value: { shipments: number; cents: number; unboundedShipmentIds: number[] } }>;
  };

  it("boot one-shot: repays, logs one line per shipment, writes its marker; a later boot does nothing", async () => {
    const { repaySuppressedMailRefundsOnce } = await import("../../server/services/mail/suppressedRefundRepay");
    const org = await newOrg("boot");
    const key = await debit(org, 1000);
    const id = await shipment(org, key, 1000, 10, 3);
    const unboundedId = await shipment(org, `${tag}:no-such-debit`, 500, 5, 1);
    const markerKey = `${tag}.boot.marker`;
    log.info.mockClear();

    expect(await repaySuppressedMailRefundsOnce({ client: pg, organizationIds: [org], markerKey })).toBe("repaid");
    expect((await ledgerRow(`${key}:suppressed:refund`))?.cents).toBe(300);
    const lines = log.info.mock.calls.filter((c) => String(c[0]).includes("shipment refund"));
    expect(lines.map((c) => (c[1] as { metadata: Record<string, unknown> }).metadata)).toEqual([
      { organizationId: org, shipmentId: id, refundKey: `${key}:suppressed:refund`, refundableCents: 300, writtenCents: 300, purse: "pool_this_month" },
    ]);
    const [marker, ...dupes] = await markerRows(markerKey);
    expect(dupes).toEqual([]);
    expect(marker.value).toMatchObject({ shipments: 1, cents: 300, unboundedShipmentIds: [unboundedId] });

    // Something newly owed after the marker is NOT repaid by a later boot: the
    // one-shot is one shot. (The script stays for that.)
    const key2 = await debit(org, 400);
    await shipment(org, key2, 400, 4, 1);
    expect(await repaySuppressedMailRefundsOnce({ client: pg, organizationIds: [org], markerKey })).toBe("already_repaid");
    expect(await ledgerRow(`${key2}:suppressed:refund`)).toBeUndefined();
    await pg.query(`DELETE FROM platform_settings WHERE key = $1`, [markerKey]);
  });

  it("boot one-shot: a refund that does not land leaves the marker unset, and the next boot repays it", async () => {
    const { repaySuppressedMailRefundsOnce } = await import("../../server/services/mail/suppressedRefundRepay");
    const org = await newOrg("boot-retry");
    const key = await debit(org, 600);
    await shipment(org, key, 600, 6, 2);
    const markerKey = `${tag}.boot-retry.marker`;

    // refundPoolDebit's failure shape: it logs and writes nothing.
    const lost = vi.fn(async () => undefined);
    expect(await repaySuppressedMailRefundsOnce({ client: pg, organizationIds: [org], markerKey, refund: lost })).toBe("incomplete");
    expect(lost).toHaveBeenCalledTimes(1);
    expect(await markerRows(markerKey)).toEqual([]);
    expect(log.error).toHaveBeenCalledTimes(1);
    log.error.mockClear();

    expect(await repaySuppressedMailRefundsOnce({ client: pg, organizationIds: [org], markerKey })).toBe("repaid");
    expect((await ledgerRow(`${key}:suppressed:refund`))?.cents).toBe(200);
    expect((await markerRows(markerKey))[0].value).toMatchObject({ shipments: 1, cents: 200 });
    await pg.query(`DELETE FROM platform_settings WHERE key = $1`, [markerKey]);
  });
});
