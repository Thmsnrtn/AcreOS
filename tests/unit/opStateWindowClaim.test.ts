/**
 * claimOpStateWindow's reading of the database's answer, over stub handles.
 * (The statement's own semantics — one winner of N, window edges — are pinned
 * on PostgreSQL in alertSpineDurableDedupe.realdb.test.ts.)
 *
 * A win is exactly one RETURNING row. A loss is zero rows AND a stored row to
 * point at. Everything else is "not a PostgreSQL answer" and comes back null
 * so the alert spine fires instead of suppressing a page on a guess.
 */
import { describe, expect, it, vi } from "vitest";
import { claimOpStateWindow } from "../../server/services/operationalState";

const CLAIM = { namespace: "alert_spine" as const, key: "alert_spine.page.x", nowMs: 2_000_000, windowMs: 1_000 };

function handle(execute: unknown, stored: Array<Record<string, unknown>> = []) {
  const limit = vi.fn().mockResolvedValue(stored);
  return {
    execute: vi.fn().mockImplementation(async () => execute),
    select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
  } as never;
}

describe("claimOpStateWindow: reading the answer", () => {
  it("one RETURNING row is a win", async () => {
    expect(await claimOpStateWindow(handle({ rows: [{ value: "2000000" }] }), CLAIM)).toEqual({ claimed: true, priorMs: null });
  });

  it("no row written plus a stored row is a loss that reports the stored time", async () => {
    const h = handle({ rows: [] }, [{ namespace: "alert_spine", key: CLAIM.key, value: "1999500" }]);
    expect(await claimOpStateWindow(h, CLAIM)).toEqual({ claimed: false, priorMs: 1_999_500 });
  });

  it("no row written and NO stored row is not a PostgreSQL answer: null, so the caller fires", async () => {
    expect(await claimOpStateWindow(handle({ rows: [] }, []), CLAIM)).toBeNull();
  });

  it("a stored row in another namespace does not make it a loss", async () => {
    const h = handle({ rows: [] }, [{ namespace: "dial", key: CLAIM.key, value: "1999500" }]);
    expect(await claimOpStateWindow(h, CLAIM)).toBeNull();
  });

  it("anything that is not a one-or-zero row array is null", async () => {
    for (const reply of [undefined, null, {}, { rows: "x" }, { rows: [{}, {}] }, []]) {
      expect(await claimOpStateWindow(handle(reply), CLAIM), JSON.stringify(reply)).toBeNull();
    }
  });

  it("an unparseable stored value is a loss with an unknown time, not a crash", async () => {
    const h = handle({ rows: [] }, [{ namespace: "alert_spine", key: CLAIM.key, value: "not-a-number" }]);
    expect(await claimOpStateWindow(h, CLAIM)).toEqual({ claimed: false, priorMs: null });
  });
});
