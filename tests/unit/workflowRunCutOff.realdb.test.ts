/**
 * A workflow run that a restart cuts off does not stay "running" for good.
 * Between two steps it goes on from where it was. In the middle of a step it
 * ends as failed, says which step, and never does that step again. A run that
 * is still being worked on is left alone, however long its step takes.
 *
 * Before: the row kept "running" for ever, and nothing looked at it.
 *
 * Real database and engine; the email provider is replaced. A worker "dies"
 * here by never getting an answer from the call it is in, so what it would do
 * next if it woke up is tested too. The sweep is run on a day in 1938, and only
 * this file's runs are given a lease that old, so it reaches no other file's.
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { WorkflowAction } from "@shared/schema";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("workflowRunCutOff.realdb.test.ts");

const H = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: H.sendEmail } }));

const tag = `wcut${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const LONG_AGO = new Date("1938-04-24T00:00:00Z");
const MINUTE = 60_000;

describe.runIf(realDbAvailable)("a workflow run cut off by a restart (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let engine: typeof import("../../server/services/workflow-engine").workflowEngine;
  let setOffset: typeof import("../../server/utils/clock").setSimulatedClockOffset;
  let orgId = 0;
  const sent = { success: true, messageId: "m", attempts: 1 };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    ({ storage } = await import("../../server/storage"));
    ({ workflowEngine: engine } = await import("../../server/services/workflow-engine"));
    ({ setSimulatedClockOffset: setOffset } = await import("../../server/utils/clock"));
    [{ id: orgId }] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-u` }).returning();
  }, 120_000);

  beforeEach(() => {
    H.sendEmail.mockReset().mockResolvedValue(sent);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setOffset(0);
  });

  afterAll(async () => {
    if (!db) return;
    await db.execute(sql`DELETE FROM workflow_runs WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id = ${orgId})`);
    await deleteOrgRows(db, [orgId]);
    await db.delete(s.organizations).where(eq(s.organizations.id, orgId));
    await (await import("../../server/db")).pool.end();
  }, 120_000);

  const mail = (id: string): WorkflowAction => ({ id, type: "send_email", config: { to: "ada@example.test", subject: `${id} {{name}}`, body: "hello" } });
  const wait = (delayMinutes: number): WorkflowAction => ({ id: "wait", type: "delay", config: { delayMinutes } });
  const make = (actions: WorkflowAction[]) => storage.createWorkflow({ organizationId: orgId, name: tag, trigger: { event: "lead.created" }, actions, isActive: true });
  const start = (wf: Awaited<ReturnType<typeof make>>) => engine.executeWorkflow(wf, { event: "lead.created", data: { name: "Ada" } });
  const row = async (id: number) => (await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, id)))[0];
  const rowOf = async (workflowId: number) => (await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.workflowId, workflowId)))[0];
  const subjects = () => H.sendEmail.mock.calls.map(([m]) => m.subject);
  const statuses = (r: Awaited<ReturnType<typeof row>>) => r.executionLog?.map((e) => e.status);
  const lapse = (id: number) => db.update(s.workflowRuns).set({ resumeAt: LONG_AGO }).where(eq(s.workflowRuns.id, id));
  const sweep = (now = LONG_AGO) => engine.resumeDueWorkflowRuns(25, now);

  /** Start a run whose worker stops for good at the first write that matches, before it is made. */
  async function dieAtWrite(wf: Awaited<ReturnType<typeof make>>, at: (u: { executionLog?: Array<{ status: string }> | null }) => boolean) {
    const real = storage.updateWorkflowRun.bind(storage);
    const reached = Promise.withResolvers<void>();
    const spy = vi.spyOn(storage, "updateWorkflowRun").mockImplementation((id, u, worker) => {
      if (!at(u)) return real(id, u, worker);
      reached.resolve();
      return new Promise(() => undefined);
    });
    void start(wf);
    await reached.promise;
    spy.mockRestore();
    const run = await rowOf(wf.id);
    expect(run.status).toBe("running");
    await lapse(run.id);
    return run.id;
  }

  it("between two steps: it goes on, with the steps and details it had, and repeats nothing", async () => {
    const wf = await make([mail("one"), mail("two"), mail("three")]);
    const id = await dieAtWrite(wf, (u) => u.executionLog?.[1].status === "running");
    await storage.updateWorkflow(wf.id, { actions: [mail("other")] }, orgId);
    await sweep();
    expect(subjects()).toEqual(["one Ada", "two Ada", "three Ada"]);
    const done = await row(id);
    expect(done).toMatchObject({ status: "completed", resumeAt: null, resumeState: null, error: null });
    expect(statuses(done)).toEqual(["completed", "completed", "completed"]);
  });

  it("before its first step, and after its last", async () => {
    const first = await dieAtWrite(await make([mail("one")]), (u) => u.executionLog?.[0].status === "running");
    const last = await dieAtWrite(await make([mail("two")]), (u) => (u as { status?: string }).status === "completed");
    expect(subjects()).toEqual(["two Ada"]);
    await sweep();
    expect(subjects()).toEqual(["two Ada", "one Ada"]);
    expect([(await row(first)).status, (await row(last)).status]).toEqual(["completed", "completed"]);
  });

  it("in a short wait: it waits again and goes on", async () => {
    const id = await dieAtWrite(await make([wait(0.005), mail("after")]), (u) => u.executionLog?.[0].status === "completed");
    expect(statuses(await row(id))).toEqual(["running", "pending"]);
    await sweep();
    expect(subjects()).toEqual(["after Ada"]);
    expect((await row(id)).status).toBe("completed");
  });

  it("picked up after a long wait but not yet started: the steps after the wait run", async () => {
    const run = await start(await make([mail("one"), wait(3 * 1440), mail("two")]));
    expect(run.status).toBe("waiting");
    expect((await storage.claimWaitingWorkflowRun(run.id))!.resumeAt!.getTime()).toBeGreaterThan(Date.now() + 4 * MINUTE);
    await lapse(run.id);
    await sweep();
    expect(subjects()).toEqual(["one Ada", "two Ada"]);
    expect(statuses(await row(run.id))).toEqual(["completed", "completed", "completed"]);
  });

  it("in the middle of a step: it ends, names the step, and the step is not done again, even if the old worker wakes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const wf = await make([mail("one"), mail("two"), mail("three")]);
    const inTwo = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<typeof sent>();
    H.sendEmail.mockResolvedValueOnce(sent).mockImplementationOnce(() => {
      inTwo.resolve();
      return answer.promise;
    });
    const working = start(wf);
    await inTwo.promise;
    const { id } = await rowOf(wf.id);
    await lapse(id);
    expect(await sweep()).toMatchObject({ resumed: 0, failed: 1 });

    const ended = await row(id);
    expect(ended).toMatchObject({ status: "failed", resumeAt: null, resumeState: null });
    expect(ended.completedAt).not.toBeNull();
    expect(ended.error).toBe(
      "Step 2 (send email) was cut off by a restart, so we can't say if it was done. Check before you do it yourself. It was not tried again, and no step after it ran.",
    );
    expect(statuses(ended)).toEqual(["completed", "failed", "skipped"]);

    // The old worker learns at its next beat that the run is gone, and stops saying it has it.
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0), { timeout: 20_000, interval: 50 });
    answer.resolve(sent);
    await working;
    await sweep();
    expect(subjects()).toEqual(["one Ada", "two Ada"]);
    expect(await row(id)).toEqual(ended);
  });

  it("a worker that was only asleep between two steps does not start the next one once the run is another's", async () => {
    const wf = await make([mail("one"), mail("two")]);
    const real = storage.updateWorkflowRun.bind(storage);
    const reached = Promise.withResolvers<void>();
    const wake = Promise.withResolvers<void>();
    let slept = false;
    vi.spyOn(storage, "updateWorkflowRun").mockImplementation(async (id, u, worker) => {
      if (!slept && u.executionLog?.[1].status === "running") {
        slept = true;
        reached.resolve();
        await wake.promise;
      }
      return real(id, u, worker);
    });
    const asleep = start(wf);
    await reached.promise;
    const { id } = await rowOf(wf.id);
    await lapse(id);
    await sweep();
    const done = await row(id);
    expect(done.status).toBe("completed");
    wake.resolve();
    await asleep;
    expect(subjects()).toEqual(["one Ada", "two Ada"]);
    expect(await row(id)).toEqual(done);
  });

  it("a sweep that loses the run while picking it up leaves it to the one that has it", async () => {
    const wf = await make([mail("one"), mail("two")]);
    const id = await dieAtWrite(wf, (u) => u.executionLog?.[1].status === "running");
    const real = storage.getWorkflowById.bind(storage);
    vi.spyOn(storage, "getWorkflowById").mockImplementationOnce(async (workflowId) => {
      await lapse(id);
      expect((await storage.claimLapsedWorkflowRun(LONG_AGO))?.id).toBe(id);
      return { ...(await real(workflowId))!, isActive: false };
    });
    await sweep();
    expect(await row(id)).toMatchObject({ status: "running", error: null });
  });

  it("two sweeps at the same moment: one of them gets it, and a waiting run is no part of this", async () => {
    const wf = await make([mail("one")]);
    const id = await dieAtWrite(wf, (u) => u.executionLog?.[0].status === "running");
    const [{ id: waiting }] = await db.insert(s.workflowRuns).values({ workflowId: wf.id, status: "waiting", resumeAt: new Date("1937-01-01T00:00:00Z") }).returning();
    let claims: Promise<Array<{ id: number } | undefined>> = Promise.resolve([]);
    await db.transaction(async (tx) => {
      await tx.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, id)).for("update");
      claims = Promise.all([storage.claimLapsedWorkflowRun(LONG_AGO), storage.claimLapsedWorkflowRun(LONG_AGO)]);
      // One waits for this transaction, the other for it or for the first.
      await vi.waitFor(async () => {
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const { rows } = await tx.execute(sql`
          SELECT a.pid FROM pg_stat_activity a
          WHERE pg_backend_pid() = ANY(pg_blocking_pids(a.pid))
             OR EXISTS (SELECT 1 FROM unnest(pg_blocking_pids(a.pid)) b WHERE pg_backend_pid() = ANY(pg_blocking_pids(b)))`);
        expect(rows).toHaveLength(2);
      }, { timeout: 20_000, interval: 50 });
    });
    expect((await claims).filter(Boolean).map((r) => r?.id)).toEqual([id]);
    await db.delete(s.workflowRuns).where(eq(s.workflowRuns.id, waiting));
  });

  it("one sweep takes over every run that was cut off", async () => {
    const ids = [];
    for (const n of ["a", "b"]) ids.push(await dieAtWrite(await make([mail(n)]), (u) => u.executionLog?.[0].status === "running"));
    await sweep();
    expect(subjects().sort()).toEqual(["a Ada", "b Ada"]);
    for (const id of ids) expect((await row(id)).status).toBe("completed");
  });

  it("its workflow turned off meanwhile: it ends there", async () => {
    const wf = await make([mail("one"), mail("two")]);
    const id = await dieAtWrite(wf, (u) => u.executionLog?.[1].status === "running");
    await storage.toggleWorkflow(orgId, wf.id, false);
    await sweep();
    expect(subjects()).toEqual(["one Ada"]);
    expect((await row(id)).status).toBe("stopped");
  });

  it("a step that takes longer than the lease is not mistaken for a dead one", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const wf = await make([mail("slow"), mail("next")]);
    const inStep = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<typeof sent>();
    H.sendEmail.mockImplementationOnce(() => {
      inStep.resolve();
      return answer.promise;
    });
    const working = start(wf);
    await inStep.promise;
    const { id, resumeAt } = await rowOf(wf.id);
    expect(resumeAt!.getTime()).toBeLessThanOrEqual(Date.now() + 5 * MINUTE);

    setOffset(4 * MINUTE);
    vi.advanceTimersByTime(MINUTE);
    await vi.waitFor(async () => expect((await row(id)).resumeAt!.getTime()).toBeGreaterThan(Date.now() + 8 * MINUTE), { timeout: 20_000, interval: 50 });

    answer.resolve(sent);
    expect((await working).status).toBe("completed");
    expect(subjects()).toEqual(["slow Ada", "next Ada"]);
    // Nothing goes on beating once the run has ended.
    expect(vi.getTimerCount()).toBe(0);
    expect((await row(id)).resumeAt).toBeNull();
  });

  it("a run left from before: given an hour, then ended, and nothing in it is sent", async () => {
    const wf = await make([mail("one"), mail("two")]);
    const entry = (actionId: string, status: "completed" | "running" | "pending") => ({ actionId, actionType: "send_email" as const, status });
    const left = async (log: Array<ReturnType<typeof entry>>, resumeState: typeof s.workflowRuns.$inferInsert.resumeState = null) =>
      (await db.insert(s.workflowRuns).values({ workflowId: wf.id, status: "running", executionLog: log, startedAt: new Date(0), resumeState }).returning())[0].id;
    const inStep = await left([entry("one", "completed"), entry("two", "running")]);
    const between = await left([entry("one", "completed"), entry("two", "pending")], { delayActionIndex: -1, nextActionIndex: 1, variables: {}, delayMinutes: 0 });

    await sweep();
    await sweep(new Date(LONG_AGO.getTime() + 59 * MINUTE));
    for (const id of [inStep, between]) expect((await row(id)).status).toBe("running");

    await sweep(new Date(LONG_AGO.getTime() + 61 * MINUTE));
    expect(subjects()).toEqual([]);
    const a = await row(inStep);
    expect([a.status, statuses(a)]).toEqual(["failed", ["completed", "failed"]]);
    expect(a.error).toContain("Step 2 (send email) was cut off");
    const b = await row(between);
    expect([b.status, statuses(b), b.error]).toEqual(["failed", ["completed", "skipped"], "This run was cut off by a restart. The steps that were left did not run."]);
  });
});
