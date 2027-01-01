/**
 * The daily statement delivery job: once a day, every lender still serviced,
 * and one lender's trouble does not stop the rest (real run log and job lock).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("statementDeliveryJob.realdb.test.ts");

const H = vi.hoisted(() => ({ tick: () => undefined as void, lenders: [1, 2, 3], worked: [] as number[], breaks: 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/periodicStatements/redelivery", () => ({
  redeliverStatements: async (orgId: number) => {
    if (orgId === H.breaks) throw new Error("this lender's read failed");
    H.worked.push(orgId);
    return 0;
  },
}));
vi.mock("../../server/services/borrower/servicingPhase", () => ({ orgsStillServiced: async () => H.lenders }));
vi.mock("../../server/utils/jobRuntime", async (original) => ({
  ...(await original<typeof import("../../server/utils/jobRuntime")>()),
  trackInterval: (fn: () => void) => { H.tick = fn; },
}));

describe.runIf(realDbAvailable)("the daily statement delivery job", () => {
  const rows = async (query: import("drizzle-orm").SQL) => (await (await import("../../server/db")).db.execute(query)).rows;
  const runLog = async () => {
    const { sql } = await import("drizzle-orm");
    const found = await rows(sql`SELECT status FROM job_health_logs WHERE job_name = 'periodic_statement_delivery' AND run_started_at > '2098-01-01' ORDER BY run_started_at`);
    return found.map((r) => String(r.status));
  };
  const forget = async () => {
    const { sql } = await import("drizzle-orm");
    await rows(sql`DELETE FROM job_health_logs WHERE job_name = 'periodic_statement_delivery' AND run_started_at > '2098-01-01'`);
  };
  /** One hourly tick, run to its end. Returns whether the job ran. */
  const tickAt = async (at: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(at) - Date.now());
    const before = (await runLog()).length;
    H.tick();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if ((await runLog()).length > before) return true;
    }
    return false;
  };

  beforeEach(async () => {
    await forget();
    H.worked = [];
    H.breaks = 0;
    (await import("../../server/jobs/periodicStatementsJob")).startPeriodicStatementDeliveryJob();
  });
  afterAll(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    await forget();
    setSimulatedClockOffset(0);
    await (await import("../../server/db")).pool.end();
  });

  it("runs once a day, for every lender", async () => {
    expect(await tickAt("2098-12-29T10:00:00Z")).toBe(true);
    expect(H.worked).toEqual([1, 2, 3]);
    expect(await tickAt("2098-12-29T11:00:00Z")).toBe(false);
    expect(await tickAt("2098-12-30T10:00:00Z")).toBe(true);
    expect(H.worked).toHaveLength(6);
  }, 30_000);

  it("a lender that breaks it is recorded, and the others are still worked through", async () => {
    H.breaks = 2;
    expect(await tickAt("2099-01-05T10:00:00Z")).toBe(true);
    expect(H.worked).toEqual([1, 3]);
    expect(await runLog()).toEqual(["failed"]);
  }, 30_000);
});
