/**
 * RW-P3 slice 1 — revocation kills queued work. Proved on a REAL database.
 *
 * A standing assignment (a scheduled Pax prompt) parks its consequential steps
 * as asks, each frozen with `sourceRef.scheduledTaskId`. That field was written
 * and read nowhere: deleting the assignment left its asks approvable for up to
 * 24h, so a tap after the delete still ran work the customer had revoked.
 *
 * Desk GO 7900710610 (scoping 7900335323):
 *  - DELETE withdraws the assignment's still-pending asks — a guarded
 *    `pending → rejected` update scoped by org + sourceRef.scheduledTaskId,
 *    with a reason, and receipted;
 *  - PAUSE stops future runs only and leaves parked asks for the operator;
 *  - `approvePendingAction` refuses an ask whose assignment no longer exists
 *    (the in-flight race leg) — withdrawn, never executed.
 *
 * Each case seeds the control the predicate must NOT touch next to the row it
 * must, and reads the rows back. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("deletedAssignmentWithdrawsAsks");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `daw_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("deleting a standing assignment withdraws its parked asks (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let kernel: typeof import("../../server/services/approvalKernel");
  let hash: typeof import("../../server/utils/actionContentHash");
  const orgIds: number[] = [];
  let orgId = 0;
  let otherOrgId = 0;

  const assignment = async (organizationId = orgId) => {
    const [row] = await db
      .insert(schema.scheduledTasks)
      .values({
        organizationId,
        name: `Assignment ${tag}`,
        type: "pax_prompt",
        config: { prompt: tag, userId: `u-${tag}`, timezone: "UTC", agentRole: "executive" },
        schedule: "0 9 * * *",
        nextRunAt: new Date(Date.now() + 86_400_000),
        status: "active",
      } as any)
      .returning();
    return row.id as number;
  };

  const ask = async (
    scheduledTaskId: number | null,
    opts: { organizationId?: number; status?: string } = {},
  ) => {
    const args = { lead_id: 1, message: `${tag}-${Math.random()}` };
    const [row] = await db
      .insert(schema.pendingActions)
      .values({
        organizationId: opts.organizationId ?? orgId,
        toolName: "send_sms",
        args,
        contentHash: hash.actionContentHash("send_sms", args),
        status: opts.status ?? "pending",
        expiresAt: new Date(Date.now() + 3_600_000),
        origin: "scheduled",
        sourceRef: scheduledTaskId === null ? { leadId: 1 } : { leadId: 1, scheduledTaskId, scheduledTaskName: tag },
        reason: tag,
      } as any)
      .returning();
    return row.id as number;
  };

  const read = async (id: number) => {
    const { eq } = drizzle;
    const [row] = await db.select().from(schema.pendingActions).where(eq(schema.pendingActions.id, id));
    return row as { status: string; resultSummary: Record<string, unknown> | null; reason: string | null };
  };

  const receipts = async (pendingActionId: number) => {
    const { and, eq } = drizzle;
    return db
      .select({ action: schema.activityLog.action })
      .from(schema.activityLog)
      .where(
        and(
          eq(schema.activityLog.organizationId, orgId),
          eq(schema.activityLog.entityType, "pending_action"),
          eq(schema.activityLog.entityId, pendingActionId),
        ),
      );
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    kernel = await import("../../server/services/approvalKernel");
    hash = await import("../../server/utils/actionContentHash");
    for (const side of ["own", "other"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `Withdraw ${side} ${tag}`, slug: `withdraw-${side}-${tag}`, ownerId: `withdraw-${side}-${tag}` })
        .returning();
      orgIds.push(org.id);
    }
    [orgId, otherOrgId] = orgIds;
  }, 60_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    for (const table of [schema.paxSends, schema.pendingActions, schema.scheduledTasks, schema.activityLog]) {
      await db.delete(table).where(inArray((table as any).organizationId, orgIds)).catch(() => undefined);
    }
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  it("delete withdraws exactly this assignment's pending asks, with the reason and a receipt", async () => {
    const t = await assignment();
    const sibling = await assignment();
    const mine = await ask(t);
    const mine2 = await ask(t);
    const siblingAsk = await ask(sibling);
    const unrelated = await ask(null);
    const executed = await ask(t, { status: "executed" });
    // Another org's ask naming the same id: the org predicate must hold.
    const otherOrgAsk = await ask(t, { organizationId: otherOrgId });

    await storage.deleteScheduledTask(t, orgId, { byUserId: `u-${tag}` });

    for (const id of [mine, mine2]) {
      const row = await read(id);
      expect(row.status).toBe("rejected");
      expect(row.resultSummary).toMatchObject({ withdrawn: true, scheduledTaskId: t, reason: kernel.ASSIGNMENT_DELETED_MESSAGE });
      // The ask's own reason (why Pax asked) is kept, not overwritten.
      expect(row.reason).toBe(tag);
      expect((await receipts(id)).map((r: { action: string }) => r.action)).toContain("ask_withdrawn");
    }
    expect((await read(siblingAsk)).status).toBe("pending");
    expect((await read(unrelated)).status).toBe("pending");
    expect((await read(executed)).status).toBe("executed");
    expect((await read(otherOrgAsk)).status).toBe("pending");
    expect(await kernel.countPendingActions(orgId)).toBeGreaterThanOrEqual(2);
  });

  it("pause stops future runs only: parked asks stay for the operator", async () => {
    const t = await assignment();
    const parked = await ask(t);
    await storage.updateScheduledTask(t, { status: "paused" } as any, orgId);
    expect((await read(parked)).status).toBe("pending");
  });

  it("a tap on an ask whose assignment is gone is withdrawn, and nothing executes", async () => {
    const t = await assignment();
    const orphan = await ask(t);
    // The assignment disappears without the delete-side withdrawal (a failed
    // withdrawal, or a delete racing this tap).
    const { eq } = drizzle;
    await db.delete(schema.scheduledTasks).where(eq(schema.scheduledTasks.id, t));

    const execute = vi.fn(async () => ({ success: true, data: { sent: true } }));
    const out = await kernel.approvePendingAction({
      organizationId: orgId,
      pendingActionId: orphan,
      approvedByUserId: `u-${tag}`,
      execute,
    });
    expect(out.outcome).toBe("withdrawn");
    expect(execute).not.toHaveBeenCalled();
    const row = await read(orphan);
    expect(row.status).toBe("rejected");
    expect(row.resultSummary).toMatchObject({ withdrawn: true, scheduledTaskId: t });
    const sends = await db.select().from(schema.paxSends).where(eq(schema.paxSends.pendingActionId, orphan));
    expect(sends).toHaveLength(0);
  });

  it("control: a tap on an ask whose assignment still exists executes", async () => {
    const t = await assignment();
    const live = await ask(t);
    const execute = vi.fn(async () => ({ success: true, data: { sent: true } }));
    const out = await kernel.approvePendingAction({
      organizationId: orgId,
      pendingActionId: live,
      approvedByUserId: `u-${tag}`,
      execute,
    });
    expect(out.outcome).toBe("executed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await read(live)).status).toBe("executed");
  });

  it("a withdrawn ask cannot be approved afterwards", async () => {
    const t = await assignment();
    const id = await ask(t);
    await storage.deleteScheduledTask(t, orgId);
    const execute = vi.fn(async () => ({ success: true }));
    const out = await kernel.approvePendingAction({ organizationId: orgId, pendingActionId: id, execute });
    expect(out.outcome).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });
});
