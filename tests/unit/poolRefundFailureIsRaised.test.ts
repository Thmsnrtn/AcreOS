/**
 * A credit refund that cannot be written is retried once and then raised —
 * never only logged.
 *
 * The defect: `refundPoolDebit` caught every error and logged it. Its callers
 * (residential comps, county land sales, the mail lane, SMS, skip tracing…)
 * each wrapped it in `.catch(...)`, which could never fire, so a refund lost
 * to a transient database error left the customer charged for something that
 * did not happen and told no one.
 *
 * These tests drive the REAL refundPoolDebit with the database seam faked:
 *   - a refund that succeeds says "refunded" and raises nothing (vacuity);
 *   - one transient failure is retried and the refund is written once;
 *   - a refund that keeps failing is raised through the alert spine with the
 *     keys needed to redo it, and returns "failed";
 *   - a missing original debit is "nothing_to_refund", not a failure;
 *   - a zero amount writes and raises nothing.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state = {
    txFailuresLeft: 0,
    original: [{ amountCents: -20, postedBy: "system:credit-pool", postedAt: new Date() }] as unknown[],
    inserts: [] as Array<Record<string, unknown>>,
    txCalls: 0,
  };
  const tx = {
    execute: vi.fn(async () => ({ rows: [] })),
    select: vi.fn(() => ({ from: () => ({ where: async () => [{ refunded: 0 }] }) })),
    insert: vi.fn(() => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            state.inserts.push(v);
            return [{ id: state.inserts.length }];
          },
        }),
      }),
    })),
  };
  const withTransaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => {
    state.txCalls++;
    if (state.txFailuresLeft > 0) {
      state.txFailuresLeft--;
      throw new Error("connection terminated unexpectedly");
    }
    return fn(tx);
  });
  const db = {
    select: vi.fn(() => ({ from: () => ({ where: () => ({ limit: async () => state.original }) }) })),
  };
  const raiseAlert = vi.fn(async () => ({ paged: false, findingRecorded: true, systemAlertWritten: true }));
  return { state, tx, withTransaction, db, raiseAlert };
});

vi.mock("../../server/db", () => ({ db: h.db, withTransaction: h.withTransaction }));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: h.raiseAlert }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/credits", () => ({ creditService: { addCredits: vi.fn(async () => undefined) } }));

import { refundPoolDebit } from "../../server/services/creditPool";

const args = { organizationId: 7, originalEventId: "residential:comps:org:7:abc", amountCents: 20, reason: "no data" };

beforeEach(() => {
  h.state.txFailuresLeft = 0;
  h.state.original = [{ amountCents: -20, postedBy: "system:credit-pool", postedAt: new Date() }];
  h.state.inserts = [];
  h.state.txCalls = 0;
  h.raiseAlert.mockClear();
});

describe("refundPoolDebit never loses a refund silently", () => {
  it("vacuity: a refund that writes says so and raises nothing", async () => {
    const out = await refundPoolDebit(args);
    expect(out).toBe("refunded");
    expect(h.state.inserts).toHaveLength(1);
    expect(h.state.inserts[0].externalEventId).toBe(`${args.originalEventId}:refund`);
    expect(h.raiseAlert).not.toHaveBeenCalled();
  });

  it("one transient failure is retried and the refund is written once", async () => {
    h.state.txFailuresLeft = 1;
    const out = await refundPoolDebit(args);
    expect(out).toBe("refunded");
    expect(h.state.txCalls).toBe(2);
    expect(h.state.inserts).toHaveLength(1);
    expect(h.raiseAlert).not.toHaveBeenCalled();
  });

  it("a refund that keeps failing is raised with the keys to redo it, and returns failed", async () => {
    h.state.txFailuresLeft = 99;
    const out = await refundPoolDebit({ ...args, refundKey: "k-part-1" });
    expect(out).toBe("failed");
    expect(h.state.inserts).toHaveLength(0);
    expect(h.raiseAlert).toHaveBeenCalledTimes(1);
    const alert = (h.raiseAlert.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(alert.severity).toBe("warning");
    expect(alert.dedupeKey).toBe("k-part-1");
    expect(alert.organizationId).toBe(7);
    expect(alert.metadata).toMatchObject({
      organizationId: 7,
      originalEventId: args.originalEventId,
      refundKey: "k-part-1",
      amountCents: 20,
    });
  });

  it("a missing original debit is nothing to refund, not a failure", async () => {
    h.state.original = [];
    const out = await refundPoolDebit(args);
    expect(out).toBe("nothing_to_refund");
    expect(h.raiseAlert).not.toHaveBeenCalled();
  });

  it("a zero amount writes and raises nothing", async () => {
    const out = await refundPoolDebit({ ...args, amountCents: 0 });
    expect(out).toBe("nothing_to_refund");
    expect(h.state.txCalls).toBe(0);
    expect(h.raiseAlert).not.toHaveBeenCalled();
  });
});
