/**
 * Alert spine — the dedupe window is durable, not process memory.
 *
 * Before this, the spine kept its page window and its system_alerts window in
 * two module-level Maps. A restart emptied them and every process had its
 * own, so a deploy in the middle of an incident re-paged every still-firing
 * condition, and web + worker each paged for the same one.
 *
 * What is pinned here, against a stateful stand-in for the durable claim
 * (the claim's own semantics run on PostgreSQL in
 * alertSpineDurableDedupe.realdb.test.ts):
 *
 *   1. a restart inside the window does not re-page and does not write a
 *      second system_alerts row;
 *   2. a second process raising the same condition does not page;
 *   3. the window still expires — the same condition pages again after it;
 *   4. the page and system_alerts channels hold separate windows;
 *   5. FAIL-OPEN: a claim that throws, hangs, or answers in an unknown shape
 *      never suppresses the page — the in-process window takes over, so the
 *      cost of a database outage is a duplicate page, never a missed one;
 *   6. a lost claim adopts the stored time, so both windows expire together.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Inserted = Record<string, unknown>;

interface Claim {
  namespace: string;
  key: string;
  nowMs: number;
  windowMs: number;
}

/** The durable store: survives vi.resetModules(), like a database does. */
let store: Map<string, number>;
let claimMode: "ok" | "throw" | "hang" | "unknown";
let claimCalls: Claim[];
let insertCalls: Inserted[];
let notifyOnCall: ReturnType<typeof vi.fn>;
let sendSolenePage: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.fn>;
let nowMs: number;

const systemAlertInserts = () => insertCalls.filter((v) => "message" in v && "type" in v);

/** Loads a fresh copy of the spine — a new process over the same store. */
async function bootProcess() {
  vi.resetModules();
  vi.doMock("../../server/db", () => ({
    db: {
      insert: () => ({
        values: (vals: Inserted) => {
          insertCalls.push(vals);
          const p: any = Promise.resolve([]);
          p.onConflictDoUpdate = () => Promise.resolve([]);
          p.returning = () => Promise.resolve([{ id: insertCalls.length }]);
          return p;
        },
      }),
    },
  }));
  vi.doMock("../../server/utils/logger", () => ({
    logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
  }));
  vi.doMock("../../server/utils/clock", () => ({
    clock: { nowMs: () => nowMs, now: () => new Date(nowMs) },
  }));
  vi.doMock("../../server/services/oncall", () => ({ notifyOnCall }));
  vi.doMock("../../server/services/solene/pagerService", () => ({ sendSolenePage }));
  vi.doMock("../../server/services/operationalState", () => ({
    claimOpStateWindow: vi.fn(async (_handle: unknown, claim: Claim) => {
      claimCalls.push(claim);
      if (claimMode === "throw") throw new Error("connection refused");
      if (claimMode === "hang") return new Promise(() => undefined);
      if (claimMode === "unknown") return null;
      const id = `${claim.namespace}|${claim.key}`;
      const prior = store.get(id) ?? null;
      if (prior != null && prior > claim.nowMs - claim.windowMs) {
        return { claimed: false, priorMs: prior };
      }
      store.set(id, claim.nowMs);
      return { claimed: true, priorMs: prior };
    }),
    pruneOpStateWindows: vi.fn(async () => undefined),
  }));
  return import("../../server/services/alertSpine");
}

const input = {
  severity: "critical" as const,
  source: "durable_dedupe_test",
  title: "Something broke",
  detail: "It is broken in a specific way.",
  dedupeKey: "thing:broken",
};

describe("alert spine: durable dedupe window", () => {
  beforeEach(() => {
    store = new Map();
    claimMode = "ok";
    claimCalls = [];
    insertCalls = [];
    nowMs = 1_800_000_000_000;
    warn = vi.fn();
    notifyOnCall = vi.fn().mockResolvedValue({});
    sendSolenePage = vi.fn().mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("a restart inside the window does not re-page or re-write system_alerts", async () => {
    const before = await bootProcess();
    const first = await before.raiseAlert(input);
    expect(first.paged).toBe(true);
    expect(first.systemAlertWritten).toBe(true);

    // Restart: a new module instance, empty in-process windows, same store.
    nowMs += 5 * 60 * 1000;
    const after = await bootProcess();
    const second = await after.raiseAlert(input);

    expect(second.paged).toBe(false);
    expect(second.systemAlertWritten).toBe(false);
    expect(notifyOnCall).toHaveBeenCalledTimes(1);
    expect(sendSolenePage).toHaveBeenCalledTimes(1);
    expect(systemAlertInserts()).toHaveLength(1);
    // The finding still passes through on every raise.
    expect(second.findingRecorded).toBe(true);
  });

  it("clearing the in-process windows (what a restart does) leaves the durable window standing", async () => {
    const spine = await bootProcess();
    expect(await spine.pageCriticalThrottled(input)).toBe(true);
    spine.__resetAlertSpineForTests();
    nowMs += 1000;
    expect(await spine.pageCriticalThrottled(input)).toBe(false);
    expect(notifyOnCall).toHaveBeenCalledTimes(1);
  });

  it("the window still expires: the same condition pages again after it", async () => {
    const before = await bootProcess();
    await before.raiseAlert(input);

    nowMs += before.ALERT_DEDUPE_WINDOW_MS - 1;
    const inside = await (await bootProcess()).raiseAlert(input);
    expect(inside.paged).toBe(false);

    nowMs += 1;
    const edge = await (await bootProcess()).raiseAlert(input);
    expect(edge.paged).toBe(true);
    expect(edge.systemAlertWritten).toBe(true);
    expect(notifyOnCall).toHaveBeenCalledTimes(2);
    expect(systemAlertInserts()).toHaveLength(2);
  });

  it("page and system_alerts hold separate windows, in the alert_spine namespace", async () => {
    const spine = await bootProcess();
    // A warning takes only the system_alerts window…
    const warning = await spine.raiseAlert({ ...input, severity: "warning" });
    expect(warning.paged).toBe(false);
    expect(warning.systemAlertWritten).toBe(true);

    // …so a critical for the same condition, from a fresh process, still pages
    // while the system_alerts row stays deduped.
    nowMs += 1000;
    const critical = await (await bootProcess()).raiseAlert(input);
    expect(critical.paged).toBe(true);
    expect(critical.systemAlertWritten).toBe(false);

    expect(new Set(claimCalls.map((c) => c.namespace))).toEqual(new Set(["alert_spine"]));
    const keys = new Set(claimCalls.map((c) => c.key));
    expect(keys).toEqual(
      new Set([
        "alert_spine.page.durable_dedupe_test:thing:broken",
        "alert_spine.system_alert.durable_dedupe_test:thing:broken",
      ]),
    );
    expect(keys.size).toBe(2);
  });

  it("a different condition is not suppressed by another one's window", async () => {
    const spine = await bootProcess();
    await spine.raiseAlert(input);
    const other = await spine.raiseAlert({ ...input, dedupeKey: "other:condition" });
    expect(other.paged).toBe(true);
  });

  it("FAIL-OPEN: a claim that throws still pages, then the in-process window dedupes", async () => {
    claimMode = "throw";
    const spine = await bootProcess();
    const first = await spine.raiseAlert(input);
    expect(first.paged).toBe(true);
    expect(first.systemAlertWritten).toBe(true);
    expect(warn).toHaveBeenCalled();

    nowMs += 1000;
    const second = await spine.raiseAlert(input);
    expect(second.paged).toBe(false);
    expect(notifyOnCall).toHaveBeenCalledTimes(1);
  });

  it("FAIL-OPEN: a claim that answers in an unknown shape still pages", async () => {
    claimMode = "unknown";
    const spine = await bootProcess();
    expect((await spine.raiseAlert(input)).paged).toBe(true);
  });

  it("FAIL-OPEN: a claim that hangs is abandoned after the timeout and the page goes out", async () => {
    claimMode = "hang";
    const spine = await bootProcess();
    vi.useFakeTimers();
    const pending = spine.pageCriticalThrottled(input);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(3_000 - 1);
    expect(settled).toBe(false);
    expect(notifyOnCall).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(true);
    expect(notifyOnCall).toHaveBeenCalledTimes(1);
  });

  it("a lost claim adopts the stored time, so both windows expire together", async () => {
    const first = await bootProcess();
    const firedAt = nowMs;
    await first.pageCriticalThrottled(input);

    // Second process loses the claim 40 minutes in.
    nowMs = firedAt + 40 * 60 * 1000;
    const second = await bootProcess();
    expect(await second.pageCriticalThrottled(input)).toBe(false);
    const callsAfterLoss = claimCalls.length;

    // 59 minutes after the ORIGINAL fire: still inside, answered in-process.
    nowMs = firedAt + 59 * 60 * 1000;
    expect(await second.pageCriticalThrottled(input)).toBe(false);
    expect(claimCalls).toHaveLength(callsAfterLoss);

    // 60 minutes after the original fire the window is over — it must not be
    // held until 60 minutes after the lost claim.
    nowMs = firedAt + second.ALERT_DEDUPE_WINDOW_MS;
    expect(await second.pageCriticalThrottled(input)).toBe(true);
    expect(notifyOnCall).toHaveBeenCalledTimes(2);
  });
});
