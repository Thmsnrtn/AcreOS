/**
 * While an account is read-only its scheduled outreach is HELD: not sent, not
 * used up, not marked failed, and it carries on when the account is back.
 * Real queries and real engines on a real database; only the email provider is
 * replaced and nothing is printed. SYNTHETIC data.
 *
 * Both halves matter. ENTITLED lists every account state that may send,
 * including the ones whose status is not "active" (a Stripe trial, the first
 * late week, a plan that ended and left the account on Free).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { scheduledWorkHold } from "../../server/services/orgOperating";

useRealDb("readOnlyAccountHoldsItsSends.realdb.test.ts");

const H = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { isConfigured: async () => true, sendEmail: H.sendEmail } }));
vi.mock("../../server/services/outreachStopLoss", () => ({ getOutreachStopLossStatus: async () => ({ paused: false }), notifyOutreachPausedOnce: async () => undefined }));
vi.mock("../../server/services/settlementRail/delivery", () => ({
  deliverRailLetterByMail: vi.fn(async () => { throw new Error("a test must never send mail"); }),
}));

const DAY = 24 * 60 * 60 * 1000;
const future = new Date(Date.now() + 20 * DAY);
const past = new Date(Date.now() - DAY);

const ENTITLED = {
  free: { subscriptionStatus: "active", subscriptionTier: "free" },
  appTrial: { subscriptionStatus: "active", subscriptionTier: "free", trialEndsAt: future },
  stripeTrial: { subscriptionStatus: "trialing", subscriptionTier: "pro" },
  lateWeekOne: { subscriptionStatus: "past_due", subscriptionTier: "pro", dunningStage: "grace_period" },
  lateWarned: { subscriptionStatus: "past_due", subscriptionTier: "pro", dunningStage: "warning" },
  endedNowFree: { subscriptionStatus: "cancelled", subscriptionTier: "free", dunningStage: "cancelled" },
  expiredNowFree: { subscriptionStatus: "expired", subscriptionTier: "free" },
  unfinishedCheckout: { subscriptionStatus: "incomplete", subscriptionTier: "free" },
  pauseRanOut: { subscriptionStatus: "paused", subscriptionTier: "pro", subscriptionPaused: true, subscriptionPauseEndsAt: past },
} as const;
const HELD = {
  electedPause: { subscriptionStatus: "active", subscriptionTier: "pro", subscriptionPaused: true, subscriptionPauseEndsAt: future },
  openPause: { subscriptionStatus: "active", subscriptionTier: "pro", subscriptionPaused: true },
  stripePause: { subscriptionStatus: "paused", subscriptionTier: "pro" },
  restricted: { subscriptionStatus: "past_due", subscriptionTier: "pro", dunningStage: "restricted" },
  suspended: { subscriptionStatus: "suspended", subscriptionTier: "free", dunningStage: "suspended" },
} as const;
const STATES: Record<string, Record<string, unknown>> = { ...ENTITLED, ...HELD };

const tag = `roh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("a read-only account's scheduled outreach", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let engine: typeof import("../../server/services/workflow-engine").workflowEngine;
  let sequences: typeof import("../../server/services/sequenceProcessor").sequenceProcessorService;
  let tasks: typeof import("../../server/services/task-runner").taskRunnerService;
  const org: Record<string, number> = {};
  const lead: Record<string, number> = {};

  const setState = (key: string, state: string) =>
    db.update(s.organizations).set({
      trialEndsAt: null, subscriptionPaused: false, subscriptionPauseEndsAt: null, dunningStage: "none", ...STATES[state],
    } as never).where(eq(s.organizations.id, org[key]));
  const nameOf = (id: number) => Object.keys(org).find((k) => org[k] === id);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    ({ storage } = await import("../../server/storage"));
    ({ workflowEngine: engine } = await import("../../server/services/workflow-engine"));
    ({ sequenceProcessorService: sequences } = await import("../../server/services/sequenceProcessor"));
    ({ taskRunnerService: tasks } = await import("../../server/services/task-runner"));
    for (const [key, values] of Object.entries(STATES)) {
      const [o] = await db.insert(s.organizations).values({ name: `${tag}-${key}`, slug: `${tag}-${key}`, ownerId: `${tag}-${key}`, ...values } as never).returning();
      org[key] = o.id;
      const [l] = await db.insert(s.leads).values({ organizationId: o.id, type: "seller", firstName: "Ada", lastName: "Reed", email: `ada.${key}@example.test`, status: "new" } as never).returning();
      lead[key] = l.id;
    }
  });
  beforeEach(() => H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m", attempts: 1 }));
  afterAll(async () => {
    if (!db) return;
    const ids = Object.values(org);
    await db.execute(sql`DELETE FROM sequence_enrollments WHERE sequence_id IN (SELECT id FROM campaign_sequences WHERE organization_id IN (${sql.raw(ids.join(","))}))`);
    await db.execute(sql`DELETE FROM sequence_steps WHERE sequence_id IN (SELECT id FROM campaign_sequences WHERE organization_id IN (${sql.raw(ids.join(","))}))`);
    await db.execute(sql`DELETE FROM workflow_runs WHERE workflow_id IN (SELECT id FROM workflows WHERE organization_id IN (${sql.raw(ids.join(","))}))`);
    await deleteOrgRows(db, ids);
    await db.delete(s.organizations).where(inArray(s.organizations.id, ids));
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  const enroll = async (key: string, dueDaysAgo: number) => {
    const [seq] = await db.insert(s.campaignSequences).values({ organizationId: org[key], name: tag, isActive: true }).returning();
    await db.insert(s.sequenceSteps).values([
      { sequenceId: seq.id, stepNumber: 1, delayDays: 0, channel: "email", subject: "one", content: "hello" },
      { sequenceId: seq.id, stepNumber: 2, delayDays: 3, channel: "email", subject: "two", content: "hello again" },
    ]);
    const [e] = await db.insert(s.sequenceEnrollments).values({
      sequenceId: seq.id, leadId: lead[key], status: "active", currentStep: 0, nextStepScheduledAt: new Date(Date.now() - dueDaysAgo * DAY),
    }).returning();
    return e.id;
  };
  const enrollment = async (id: number) => (await db.select().from(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.id, id)))[0];
  const dueEnrollments = async () => (await storage.getEnrollmentsDueForProcessing()).filter((e) => nameOf(e.sequence.organizationId));
  const workflow = (key: string, event: "lead.created" | "payment.received" = "lead.created") =>
    storage.createWorkflow({
      organizationId: org[key], name: tag, isActive: true, trigger: { event },
      actions: [{ id: "a", type: "send_email", config: { to: "ada@example.test", subject: "flow", body: "hello" } }],
    });
  const runRow = async (id: number) => (await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.id, id)))[0];
  const dueRuns = async (at = new Date()) => (await storage.getDueWaitingWorkflowRuns(at, 100_000)).map((r) => r.id);

  it("the rule itself: every entitled state runs, every read-only one is held", () => {
    for (const [k, v] of Object.entries(ENTITLED)) expect(scheduledWorkHold(v), k).toBeNull();
    for (const [k, v] of Object.entries(HELD)) expect(scheduledWorkHold(v), k).not.toBeNull();
  });

  it("the three due lists take exactly the accounts that may send", async () => {
    const runs: Record<number, string> = {};
    const taskIds: Record<number, string> = {};
    for (const key of Object.keys(STATES)) {
      await enroll(key, 1);
      const wf = await workflow(key);
      const [r] = await db.insert(s.workflowRuns).values({ workflowId: wf.id, status: "waiting", triggerData: { event: "lead.created" }, resumeAt: past } as never).returning();
      runs[r.id] = key;
      const [t] = await db.insert(s.scheduledTasks).values({ organizationId: org[key], name: tag, type: "workflow", config: { workflowId: wf.id }, schedule: "daily", nextRunAt: past } as never).returning();
      taskIds[t.id] = key;
    }
    const want = Object.keys(ENTITLED).sort();
    expect((await dueEnrollments()).map((e) => nameOf(e.sequence.organizationId)).sort()).toEqual(want);
    expect((await dueRuns()).filter((id) => runs[id]).map((id) => runs[id]).sort()).toEqual(want);
    expect((await storage.getDueScheduledTasks(new Date())).filter((t) => taskIds[t.id]).map((t) => taskIds[t.id]).sort()).toEqual(want);
  });

  it("a step several days old: held untouched, then sent once on return, the next one spaced from that day", async () => {
    const id = await enroll("restricted", 5);
    const before = await enrollment(id);
    expect((await dueEnrollments()).some((e) => e.id === id)).toBe(false);
    expect(await enrollment(id)).toEqual(before);

    await setState("restricted", "free");
    const [back] = (await dueEnrollments()).filter((e) => e.id === id);
    await sequences.processEnrollment(back);
    expect(H.sendEmail.mock.calls.map(([m]) => m.subject)).toEqual(["one"]);
    const after = await enrollment(id);
    expect(after).toMatchObject({ status: "active", currentStep: 1 });
    expect(after.nextStepScheduledAt!.getTime()).toBeGreaterThan(Date.now() + 2.5 * DAY);
    await setState("restricted", "restricted");
  });

  it("an account that goes read-only after the list was read: the step is not sent and not used up", async () => {
    const id = await enroll("free", 1);
    const [stale] = (await dueEnrollments()).filter((e) => e.id === id);
    await setState("free", "electedPause");
    await sequences.processEnrollment(stale);
    expect(H.sendEmail).not.toHaveBeenCalled();
    expect(await enrollment(id)).toMatchObject({ status: "active", currentStep: 0, lastStepSentAt: null, pauseReason: null });
    await setState("free", "free");
  });

  it("a workflow run waits whole, stays out of the sweep, and finishes when the account is back", async () => {
    const run = await engine.executeWorkflow(await workflow("suspended"), { event: "lead.created", data: {} });
    expect(H.sendEmail).not.toHaveBeenCalled();
    expect(run).toMatchObject({ status: "waiting", completedAt: null, error: null });
    const later = new Date(Date.now() + 2 * DAY);
    expect(await dueRuns(later)).not.toContain(run.id);

    await setState("suspended", "endedNowFree");
    expect(await dueRuns(later)).toContain(run.id);
    await engine.resumeWorkflowRun((await storage.claimWaitingWorkflowRun(run.id))!);
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    expect((await runRow(run.id)).status).toBe("completed");
    await setState("suspended", "suspended");
  });

  it("a payment receipt is servicing: it goes out while the account is read-only, now and after a wait", async () => {
    const wf = await workflow("restricted", "payment.received");
    const run = await engine.executeWorkflow(wf, { event: "payment.received", data: {} });
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    expect(run.status).toBe("completed");
    const [parked] = await db.insert(s.workflowRuns).values({ workflowId: wf.id, status: "waiting", triggerData: { event: "payment.received" }, resumeAt: past } as never).returning();
    expect(await dueRuns()).toContain(parked.id);
  });

  it("a scheduled task is left as it was, then runs once", async () => {
    const wf = await workflow("stripePause");
    const [t] = await db.insert(s.scheduledTasks).values({ organizationId: org.stripePause, name: tag, type: "workflow", config: { workflowId: wf.id }, schedule: "daily", nextRunAt: new Date(Date.now() - 6 * DAY) } as never).returning();
    const row = async () => (await db.select().from(s.scheduledTasks).where(eq(s.scheduledTasks.id, t.id)))[0];
    const before = await row();
    expect(await tasks.runTask(t.id)).toMatchObject({ success: false, skippedPaused: true, error: expect.stringContaining("It runs once your account is back") });
    expect(await row()).toEqual(before);
    expect(await db.select().from(s.workflowRuns).where(eq(s.workflowRuns.workflowId, wf.id))).toHaveLength(0);

    await setState("stripePause", "free");
    expect(await tasks.runTask(t.id)).toEqual({ success: true });
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    expect((await row()).nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    await setState("stripePause", "stripePause");
  });

  it("a scheduled Pax prompt is left as it was too, with no run recorded", async () => {
    const [t] = await db.insert(s.scheduledTasks).values({ organizationId: org.restricted, name: tag, type: "pax_prompt", config: { prompt: "Write to my leads" }, schedule: "daily", nextRunAt: past } as never).returning();
    expect(await tasks.runTask(t.id)).toMatchObject({ success: false, skippedPaused: true });
    expect((await db.select().from(s.scheduledTasks).where(eq(s.scheduledTasks.id, t.id)))[0]).toEqual(t);
    expect(await db.select().from(s.scheduledTaskRuns).where(eq(s.scheduledTaskRuns.taskId, t.id))).toEqual([]);
  });

  it("a queued mailing and a queued offer letter stay queued, and are taken once the account is back", async () => {
    // Dated 1990 and taken one at a time, so no other queued row is touched.
    const ship = async (key: string, year: number) =>
      (await db.insert(s.mailShipments).values({
        organizationId: org[key], pieceType: "postcard_4x6", speed: "standard", pieceCount: 0, perPieceCents: 0, totalCents: 0, leavesAt: new Date(Date.UTC(year, 0, 1)),
      } as never).returning())[0].id;
    const letter = async (key: string, year: number) =>
      (await db.insert(s.offerLetters).values({
        organizationId: org[key], offerAmount: "1000", deliveryMethod: "direct_mail", status: "queued", letterContent: "x", createdAt: new Date(Date.UTC(year, 0, 1)),
      } as never).returning())[0].id;
    const shipStatus = async (id: number) => (await db.select().from(s.mailShipments).where(eq(s.mailShipments.id, id)))[0].status;
    const letterStatus = async (id: number) => (await db.select().from(s.offerLetters).where(eq(s.offerLetters.id, id)))[0].status;
    const heldShip = await ship("restricted", 1980);
    const freeShip = await ship("stripeTrial", 1981);
    const heldLetter = await letter("restricted", 1980);
    const freeLetter = await letter("stripeTrial", 1981);
    const { flushDueMailShipments } = await import("../../server/services/mail/mailFlusher");
    const { drainQueuedOfferLetters } = await import("../../server/services/settlementRail/offerMailTransport");

    expect((await flushDueMailShipments(new Date(), 1)).claimed).toBe(1);
    expect((await drainQueuedOfferLetters(1)).claimed).toBe(1);
    expect([await shipStatus(heldShip), await letterStatus(heldLetter)]).toEqual(["queued", "queued"]);
    expect(await shipStatus(freeShip)).not.toBe("queued");
    expect(await letterStatus(freeLetter)).not.toBe("queued");

    await setState("restricted", "lateWeekOne");
    await flushDueMailShipments(new Date(), 1);
    await drainQueuedOfferLetters(1);
    expect(await shipStatus(heldShip)).not.toBe("queued");
    expect(await letterStatus(heldLetter)).not.toBe("queued");
    await setState("restricted", "restricted");
  });
});
