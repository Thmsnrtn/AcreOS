/**
 * The monthly statement job catches up after a restart, and never writes or
 * emails twice (real database, real job lock and run log). SYNTHETIC data.
 *
 * It used to run only when an hourly tick landed in the 09:00 UTC hour on the
 * 1st. A deploy across that hour skipped every borrower for the month.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("periodicStatementsCatchUp.realdb.test.ts");

const H = vi.hoisted(() => ({
  tick: null as null | (() => void),
  options: undefined as undefined | { initialDelayMs?: number },
  lenders: [] as number[],
  runs: 0,
  sendEmail: vi.fn(),
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: H.sendEmail } }));
vi.mock("../../server/services/borrower/servicingPhase", async (original) => ({
  ...(await original<typeof import("../../server/services/borrower/servicingPhase")>()),
  orgsStillServiced: async () => {
    H.runs += 1;
    return H.lenders;
  },
}));
vi.mock("../../server/utils/jobRuntime", async (original) => ({
  ...(await original<typeof import("../../server/utils/jobRuntime")>()),
  trackInterval: (fn: () => void, _ms: number, options?: { initialDelayMs?: number }) => {
    H.tick = fn;
    H.options = options;
  },
}));

const JOB = "periodic_statements_monthly";
const tag = `catch${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("monthly statements catch up", () => {
  let lender: import("../helpers/statementLoan").StatementLender;

  async function rows(query: import("drizzle-orm").SQL) {
    const { db } = await import("../../server/db");
    return (await db.execute(query)).rows;
  }
  async function runLog(): Promise<string[]> {
    const { sql } = await import("drizzle-orm");
    return (await rows(sql`SELECT status FROM job_health_logs WHERE job_name = ${JOB} AND run_started_at > '2098-01-01' ORDER BY run_started_at`)).map(
      (r) => String(r.status),
    );
  }
  async function forgetRuns() {
    const { sql } = await import("drizzle-orm");
    await rows(sql`DELETE FROM job_health_logs WHERE job_name = ${JOB} AND run_started_at > '2098-01-01'`);
  }
  async function statements() {
    const { sql } = await import("drizzle-orm");
    return rows(
      sql`SELECT loan_id, cycle_start::text AS cycle, delivery_status AS status FROM periodic_statements WHERE organization_id = ${lender.orgId} ORDER BY loan_id`,
    );
  }
  /** One hourly tick at `at`, run to its end. Returns whether the job ran. */
  async function tickAt(at: string): Promise<boolean> {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(at) - Date.now());
    const before = (await runLog()).length;
    H.tick!();
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if ((await runLog()).length > before) return true;
    }
    return false;
  }
  const emailKeys = () => H.sendEmail.mock.calls.map(([o]) => o.idempotencyKey);

  beforeAll(async () => {
    const { seedStatementLender } = await import("../helpers/statementLoan");
    lender = await seedStatementLender(tag, new Date("2098-01-01T00:00:00Z"));
    const { startPeriodicStatementsMonthlyJob } = await import("../../server/jobs/periodicStatementsJob");
    startPeriodicStatementsMonthlyJob();
  }, 60_000);

  beforeEach(async () => {
    const { sql } = await import("drizzle-orm");
    await forgetRuns();
    await rows(sql`DELETE FROM periodic_statements WHERE organization_id = ${lender.orgId}`);
    H.lenders = [lender.orgId];
    H.runs = 0;
    H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m", attempts: 1 });
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    const { removeStatementLender } = await import("../helpers/statementLoan");
    setSimulatedClockOffset(0);
    if (lender) {
      await forgetRuns();
      await removeStatementLender(lender.orgId);
    }
    await pool.end();
  });

  it("first ticks minutes after a start, so frequent deploys cannot starve it", () => {
    expect(H.options?.initialDelayMs).toBeLessThanOrEqual(10 * 60 * 1000);
  });

  it("a missed 1st is made up on the 3rd: one statement and one email per loan, once", async () => {
    expect(await tickAt("2098-12-03T14:20:00Z")).toBe(true);
    const issued = await statements();
    expect(issued).toHaveLength(2);
    expect(issued.every((s) => s.cycle === "2098-11-01" && s.status === "sent")).toBe(true);
    expect(H.sendEmail).toHaveBeenCalledTimes(2);

    // The next hour, and another machine after a restart, leave it alone.
    expect(await tickAt("2098-12-03T15:20:00Z")).toBe(false);
    expect(H.runs).toBe(1);
    expect(await runLog()).toEqual(["success"]);

    // Even if the run repeats anyway, nobody gets a second statement or email.
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    const again = await generateStatementsForCycle(lender.orgId, new Date("2098-11-30T00:00:00Z"));
    expect(again.statementsGenerated).toBe(0);
    expect(await statements()).toEqual(issued);
    expect(H.sendEmail).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("does nothing before 09:00 on the 1st or after the 28th", async () => {
    expect(await tickAt("2098-12-01T08:59:00Z")).toBe(false);
    expect(await tickAt("2098-12-29T09:00:00Z")).toBe(false);
    expect(await statements()).toEqual([]);
  }, 30_000);

  it("a restart between issuing and emailing: the next run sends the one email owed", async () => {
    const { sql } = await import("drizzle-orm");
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    const november = new Date("2098-11-30T00:00:00Z");
    await generateStatementsForCycle(lender.orgId, november);
    const firstKeys = emailKeys();
    await rows(sql`UPDATE periodic_statements SET delivery_status = 'pending' WHERE organization_id = ${lender.orgId} AND loan_id = ${lender.noteId}`);
    H.sendEmail.mockClear();

    await generateStatementsForCycle(lender.orgId, november);
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    // The same key, so if the first email did leave, the send boundary refuses this one.
    expect(firstKeys).toContain(emailKeys()[0]);
    expect((await statements()).every((s) => s.status === "sent")).toBe(true);
  }, 30_000);

  it("two workers at once: one statement per loan, one email key per statement", async () => {
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    const november = new Date("2098-11-30T00:00:00Z");
    const runs = await Promise.all([1, 2, 3].map(() => generateStatementsForCycle(lender.orgId, november)));
    expect(runs.flatMap((r) => r.errors)).toEqual([]);
    expect(runs.reduce((n, r) => n + r.statementsGenerated, 0)).toBe(2);
    expect(await statements()).toHaveLength(2);
    expect(new Set(emailKeys()).size).toBe(2);
    expect(emailKeys()).not.toContain(undefined);
  }, 30_000);

  it("a loan added after the 1st gets no statement for the month before", async () => {
    const { sql } = await import("drizzle-orm");
    const { seedOriginatedNote } = await import("../helpers/statementLoan");
    const added = await seedOriginatedNote(lender.orgId, null, new Date("2098-12-02T00:00:00Z"));
    try {
      const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
      await generateStatementsForCycle(lender.orgId, new Date("2098-11-30T00:00:00Z"), { loansAsOf: new Date("2098-12-01T09:00:00Z") });
      expect((await statements()).map((s) => s.loan_id).sort()).toEqual([lender.noteId, lender.acquiredId].sort());
    } finally {
      await rows(sql`DELETE FROM notes WHERE id = ${Number(added)}`);
    }
  }, 30_000);

  it("a run that failed for a lender is recorded as failed and tried again the next day, not the next hour", async () => {
    H.lenders = [2 ** 40, lender.orgId]; // no such id: every read for it throws
    expect(await tickAt("2099-02-02T10:00:00Z")).toBe(true);
    expect(await runLog()).toEqual(["failed"]);
    expect(await statements()).toHaveLength(2); // the others still got theirs
    expect(await tickAt("2099-02-02T11:00:00Z")).toBe(false);
    expect(await tickAt("2099-02-03T10:00:00Z")).toBe(true);
    expect(await statements()).toHaveLength(2);
    expect(H.sendEmail).toHaveBeenCalledTimes(2);
  }, 30_000);
});
