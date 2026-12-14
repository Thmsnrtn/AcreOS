/**
 * DEFECT-0276 (6) — `refundPoolDebit`'s cap, proved on a REAL database.
 *
 * One pool debit can be refunded in parts (a suppressed share, then a failed
 * one), and the cancel route and the flusher can refund parts of it at once.
 * The rule: never more, in total, than the original debit; a replay of a part
 * writes nothing; and only THIS debit's own earlier parts count against it.
 * The mocked tests that pinned this returned fixed rows whatever the WHERE,
 * so the predicates were verified by reading only. Here each case seeds a row
 * the predicate must not count, next to the control it must, and reads the
 * ledger back:
 *  - the original is found by its own event id, in its own org;
 *  - prior parts are this org's refund rows whose key STARTS WITH
 *    `<original>:` — compared with starts_with, so an `_` in a key is a
 *    character, not a LIKE wildcard that pulls in a sibling debit's refunds;
 *  - the part being written is not counted against itself (a replay);
 *  - two parts refunded at once cannot both read "nothing refunded yet"
 *    (the per-debit advisory lock).
 *
 * financial_ledger is append-only in the database (migration 0316): fixture
 * rows are never deleted. They are keyed by a per-run tag, every read filters
 * by it, and the orgs are deleted at the end so the rows detach.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("poolRefundCapHolds");

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: log }));

const tag = `prc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("a pool debit is never refunded past itself (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let pool: typeof import("../../server/services/creditPool");
  const orgIds: number[] = [];
  let orgId = 0;
  let otherOrgId = 0;
  let n = 0;

  /** A pool-funded debit of `cents`, written as `debitPool` writes one. Returns its event id. */
  const debit = async (cents: number, organizationId = orgId, eventId = `${tag}:debit:${++n}`) => {
    await db.insert(schema.financialLedger).values({
      organizationId,
      bucket: "opex_available",
      category: "opex_spent",
      amountCents: -cents,
      feature: "mail",
      provider: null,
      externalEventId: eventId,
      postedAt: new Date(),
      postedBy: "system:credit-pool:mail",
      notes: tag,
    } as any);
    return eventId;
  };

  /** The refund rows written against `eventId` in `organizationId`, by key. */
  const refunds = async (eventId: string, organizationId = orgId) => {
    const { and, eq, sql } = drizzle;
    const rows = await db
      .select({ key: schema.financialLedger.externalEventId, cents: schema.financialLedger.amountCents })
      .from(schema.financialLedger)
      .where(
        and(
          eq(schema.financialLedger.organizationId, organizationId),
          eq(schema.financialLedger.postedBy, "system:credit-pool:refund"),
          sql`starts_with(${schema.financialLedger.externalEventId}, ${`${eventId}:`})`,
        ),
      );
    return rows as Array<{ key: string; cents: number }>;
  };
  const total = async (eventId: string, organizationId = orgId) =>
    (await refunds(eventId, organizationId)).reduce((t, r) => t + Number(r.cents), 0);

  const refund = (originalEventId: string, amountCents: number, refundKey?: string, organizationId = orgId) =>
    pool.refundPoolDebit({ organizationId, originalEventId, amountCents, reason: tag, refundKey });

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    pool = await import("../../server/services/creditPool");
    for (const side of ["own", "other"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `Pool refund ${side} ${tag}`, slug: `pool-refund-${side}-${tag}`, ownerId: `pool-refund-${side}-${tag}` })
        .returning();
      orgIds.push(org.id);
    }
    [orgId, otherOrgId] = orgIds;
  }, 60_000);

  // refundPoolDebit swallows its own failures. A case that expects "nothing
  // written" must not pass because the refund threw: every case ends with no
  // logged failure.
  afterEach(() => {
    expect(log.error, "refundPoolDebit logged a failure").not.toHaveBeenCalled();
    log.error.mockClear();
    log.warn.mockClear();
  });

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    // Ledger rows stay (append-only); deleting the orgs detaches them.
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  it("control: one refund of part of a debit writes that part", async () => {
    const e = await debit(1000);
    await refund(e, 300);
    expect(await total(e)).toBe(300);
  });

  it("parts are capped at what is left of the original, and a part past it writes nothing", async () => {
    const e = await debit(1000);
    await refund(e, 600, `${e}:part-a`);
    await refund(e, 600, `${e}:part-b`);
    expect(await total(e)).toBe(1000);
    expect((await refunds(e)).find((r) => r.key === `${e}:part-b`)?.cents).toBe(400);
    await refund(e, 100, `${e}:part-c`);
    expect(await total(e)).toBe(1000);
    expect((await refunds(e)).map((r) => r.key)).not.toContain(`${e}:part-c`);
  });

  it("a replay of a part is not counted against itself and writes nothing new", async () => {
    const e = await debit(1000);
    await refund(e, 400, `${e}:part-a`);
    await refund(e, 400, `${e}:part-a`);
    expect(await refunds(e)).toHaveLength(1);
    expect(await total(e)).toBe(400);
  });

  it("an `_` in the original's key is a character: a sibling debit's refunds do not count against it", async () => {
    // `x_1:` as a LIKE pattern matches `xQ1:`. The sibling's refunds would
    // then cap this debit at 200 instead of 1000.
    const base = `${tag}:u${++n}`;
    const mine = await debit(1000, orgId, `${base}x_1`);
    const sibling = await debit(1000, orgId, `${base}xQ1`);
    await refund(sibling, 800);
    expect(await total(sibling)).toBe(800);
    await refund(mine, 1000);
    expect(await total(mine)).toBe(1000);
  });

  it("another org's refund rows under the same prefix do not count against this org's debit", async () => {
    const e = await debit(1000);
    // A row in the other org whose key starts with this debit's prefix.
    await db.insert(schema.financialLedger).values({
      organizationId: otherOrgId,
      bucket: "opex_available",
      category: "opex_spent",
      amountCents: 900,
      feature: "refund",
      provider: null,
      externalEventId: `${e}:foreign`,
      postedAt: new Date(),
      postedBy: "system:credit-pool:refund",
      notes: tag,
    } as any);
    await refund(e, 1000);
    expect(await total(e)).toBe(1000);
  });

  it("a refund naming another org's debit writes nothing", async () => {
    const theirs = await debit(1000, otherOrgId);
    await refund(theirs, 500, undefined, orgId);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("original debit not found"), expect.anything());
    expect(await refunds(theirs, orgId)).toHaveLength(0);
    expect(await refunds(theirs, otherOrgId)).toHaveLength(0);
  });

  it("only refund rows count as earlier parts: a second debit whose key extends this one's is not a refund", async () => {
    const e = await debit(1000);
    await debit(500, orgId, `${e}:2`);
    await refund(e, 1000);
    expect(await total(e)).toBe(1000);
  });

  it("parts refunded at once never total more than the original", async () => {
    // Five debits, eight parts of 300 each, all at once: without the lock,
    // parts that read "nothing refunded yet" together each write their 300.
    const events = await Promise.all([1, 2, 3, 4, 5].map(() => debit(1000)));
    await Promise.all(events.flatMap((e) => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => refund(e, 300, `${e}:race-${i}`))));
    for (const e of events) expect(await total(e)).toBe(1000);
  });
});
