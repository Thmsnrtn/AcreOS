/**
 * A workflow's "Send Notification" step reaches the people in the account.
 *
 * Before: the row was addressed to a user called "system". The bell, the unread
 * count and the live push all read by the signed-in user's id, so the step said
 * "completed" and nobody saw it.
 *
 * Real database, real engine, real notification reads. Skips without
 * ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("workflowNotificationReachesTheTeam");
const describeReal = realDbAvailable ? describe : describe.skip;
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const uid = (tag: string) => `wn-${tag}-${suffix}`;

describeReal("workflow notifications reach the team (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let users: typeof import("../../shared/models/auth").users;
  let drizzle: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let engine: typeof import("../../server/services/workflow-engine").workflowEngine;
  const orgIds: number[] = [];
  const userIds: string[] = [];

  const org = async (tag: string) => {
    const [o] = await db.insert(schema.organizations).values({ name: `WN ${tag} ${suffix}`, slug: `wn-${tag}-${suffix}`, ownerId: uid(tag) }).returning();
    orgIds.push(o.id);
    return o.id;
  };
  const member = async (orgId: number, tag: string, opts: { isActive?: boolean; prefs?: import("../../shared/models/auth").UserNotificationPrefsShape } = {}) => {
    const id = uid(tag);
    await db.insert(users).values({ id, email: `${id}@example.test`, notificationPrefs: opts.prefs ?? {} });
    userIds.push(id);
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: id, role: "member", isActive: opts.isActive ?? true });
    return id;
  };
  const runNotify = async (orgId: number) => {
    const workflow = await storage.createWorkflow({
      organizationId: orgId,
      name: `wn ${suffix}`,
      trigger: { event: "payment.missed" },
      actions: [{ id: "a_notify", type: "send_notification", config: { message: "Payment missed on Note #{{noteId}}", notificationType: "warning" } }],
      isActive: true,
    });
    return engine.executeWorkflow(workflow, { event: "payment.missed", entityId: 7, entityType: "note", data: { noteId: 7 } });
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ users } = await import("../../shared/models/auth"));
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    ({ workflowEngine: engine } = await import("../../server/services/workflow-engine"));
  }, 120_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    await db.delete(schema.notifications).where(inArray(schema.notifications.organizationId, orgIds));
    await db.delete(schema.workflowRuns).where(
      inArray(schema.workflowRuns.workflowId, db.select({ id: schema.workflows.id }).from(schema.workflows).where(inArray(schema.workflows.organizationId, orgIds))),
    );
    await db.delete(schema.workflows).where(inArray(schema.workflows.organizationId, orgIds));
    await db.delete(schema.activityLog).where(inArray(schema.activityLog.organizationId, orgIds));
    await db.delete(schema.teamMembers).where(inArray(schema.teamMembers.organizationId, orgIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
    if (userIds.length > 0) await db.delete(users).where(inArray(users.id, userIds));
  }, 120_000);

  it("each active member has it in their own bell; muted, opted-out and inactive members do not", async () => {
    const orgId = await org("a");
    const owner = await member(orgId, "owner");
    const second = await member(orgId, "second");
    const muted = await member(orgId, "muted", { prefs: { globalMute: true } });
    const optedOut = await member(orgId, "optedout", { prefs: { overrides: { "system.workflow_notice": { inApp: false } } } });
    const inactive = await member(orgId, "inactive", { isActive: false });

    const run = await runNotify(orgId);
    expect(run.status).toBe("completed");
    expect(run.executionLog?.[0]).toMatchObject({ status: "completed", result: { notificationSent: true, notifiedMembers: 2 } });

    for (const id of [owner, second]) {
      const bell = await storage.getNotifications(orgId, id);
      expect(bell.map((n) => [n.message, n.type, n.entityType, n.entityId])).toEqual([["Payment missed on Note #7", "warning", "note", 7]]);
      expect(await storage.getUnreadNotificationCount(orgId, id)).toBe(1);
    }
    for (const id of [muted, optedOut, inactive, "system"]) expect(await storage.getNotifications(orgId, id), id).toEqual([]);
  }, 60_000);

  it("with nobody to receive it the step says so, and the run is not called complete", async () => {
    const empty = await org("empty");
    const run = await runNotify(empty);
    expect(run.executionLog?.[0]).toMatchObject({ status: "unavailable", result: { notificationSent: false } });
    expect(JSON.stringify(run.executionLog)).toMatch(/no active team member/);
    expect(run.status).toBe("completed_with_gaps");

    const quiet = await org("quiet");
    await member(quiet, "quiet", { prefs: { globalMute: true } });
    const quietRun = await runNotify(quiet);
    expect(quietRun.executionLog?.[0].status).toBe("unavailable");
    expect(JSON.stringify(quietRun.executionLog)).toMatch(/turned off/);
  }, 60_000);
});
