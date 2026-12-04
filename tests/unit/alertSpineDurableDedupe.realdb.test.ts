/**
 * Alert spine durable dedupe — on PostgreSQL.
 *
 * The window claim is one conditional upsert on operational_state. Whether
 * exactly one of several concurrent callers wins, and whether the WHERE on
 * the conflict branch really reads the stored time, are properties of the
 * database; a mock cannot evaluate either. The spine is then driven end to
 * end over the real table: a restart inside the window must not re-page.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("alertSpineDurableDedupe.realdb.test.ts");

const suffix = randomUUID().replace(/-/g, "").slice(0, 12);
const source = `spine_durable_${suffix}`;
const WINDOW = 60 * 60 * 1000;

describe.runIf(realDbAvailable)("alert spine durable dedupe on PostgreSQL", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  const notifyOnCall = vi.fn().mockResolvedValue({});
  const sendSolenePage = vi.fn().mockResolvedValue({});

  /** A fresh copy of the spine over the same database — a restarted process. */
  async function bootSpine() {
    vi.resetModules();
    vi.doMock("../../server/services/oncall", () => ({ notifyOnCall }));
    vi.doMock("../../server/services/solene/pagerService", () => ({ sendSolenePage }));
    return import("../../server/services/alertSpine");
  }

  async function stateRows(likePattern: string) {
    const { db } = await import("../../server/db");
    const { operationalState } = await import("@shared/schema");
    const { like } = await import("drizzle-orm");
    return db.select().from(operationalState).where(like(operationalState.key, likePattern));
  }

  async function systemAlertCount() {
    const { db } = await import("../../server/db");
    const { systemAlerts } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    return (await db.select().from(systemAlerts).where(eq(systemAlerts.type, source))).length;
  }

  beforeEach(() => {
    notifyOnCall.mockClear();
    sendSolenePage.mockClear();
  });

  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
    vi.doUnmock("../../server/services/oncall");
    vi.doUnmock("../../server/services/solene/pagerService");
  });

  afterAll(async () => {
    vi.resetModules();
    const { db } = await import("../../server/db");
    const { operationalState, systemAlerts, domainAuditFindings } = await import("@shared/schema");
    const { eq, like } = await import("drizzle-orm");
    await db.delete(operationalState).where(like(operationalState.key, `%${suffix}%`));
    await db.delete(systemAlerts).where(eq(systemAlerts.type, source));
    await db.delete(domainAuditFindings).where(eq(domainAuditFindings.detector, source));
  });

  it("of eight concurrent claims for one key exactly one wins", async () => {
    const { db } = await import("../../server/db");
    const { claimOpStateWindow } = await import("../../server/services/operationalState");
    const key = `alert_spine.page.race_${suffix}`;
    const nowMs = 1_800_000_000_000;
    const outs = await Promise.all(
      Array.from({ length: 8 }, () =>
        claimOpStateWindow(db, { namespace: "alert_spine", key, nowMs, windowMs: WINDOW }),
      ),
    );
    expect(outs.every((o) => o !== null)).toBe(true);
    expect(outs.filter((o) => o?.claimed)).toHaveLength(1);
    const rows = await stateRows(key);
    expect(rows).toHaveLength(1);
    expect(rows[0].value).toBe(String(nowMs));
    expect(rows[0].namespace).toBe("alert_spine");
  });

  it("a claim inside the window loses and reports the stored time; at the window's end it wins", async () => {
    const { db } = await import("../../server/db");
    const { claimOpStateWindow } = await import("../../server/services/operationalState");
    const key = `alert_spine.page.edge_${suffix}`;
    const t0 = 1_800_000_000_000;
    const claim = (nowMs: number) =>
      claimOpStateWindow(db, { namespace: "alert_spine", key, nowMs, windowMs: WINDOW });

    expect(await claim(t0)).toEqual({ claimed: true, priorMs: null });
    expect(await claim(t0 + WINDOW - 1)).toEqual({ claimed: false, priorMs: t0 });
    // The losing claim must not have moved the stored time.
    expect((await stateRows(key))[0].value).toBe(String(t0));
    expect(await claim(t0 + WINDOW)).toEqual({ claimed: true, priorMs: null });
    expect((await stateRows(key))[0].value).toBe(String(t0 + WINDOW));
  });

  it("the same key in another namespace is a different window", async () => {
    const { db } = await import("../../server/db");
    const { claimOpStateWindow } = await import("../../server/services/operationalState");
    const key = `alert_spine.page.ns_${suffix}`;
    const nowMs = 1_800_000_000_000;
    expect((await claimOpStateWindow(db, { namespace: "alert_spine", key, nowMs, windowMs: WINDOW }))?.claimed).toBe(true);
    expect((await claimOpStateWindow(db, { namespace: "dial", key, nowMs, windowMs: WINDOW }))?.claimed).toBe(true);
  });

  it("prune removes only this namespace's expired windows", async () => {
    const { db } = await import("../../server/db");
    const { claimOpStateWindow, pruneOpStateWindows, upsertOpState } = await import(
      "../../server/services/operationalState"
    );
    // Far in the future, so nothing another test or process wrote is "expired"
    // relative to it except the row this test plants.
    const t0 = 1_800_000_000_000;
    const expired = `alert_spine.page.prune_old_${suffix}`;
    const live = `alert_spine.page.prune_live_${suffix}`;
    const foreign = `gate_watcher.state.prune_${suffix}`;
    await claimOpStateWindow(db, { namespace: "alert_spine", key: expired, nowMs: 1, windowMs: WINDOW });
    await claimOpStateWindow(db, { namespace: "alert_spine", key: live, nowMs: t0, windowMs: WINDOW });
    await upsertOpState(db, { namespace: "gate_watcher", key: foreign, value: "1", valueType: "number" });

    await pruneOpStateWindows(db, { namespace: "alert_spine", nowMs: 1 + WINDOW, windowMs: WINDOW });

    expect(await stateRows(expired)).toHaveLength(0);
    expect(await stateRows(live)).toHaveLength(1);
    expect(await stateRows(foreign)).toHaveLength(1);
  });

  it("END TO END: a restart inside the window does not re-page; after the window it pages again", async () => {
    const input = {
      severity: "critical" as const,
      source,
      title: "Durable dedupe proof",
      detail: "Raised by alertSpineDurableDedupe.realdb.test.ts.",
      dedupeKey: "restart",
    };

    const first = await (await bootSpine()).raiseAlert(input);
    expect(first).toEqual({ paged: true, findingRecorded: true, systemAlertWritten: true });
    expect(await stateRows(`alert_spine.%.${source}:restart`)).toHaveLength(2);

    // Restart.
    const second = await (await bootSpine()).raiseAlert(input);
    expect(second).toEqual({ paged: false, findingRecorded: true, systemAlertWritten: false });
    expect(notifyOnCall).toHaveBeenCalledTimes(1);
    expect(sendSolenePage).toHaveBeenCalledTimes(1);
    expect(await systemAlertCount()).toBe(1);

    // Restart again, an hour and a minute later on the one clock.
    const spine = await bootSpine();
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(WINDOW + 60_000);
    const third = await spine.raiseAlert(input);
    expect(third.paged).toBe(true);
    expect(third.systemAlertWritten).toBe(true);
    expect(notifyOnCall).toHaveBeenCalledTimes(2);
    expect(await systemAlertCount()).toBe(2);
  });
});
