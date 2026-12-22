/**
 * A credit refund the customer is owed is retried until it is written — and is
 * never aged out as "stale" while it is still owed. Proved on a REAL database.
 *
 * The defect: `refundPoolDebit` raises a refund it could not write as a
 * domain-audit finding (detector REFUND_FAILED_SOURCE) carrying the refund's
 * keys, and nothing ever re-ran it. The daily stale sweep then moved the
 * `open` finding to `stale` after seven days unseen, which drops it from every
 * "needs attention" view: the customer stayed charged and the debt was
 * forgotten.
 *
 * Each case seeds the finding exactly as the alert spine records it, next to
 * the debit it names, runs the real `retryOwedRefunds`, and reads the ledger
 * and the finding back:
 *  - an open owed refund is written once and its finding resolved (control);
 *  - a second pass writes nothing more (idempotent; resolved is not re-read);
 *  - a finding the sweep already staled is still retried and written;
 *  - a refund that still cannot be written is re-raised, so the stale sweep
 *    that follows leaves it open — the money is still owed;
 *  - a finding whose ledger says nothing is owed is acknowledged (kept in the
 *    founder's active list), never resolved;
 *  - a finding whose metadata is not a refund is left exactly as it is.
 *
 * financial_ledger is append-only (migration 0316): fixture rows are keyed by
 * a per-run tag and detach when the orgs are deleted at the end.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("owedRefundsRetriedUntilWritten");

const h = vi.hoisted(() => ({ failTx: 0 }));
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: log }));
// The real database module, with one seam: a test can make the next refund
// transactions fail the way a dropped connection does.
vi.mock("../../server/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/db")>();
  return {
    ...actual,
    withTransaction: (async (fn: Parameters<typeof actual.withTransaction>[0]) => {
      if (h.failTx > 0) {
        h.failTx -= 1;
        throw new Error("connection terminated unexpectedly");
      }
      return actual.withTransaction(fn);
    }) as typeof actual.withTransaction,
  };
});

const tag = `orr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("an owed credit refund is retried until it is written (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let pool: typeof import("../../server/services/creditPool");
  let retry: typeof import("../../server/services/owedRefundRetry");
  let audit: typeof import("../../server/services/audit/domainAudit");
  const orgIds: number[] = [];
  let orgId = 0;
  let n = 0;

  const debit = async (cents: number) => {
    const eventId = `${tag}:debit:${++n}`;
    await db.insert(schema.financialLedger).values({
      organizationId: orgId,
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

  /** A finding shaped exactly as raiseRefundFailed records one. */
  const owedFinding = async (
    originalEventId: string,
    amountCents: number,
    opts: { status?: string; lastSeenDaysAgo?: number; metadata?: Record<string, unknown> } = {},
  ) => {
    const refundKey = `${originalEventId}:refund`;
    const seen = new Date(Date.now() - (opts.lastSeenDaysAgo ?? 0) * 86_400_000);
    const [row] = await db
      .insert(schema.domainAuditFindings)
      .values({
        domain: "finance",
        detector: pool.REFUND_FAILED_SOURCE,
        severity: "warn",
        title: "A credit refund could not be written",
        detail: tag,
        citedReason: tag,
        status: opts.status ?? "open",
        dedupeKey: refundKey,
        subjectRef: originalEventId,
        metadata: opts.metadata ?? { organizationId: orgId, originalEventId, refundKey, amountCents, reason: tag },
        firstSeenAt: seen,
        lastSeenAt: seen,
      } as any)
      .returning();
    return { id: row.id as number, refundKey };
  };

  const findingStatus = async (id: number) => {
    const { eq } = drizzle;
    const [row] = await db
      .select({ status: schema.domainAuditFindings.status })
      .from(schema.domainAuditFindings)
      .where(eq(schema.domainAuditFindings.id, id));
    return row?.status as string | undefined;
  };

  const refundRows = async (refundKey: string) => {
    const { and, eq } = drizzle;
    return db
      .select({ cents: schema.financialLedger.amountCents })
      .from(schema.financialLedger)
      .where(and(eq(schema.financialLedger.organizationId, orgId), eq(schema.financialLedger.externalEventId, refundKey)));
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    pool = await import("../../server/services/creditPool");
    retry = await import("../../server/services/owedRefundRetry");
    audit = await import("../../server/services/audit/domainAudit");
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Owed refund ${tag}`, slug: `owed-refund-${tag}`, ownerId: `owed-refund-${tag}` })
      .returning();
    orgIds.push(org.id);
    orgId = org.id;
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    const { inArray, like } = drizzle;
    await db
      .delete(schema.domainAuditFindings)
      .where(like(schema.domainAuditFindings.dedupeKey, `${tag}:%`))
      .catch(() => undefined);
    if (orgIds.length === 0) return;
    await db.delete(schema.systemAlerts).where(inArray(schema.systemAlerts.organizationId, orgIds)).catch(() => undefined);
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  it("control: an open owed refund is written once and its finding resolved", async () => {
    const e = await debit(500);
    const f = await owedFinding(e, 500);
    expect(await refundRows(f.refundKey)).toHaveLength(0);

    const out = await retry.retryOwedRefunds();
    expect(out.refunded).toBeGreaterThanOrEqual(1);
    const rows = await refundRows(f.refundKey);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].cents)).toBe(500);
    expect(await findingStatus(f.id)).toBe("resolved");

    // A second pass writes nothing more: the refund is idempotent and a
    // resolved finding is not read again.
    await retry.retryOwedRefunds();
    expect(await refundRows(f.refundKey)).toHaveLength(1);
    expect(await findingStatus(f.id)).toBe("resolved");
  });

  it("a finding the sweep already staled is still retried and written", async () => {
    const e = await debit(300);
    const f = await owedFinding(e, 300, { status: "stale", lastSeenDaysAgo: 12 });
    await retry.retryOwedRefunds();
    expect(await refundRows(f.refundKey)).toHaveLength(1);
    expect(await findingStatus(f.id)).toBe("resolved");
  });

  it("a refund that still cannot be written is re-raised, so the stale sweep leaves it open", async () => {
    const e = await debit(700);
    const f = await owedFinding(e, 700, { lastSeenDaysAgo: 10 });
    // Fail every refund transaction for this pass (each refund tries twice).
    h.failTx = 1_000;
    try {
      const out = await retry.retryOwedRefunds();
      expect(out.stillFailing).toBeGreaterThanOrEqual(1);
    } finally {
      h.failTx = 0;
    }
    await audit.staleFindings(7);
    expect(await refundRows(f.refundKey)).toHaveLength(0);
    expect(await findingStatus(f.id)).toBe("open");

    // Once the database is back, the next pass writes it.
    await retry.retryOwedRefunds();
    expect(await refundRows(f.refundKey)).toHaveLength(1);
    expect(await findingStatus(f.id)).toBe("resolved");
  });

  it("a finding whose ledger shows nothing owed is acknowledged, never resolved", async () => {
    const missing = `${tag}:debit:never-written`;
    const f = await owedFinding(missing, 400);
    await retry.retryOwedRefunds();
    expect(await refundRows(f.refundKey)).toHaveLength(0);
    expect(await findingStatus(f.id)).toBe("acknowledged");
    // A later pass still reads nothing owed and leaves it acknowledged.
    await retry.retryOwedRefunds();
    expect(await findingStatus(f.id)).toBe("acknowledged");
  });

  it("a finding whose metadata is not a refund (no refund key) is left exactly as it is", async () => {
    const e = await debit(200);
    const f = await owedFinding(e, 200, { metadata: { organizationId: orgId, originalEventId: e, amountCents: 200 } });
    const out = await retry.retryOwedRefunds();
    expect(out.unreadable).toBeGreaterThanOrEqual(1);
    expect(await refundRows(f.refundKey)).toHaveLength(0);
    expect(await findingStatus(f.id)).toBe("open");
  });
});
