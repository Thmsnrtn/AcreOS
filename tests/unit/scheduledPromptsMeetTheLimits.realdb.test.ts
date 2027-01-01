/**
 * A prompt that runs on its own meets the limits a message in the chat does:
 * the plan's monthly messages, the included AI, credits, the day's AI budget
 * and the safety screen. Each answer counts as one message. When a limit stops
 * it the run is written down as skipped, the team is told once, and it runs
 * again by itself when there is room. A prompt whose person was taken off the
 * team is turned off.
 *
 * Before: the runner asked the model without looking at any of them, and a
 * removed teammate's prompts kept running.
 *
 * Real database, runner, limits, credits and notices. Stand-ins: Pax's answer,
 * the safety screen's verdict and the mail client, so nothing leaves the
 * machine. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { TIER_LIMITS } from "@shared/billing/tier-limits";
import { judgeRefusal } from "@shared/refusal/plainRefusal";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("scheduledPromptsMeetTheLimits.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  process.env.APP_URL = "https://app.example.test";
  return { processChat: vi.fn(), screenAllows: true, fundingDown: false, mail: [] as Array<{ to: string; subject: string }> };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command { constructor(public input: unknown) {} }
  return {
    SESClient: class {
      async send(cmd: { input: { RawMessage: { Data: Uint8Array } } }) {
        const raw = Buffer.from(cmd.input.RawMessage.Data).toString("utf8");
        const header = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(raw)?.[1].trim() ?? "";
        H.mail.push({ to: header("To"), subject: header("Subject") });
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/ai/executive", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  processChat: H.processChat,
}));
vi.mock("../../server/services/solene/preCallConstitutionalChecker", () => ({
  checkPromptAgainstConstitution: async () => ({ allowed: H.screenAllows, immutableNumber: null }),
}));

vi.mock("../../server/services/paxTurnFunding", async (importActual) => {
  const actual = await importActual<typeof import("../../server/services/paxTurnFunding")>();
  return {
    ...actual,
    paxTurnFunding: async (...args: Parameters<typeof actual.paxTurnFunding>) => {
      if (H.fundingDown) throw new Error("the ledger is down");
      return actual.paxTurnFunding(...args);
    },
  };
});

const tag = `promptlimit${randomUUID().slice(0, 8)}`;
const CAP = TIER_LIMITS.starter.ai_requests!;
const PRICE = 2;

describe.runIf(realDbAvailable)("scheduled prompts meet the limits (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let users: typeof import("../../shared/models/auth").users;
  let runner: typeof import("../../server/services/task-runner").taskRunnerService;
  let limits: typeof import("../../server/services/usageLimits");
  let Paused: typeof import("../../server/ai/executive").PaxAiPausedError;
  let storage: typeof import("../../server/storage").storage;
  const orgIds: number[] = [];
  const people: string[] = [];
  let orgId = 0;
  let owner = "";
  let ana = "";

  const person = async (name: string) => {
    const id = `${tag}-${people.length}-${name}`;
    people.push(id);
    await db.insert(users).values({ id, email: `${id}@example.test` });
    return id;
  };
  const join = (userId: string, role: string, isActive = true) => db.insert(s.teamMembers).values({ organizationId: orgId, userId, role, isActive });
  const setOrg = (values: Partial<typeof s.organizations.$inferInsert>) => db.update(s.organizations).set(values).where(orm.eq(s.organizations.id, orgId));
  const prompt = async (name: string, userId = owner) =>
    (await db.insert(s.scheduledTasks).values({
      organizationId: orgId, name, type: "pax_prompt", schedule: "daily_8am", status: "active", nextRunAt: new Date(0),
      config: { prompt: "What came in overnight?", userId, timezone: "America/Chicago", agentRole: "executive" },
    }).returning())[0].id;
  const task = async (id: number) => (await db.select().from(s.scheduledTasks).where(orm.eq(s.scheduledTasks.id, id)))[0];
  const runs = (id: number) => db.select().from(s.scheduledTaskRuns).where(orm.eq(s.scheduledTaskRuns.taskId, id)).orderBy(s.scheduledTaskRuns.id);
  const used = async () => (await limits.getAllUsageLimits(orgId)).usage.ai_requests.current;
  const use = (quantity: number) => db.insert(s.usageEvents).values({ organizationId: orgId, eventType: "ai_request", quantity });
  const spend = (cents: number) =>
    db.insert(s.aiTelemetryEvents).values({ organizationId: orgId, taskType: "pax_chat", provider: "t", model: "t", estimatedCostCents: String(cents), success: true, origin: "customer" });
  const spentToday = (usd: string) => db.insert(s.aiUsageDaily).values({ organizationId: orgId, date: new Date().toISOString().slice(0, 10), totalUsd: usd });
  const credits = async () => Number((await db.select().from(s.organizations).where(orm.eq(s.organizations.id, orgId)))[0].creditBalance);
  /** What the bell says about a stopped prompt, for one person. */
  const told = async (userId = owner) =>
    (await storage.getNotifications(orgId, userId)).filter((n) => n.type === "pax.prompt_stopped").map((n) => ({ title: n.title, message: n.message }));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ users } = await import("../../shared/models/auth"));
    ({ storage } = await import("../../server/storage"));
    ({ taskRunnerService: runner } = await import("../../server/services/task-runner"));
    limits = await import("../../server/services/usageLimits");
    ({ PaxAiPausedError: Paused } = await import("../../server/ai/executive"));
  }, 180_000);

  beforeEach(async () => {
    H.screenAllows = true;
    H.fundingDown = false;
    H.mail.length = 0;
    H.processChat.mockReset().mockImplementation(async () => ({ response: "Two leads wrote back.", toolCalls: [], conversationId: 0 }));
    owner = await person("owner");
    ana = await person("ana");
    const name = `${tag}-${orgIds.length}`;
    [{ id: orgId }] = await db.insert(s.organizations).values({ name, slug: name, ownerId: owner, subscriptionTier: "starter", subscriptionStatus: "active", creditBalance: "0" }).returning();
    orgIds.push(orgId);
    await join(owner, "owner");
    await join(ana, "admin");
  });

  afterAll(async () => {
    if (!db) return;
    // Every reason a run was skipped for in this file, as the customer reads it.
    const skipped = (await db.select().from(s.scheduledTaskRuns).where(orm.inArray(s.scheduledTaskRuns.organizationId, orgIds))).filter((r) => r.status.startsWith("skipped_") && r.summary !== "Full.");
    const reasons = [...new Set(skipped.map((r) => r.summary!))];
    expect(reasons.length).toBeGreaterThanOrEqual(7);
    for (const reason of reasons) expect(judgeRefusal(reason), reason).toEqual({ plain: true, problems: [] });
    await deleteOrgRows(db, orgIds);
    await db.delete(s.organizations).where(orm.inArray(s.organizations.id, orgIds));
    await db.delete(users).where(orm.inArray(users.id, people));
    await (await import("../../server/db")).pool.end();
  }, 120_000);

  it("an answer counts as one message; a failed, empty or refused run counts as none", async () => {
    const id = await prompt("Morning");
    expect(await runner.runTask(id)).toEqual({ success: true });
    expect(await used()).toBe(1);

    H.processChat.mockRejectedValueOnce(new Error("provider down"));
    await runner.runTask(id);
    H.processChat.mockResolvedValueOnce({ response: "(nothing)", noAnswer: true, toolCalls: [], conversationId: 0 });
    await runner.runTask(id);
    H.screenAllows = false;
    await runner.runTask(id);
    H.fundingDown = true;
    await runner.runTask(id);

    expect(H.processChat).toHaveBeenCalledTimes(3);
    expect(await used()).toBe(1);
    const rows = await runs(id);
    expect(rows.map((r) => r.status)).toEqual(["success", "error", "error", "error", "error"]);
    expect(rows[2].summary).toBe("Pax couldn't produce an answer this time.");
    expect(rows[3].summary).toMatch(/rule I always follow|can't help/);
    expect(await told()).toEqual([]);
  });

  it("stops at the month's messages, tells the team once, and starts again with the new month", async () => {
    await use(CAP - 1);
    // The last one in the plan is included, with no credits on the account.
    expect(await runner.runTask(await prompt("Last"))).toEqual({ success: true });
    H.processChat.mockClear();
    const [a, b] = [await prompt("Morning"), await prompt("Evening")];
    for (const id of [a, a, b, a]) {
      expect(await runner.runTask(id)).toMatchObject({ success: false, skippedPaused: true, error: expect.stringContaining(`${CAP.toLocaleString("en-US")} Pax messages`) });
    }
    expect(H.processChat).not.toHaveBeenCalled();
    expect(await used()).toBe(CAP);

    const row = await task(a);
    expect(row).toMatchObject({ status: "active", retryCount: 0, lastRunAt: null, lastError: null });
    // Its own next 8 AM, not an hour from now.
    const { computeNextPromptRun } = await import("../../server/services/promptSchedule");
    expect(row.nextRunAt).toEqual(computeNextPromptRun("daily_8am", "America/Chicago"));
    const rows = await runs(a);
    expect(rows.map((r) => r.status)).toEqual(["skipped_limit", "skipped_limit", "skipped_limit"]);
    expect(rows[0].summary).toMatch(/^You've used all .* included this month on .*Pro allows .* Scheduled prompts start again by themselves once the limit allows\.$/);

    const [notice, ...more] = await told();
    expect(more).toEqual([]);
    expect(notice.title).toBe("Your scheduled prompts are not running");
    expect(notice.message).toBe(`"Morning" did not run. ${rows[0].summary}`);
    expect(await told(ana)).toHaveLength(1);
    expect(H.mail.map((m) => m.to).sort()).toEqual([`${owner}@example.test`, `${ana}@example.test`].sort());

    // The month turns.
    await db.update(s.usageEvents).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(orm.eq(s.usageEvents.organizationId, orgId));
    expect(await runner.runTask(a)).toEqual({ success: true });
    // Stopped again after running: that is news.
    await use(CAP);
    await runner.runTask(a);
    expect(await told()).toHaveLength(2);
  });

  it("choosing a bigger plan starts it again", async () => {
    await use(CAP);
    const id = await prompt("Morning");
    await runner.runTask(id);
    // What another account was told, or ran, changes nothing here.
    expect(await told()).toHaveLength(1);
    await db.insert(s.scheduledTaskRuns).values({ taskId: id, organizationId: orgIds[0], status: "success" });
    await runner.runTask(id);
    expect(await told()).toHaveLength(1);
    await setOrg({ subscriptionTier: "pro" });
    expect(await runner.runTask(id)).toEqual({ success: true });
  });

  it("past the included AI it runs on credits, charged once, returned when it fails", async () => {
    await spend(TIER_LIMITS.starter.aiAllowanceCents!);
    const id = await prompt("Morning");
    expect(await runner.runTask(id)).toMatchObject({ success: false, error: expect.stringMatching(/^You've used this month's included AI\. Add credits/) });
    expect(H.processChat).not.toHaveBeenCalled();
    expect(await used()).toBe(0);
    expect(await told()).toHaveLength(1);

    await setOrg({ creditBalance: "100" });
    const { paxTurnMarkFor } = await import("../../server/services/paxTurnContext");
    let mark: unknown;
    H.processChat.mockImplementationOnce(async () => {
      mark = paxTurnMarkFor(orgId);
      return { response: "ok", toolCalls: [], conversationId: 0 };
    });
    expect(await runner.runTask(id)).toEqual({ success: true });
    // The mark is what lets a turn paid with credits past the spent allowance.
    expect(mark).toEqual({ creditFunded: true });
    expect(await credits()).toBe(100 - PRICE);

    H.processChat.mockRejectedValueOnce(new Error("provider down"));
    await runner.runTask(id);
    expect(await credits()).toBe(100 - PRICE);
  });

  it("with no plan and no credits it says what a message costs", async () => {
    await setOrg({ subscriptionTier: "free" });
    const id = await prompt("Morning");
    await runner.runTask(id);
    expect((await runs(id))[0]).toMatchObject({
      status: "skipped_limit",
      summary: "A Pax message on this account costs $0.02 of prepaid credit, and there isn't enough. Add credits to keep going. Scheduled prompts start again by themselves once the limit allows.",
    });
  });

  it("the day's AI budget stops it, and is not news every day", async () => {
    await spentToday("10.00");
    const id = await prompt("Morning");
    await runner.runTask(id);
    expect((await runs(id))[0].summary).toMatch(/^You've hit today's AI budget for your plan \(\$10\.00\)/);
    expect(H.processChat).not.toHaveBeenCalled();
    const day = (usd: string) => db.update(s.aiUsageDaily).set({ totalUsd: usd }).where(orm.eq(s.aiUsageDaily.organizationId, orgId));
    await day("0");
    expect(await runner.runTask(id)).toEqual({ success: true });
    await day("10.00");
    await runner.runTask(id);
    expect(await told()).toHaveLength(1);
    // A month on, it is news again.
    await db.update(s.scheduledTaskRuns).set({ runAt: new Date(Date.now() - 31 * 86_400_000) }).where(orm.eq(s.scheduledTaskRuns.taskId, id));
    await runner.runTask(id);
    expect(await told()).toHaveLength(2);
  });

  it("a ceiling met inside the turn is a skip too; one that is ours is not sent to the team", async () => {
    const id = await prompt("Morning");
    H.processChat.mockRejectedValueOnce(new Paused("platform"));
    await runner.runTask(id);
    expect(await told()).toEqual([]);
    H.processChat.mockRejectedValueOnce(new Paused("org", "monthly"));
    await runner.runTask(id);
    expect(await told()).toHaveLength(1);
    const { AiAllowanceExhaustedError } = await import("../../server/services/aiAllowance");
    H.processChat.mockRejectedValueOnce(new AiAllowanceExhaustedError(orgId, 1, 1, true));
    await runner.runTask(id);
    expect((await runs(id)).map((r) => r.status)).toEqual(["skipped_limit", "skipped_limit", "skipped_limit"]);
    expect(await told()).toHaveLength(2);
    expect(await used()).toBe(0);
  });

  it("while another message uses the last of a trial, it waits for the next minute", async () => {
    await setOrg({ subscriptionTier: "free", trialUsed: true, trialStartedAt: new Date(Date.now() - 86_400_000), trialEndsAt: new Date(Date.now() + 86_400_000) });
    const { TRIAL_AI_ALLOWANCE_CENTS, startTrialTurn } = await import("../../server/services/trialAiAllowance");
    await spend(TRIAL_AI_ALLOWANCE_CENTS - 1);
    const other = await startTrialTurn(orgId);
    const id = await prompt("Morning");
    try {
      expect(await runner.runTask(id)).toMatchObject({ success: false, skippedRunning: true });
    } finally {
      other.release();
    }
    expect((await task(id)).nextRunAt).toEqual(new Date(0));
    expect(await runs(id)).toEqual([]);
    expect(await used()).toBe(0);
    // The other one's share is held a moment longer, until its cost is written.
    await vi.waitFor(async () => expect(await runner.runTask(id)).toEqual({ success: true }), { timeout: 20_000, interval: 250 });
  });

  it("two prompts stopped at the same moment, in two processes: one notice", async () => {
    const { recordPromptAtLimit } = await import("../../server/services/scheduledPromptStops");
    const tasks = await Promise.all([prompt("Morning"), prompt("Evening")].map(async (id) => task(await id)));
    const key = `scheduled_prompt_stop:${orgId}`;
    let both: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      await tx.execute(orm.sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
      both = Promise.all(tasks.map((t) => recordPromptAtLimit(t, { reason: "Full.", passing: false })));
      await vi.waitFor(async () => {
        const { rows } = await tx.execute(
          orm.sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = hashtext(${key})::bigint`,
        );
        expect(rows).toHaveLength(2);
      }, { timeout: 20_000, interval: 50 });
    });
    await both;
    expect(await told()).toHaveLength(1);
  });

  describe("the person who set it up", () => {
    const remove = (userId: string) =>
      db.update(s.teamMembers).set({ isActive: false }).where(orm.and(orm.eq(s.teamMembers.organizationId, orgId), orm.eq(s.teamMembers.userId, userId)));

    it("taken off the team: it is turned off, with the reason, and the owner is told once", async () => {
      const [hers, his] = [await prompt("Ana's list", ana), await prompt("Mine")];
      expect(await runner.runTask(hers)).toEqual({ success: true });
      await remove(ana);
      H.processChat.mockClear();
      await runner.runTask(hers);
      await runner.runTask(hers);

      expect(H.processChat).not.toHaveBeenCalled();
      expect((await task(hers)).status).toBe("paused");
      expect((await storage.getDueScheduledTasks(new Date(Date.now() + 90 * 86_400_000))).map((t) => t.id)).not.toContain(hers);
      const rows = await runs(hers);
      expect(rows.map((r) => r.status)).toEqual(["success", "skipped_member_removed"]);
      expect(rows[1].summary).toContain("no longer on your team");
      expect(await told()).toEqual([{ title: "A scheduled prompt was turned off", message: `"Ana's list": ${rows[1].summary}` }]);
      expect(await told(ana)).toEqual([]);

      expect(await runner.runTask(his)).toEqual({ success: true });
    });

    it("back on the team, or never listed on it, or the owner: it runs", async () => {
      await remove(ana);
      await join(ana, "member");
      await remove(owner);
      // Off another account's team, not this one's.
      await db.insert(s.teamMembers).values({ organizationId: orgIds[0], userId: `${tag}-nobody`, role: "member", isActive: false });
      for (const userId of [ana, owner, `${tag}-nobody`]) {
        expect(await runner.runTask(await prompt("P", userId)), userId).toEqual({ success: true });
      }
    });
  });
});
