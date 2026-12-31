/**
 * Editing, reopening and repeating tasks, through the REAL routes, Pax's own
 * task tools and a real database.
 *
 *  - A task with no due date could not be edited (the emptied box sent "" to a
 *    timestamp column: a 500), and a due date could never be taken off.
 *  - Completing a repeating task again after reopening it made another copy.
 *  - A monthly task on the 31st moved to the 28th in February and stayed there,
 *    and "today" was UTC's day, not the organization's.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, asc, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { nextDueDates } from "../../server/utils/taskRecurrence";

type Next = (err?: unknown) => void;
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: Next) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: Next) => next() }));

useRealDb("tasksEditReopenAndRepeat");
const tag = `ter${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const DAY = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : d);

describe("the day a repeating task comes round", () => {
  const chain = (first: string, rule: string, n: number) => {
    const out: string[] = [];
    let due = DAY(first);
    let planned: Date | null = null;
    for (let i = 0; i < n; i++) {
      const { next, following } = nextDueDates(due, rule, planned);
      out.push(day(next)!);
      [due, planned] = [next, following];
    }
    return out;
  };
  it("keeps the 31st, the 30th and the 29th through short months", () => {
    expect(chain("2027-01-31", "monthly", 5)).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31", "2027-06-30"]);
    expect(chain("2026-12-30", "monthly", 4)).toEqual(["2027-01-30", "2027-02-28", "2027-03-30", "2027-04-30"]);
    expect(chain("2028-01-31", "monthly", 2)).toEqual(["2028-02-29", "2028-03-31"]);
    expect(chain("2027-01-28", "monthly", 3)).toEqual(["2027-02-28", "2027-03-28", "2027-04-28"]);
    expect(chain("2026-12-31", "daily", 1)).toEqual(["2027-01-01"]);
    expect(chain("2026-12-28", "weekly", 1)).toEqual(["2027-01-04"]);
    expect(chain("2028-02-29", "yearly", 1)).toEqual(["2029-02-28"]);
  });
  it("a due date somebody moved speaks for itself", () => {
    expect(day(nextDueDates(DAY("2027-02-15"), "monthly", DAY("2027-03-31")).next)).toBe("2027-03-15");
    expect(day(nextDueDates(DAY("2027-04-30"), "monthly", DAY("2027-03-31")).next)).toBe("2027-05-30");
  });
});

describe.runIf(realDbAvailable)("tasks (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let clock: typeof import("../../server/utils/clock").clock;
  let tools: typeof import("../../server/ai/tools");
  let org: import("@shared/schema").Organization;

  type NewTask = Partial<typeof import("@shared/schema").tasks.$inferInsert>;
  const add = async (values: NewTask) =>
    (await db.insert(schema.tasks).values({ organizationId: org.id, title: "Call the county", createdBy: `${tag}-owner`, ...values }).returning())[0];
  const row = async (id: number) => (await db.select().from(schema.tasks).where(and(eq(schema.tasks.id, id), eq(schema.tasks.organizationId, org.id))))[0];
  const followers = (id: number) => db.select().from(schema.tasks).where(and(eq(schema.tasks.parentTaskId, id), eq(schema.tasks.organizationId, org.id))).orderBy(asc(schema.tasks.id));
  const put = (id: number, body: Record<string, unknown>) => request(app).put(`/api/tasks/${id}`).send(body);
  const complete = (id: number) => request(app).post(`/api/tasks/${id}/complete`).send({});

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    ({ clock } = await import("../../server/utils/clock"));
    tools = await import("../../server/ai/tools");
    org = (await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner`, timezone: "America/Chicago" }).returning())[0];
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-owner`, role: "owner" });
    const { registerCRMExtrasRoutes } = await import("../../server/routes-crm-extras");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { organization: org, organizationId: org.id, user: { id: `${tag}-owner` } }); next(); });
    registerCRMExtrasRoutes(app);
  });
  afterEach(() => vi.restoreAllMocks());
  // audit_log is hash-chained and cannot be deleted, so the organization stays as an empty shell.
  afterAll(async () => { if (org) await deleteOrgRows(db, [org.id]).catch(() => undefined); });

  describe("editing", () => {
    // Exactly what the edit form sends for a task with no date.
    const form = { title: "Call the county clerk", description: "", dueDate: "", priority: "high", status: "pending", entityType: "none", entityId: null, assignedTo: null, isRecurring: false, recurrenceRule: null };

    it("a task with no due date is saved, and still has none", async () => {
      const t = await add({});
      const res = await put(t.id, form);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await row(t.id)).toMatchObject({ title: "Call the county clerk", priority: "high", dueDate: null });
    });

    it("an emptied date is taken off, a date not sent is left alone, and one that is no date is refused", async () => {
      const t = await add({ dueDate: DAY("2027-01-05"), nextOccurrence: DAY("2027-02-05") });
      expect((await put(t.id, { title: "Only the title" })).status).toBe(200);
      expect(day((await row(t.id)).dueDate)).toBe("2027-01-05");
      expect((await put(t.id, { dueDate: "whenever" })).status).toBe(400);
      expect(day((await row(t.id)).dueDate)).toBe("2027-01-05");
      expect((await put(t.id, { dueDate: "", nextOccurrence: "", completedAt: "" })).status).toBe(200);
      expect(await row(t.id)).toMatchObject({ dueDate: null, nextOccurrence: null });
    });

    it("the status can be set, and nothing but a real one is accepted", async () => {
      const t = await add({});
      expect((await put(t.id, { status: "in_progress" })).status).toBe(200);
      expect((await row(t.id)).status).toBe("in_progress");
      expect((await put(t.id, { status: "done-ish" })).status).toBe(400);
      expect((await row(t.id)).status).toBe("in_progress");
    });

    it("completing and reopening from the form keeps the completed date in step", async () => {
      const t = await add({});
      await put(t.id, { status: "completed" });
      const done = (await row(t.id)).completedAt;
      expect(Math.abs(done!.getTime() - Date.now())).toBeLessThan(120_000);
      await put(t.id, { status: "completed", title: "Renamed" });
      expect((await row(t.id)).completedAt).toEqual(done);
      await put(t.id, { status: "pending" });
      expect(await row(t.id)).toMatchObject({ status: "pending", completedAt: null });
    });
  });

  describe("a repeating task", () => {
    const monthly: NewTask = { isRecurring: true, recurrenceRule: "monthly", dueDate: DAY("2027-01-31") };

    it("is followed once, however often it is reopened and completed", async () => {
      const t = await add(monthly);
      expect(day((await complete(t.id)).body.nextTask?.dueDate)).toBe("2027-02-28");
      expect((await put(t.id, { status: "pending" })).status).toBe(200);
      const again = await complete(t.id);
      expect(again.status).toBe(200);
      expect(again.body.nextTask).toBeUndefined();
      await put(t.id, { status: "pending" });
      await put(t.id, { status: "completed" });
      expect(await followers(t.id)).toHaveLength(1);
    });

    it("two completions at once make one copy: the second waits for the first", async () => {
      const t = await add({ ...monthly, status: "completed" });
      const { storage } = await import("../../server/storage");
      let second: Promise<unknown> | undefined;
      // The first completion, stopped between making its copy and saving it.
      await db.transaction(async (tx) => {
        await tx.select({ id: schema.tasks.id }).from(schema.tasks).where(and(eq(schema.tasks.id, t.id), eq(schema.tasks.organizationId, org.id))).for("update");
        await tx.insert(schema.tasks).values({ organizationId: org.id, title: t.title, createdBy: t.createdBy, parentTaskId: t.id });
        second = storage.createNextRecurringTask(org.id, t);
        await new Promise((r) => setTimeout(r, 500));
      });
      expect(await second).toBeUndefined();
      expect(await followers(t.id)).toHaveLength(1);
    });

    it("is followed when it is completed from the edit form, and not by editing one already completed", async () => {
      const t = await add(monthly);
      await put(t.id, { status: "completed" });
      expect((await followers(t.id)).map((f) => [day(f.dueDate), f.status])).toEqual([["2027-02-28", "pending"]]);
      const old = await add({ ...monthly, status: "completed" });
      await put(old.id, { title: "Renamed", status: "completed" });
      expect(await followers(old.id)).toEqual([]);
    });

    it.each([["complete_task", {}], ["update_task", { status: "completed" }]])("is followed when Pax completes it with %s", async (tool, args) => {
      const t = await add(monthly);
      const res = await tools.executeTool(tool, { task_id: t.id, ...args }, org);
      expect(res.success).toBe(true);
      expect((await followers(t.id)).map((f) => day(f.dueDate))).toEqual(["2027-02-28"]);
      expect((await row(t.id)).completedAt).not.toBeNull();
    });

    it("comes back to the 31st after February, task after task", async () => {
      let id = (await add(monthly)).id;
      const dates: (string | null | undefined)[] = [];
      for (let i = 0; i < 4; i++) {
        const { nextTask } = (await complete(id)).body;
        dates.push(day(nextTask.dueDate));
        id = nextTask.id;
      }
      expect(dates).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);
    });

    it("with no due date repeats from the organization's today, not UTC's", async () => {
      const t = await add({ isRecurring: true, recurrenceRule: "daily" });
      // 9pm on 30 December in Chicago; already the 31st in UTC.
      vi.spyOn(clock, "now").mockImplementation(() => new Date("2026-12-31T03:00:00.000Z"));
      expect(day((await complete(t.id)).body.nextTask.dueDate)).toBe("2026-12-31");
    });
  });
});
