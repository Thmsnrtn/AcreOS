/**
 * Today's task rows are open work, in order, and each opens its own task.
 *
 * Only "completed" was left out, so a cancelled task stayed on Today and turned
 * overdue the next morning. "Open task" went to the pipeline, which shows no
 * tasks; an urgent task ranked as medium; and nothing said that the property or
 * deal a task is about had been deleted. Real routers, real database.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (original) => ({
  ...(await original<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

useRealDb("todayTasksAreOpenWork.realdb.test.ts");

const DAY = 86_400_000;
const dayFromToday = (days: number) => new Date(`${new Date(Date.now() + days * DAY).toISOString().slice(0, 10)}T00:00:00.000Z`);

describe.runIf(realDbAvailable)("Today's task rows", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db")["db"];
  let S: typeof import("@shared/schema");
  let app: express.Express;
  const orgIds: number[] = [];
  let org: { id: number };

  const newOrg = async () => {
    const tag = `today-tasks-${randomUUID().slice(0, 8)}`;
    [org] = await db.insert(S.organizations).values({ name: tag, slug: tag, ownerId: tag, timezone: "UTC" } as typeof S.organizations.$inferInsert).returning();
    orgIds.push(org.id);
    return org.id;
  };
  const addTask = async (title: string, over: Partial<typeof S.tasks.$inferInsert> = {}) =>
    (await db.insert(S.tasks).values({ organizationId: org.id, title, dueDate: dayFromToday(0), createdBy: "u", ...over }).returning())[0].id;
  const addProperty = async (organizationId: number) =>
    (await db.insert(S.properties).values({ organizationId, apn: randomUUID().slice(0, 8), county: "Test", state: "TX", sizeAcres: "1" } as typeof S.properties.$inferInsert).returning())[0].id;
  type Row = { id: string; title: string; description: string; priority: string; actionUrl: string };
  const rows = async () =>
    ((await request(app).get("/api/today?tz=0").expect(200)).body.queue as Row[]).filter((r) => r.id.startsWith("task-"));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    app = express();
    app.use(express.json());
    app.use((req: express.Request, _res, next) => {
      Object.assign(req, { organization: org, organizationId: org.id, user: { id: `u-${org.id}` } });
      next();
    });
    app.use("/api/today", (await import("../../server/routes-today")).default);
    (await import("../../server/routes-crm-extras")).registerCRMExtrasRoutes(app);
    (await import("../../server/routes-analytics")).registerAnalyticsRoutes(app);
  });
  afterAll(async () => {
    if (orgIds.length) await deleteOrgRows(db, orgIds);
  });

  it("are the ones still to do: a cancelled one is gone, today and the day after", async () => {
    await newOrg();
    for (const status of ["pending", "in_progress", "cancelled", "completed", "done"]) {
      await addTask(`${status} today`, { status });
      await addTask(`${status} yesterday`, { status, dueDate: dayFromToday(-1) });
    }
    await addTask("pending tomorrow", { dueDate: dayFromToday(1) });
    expect((await rows()).map((r) => r.title).sort()).toEqual(["in_progress today", "in_progress yesterday", "pending today", "pending yesterday"]);
  });

  it("open their own task, and the task is there to open", async () => {
    await newOrg();
    const id = await addTask("Call the Hendersons");
    const [row] = await rows();
    expect(row.actionUrl).toBe(`/tasks?task=${id}`);
    expect((await request(app).get(`/api/tasks/${id}`).expect(200)).body.title).toBe("Call the Hendersons");
  });

  it("put an urgent task above a high one, whichever was written first", async () => {
    await newOrg();
    for (const priority of ["low", "high", "medium", "urgent"]) await addTask(priority, { priority });
    const list = await rows();
    expect(list.map((r) => r.title)).toEqual(["urgent", "high", "medium", "low"]);
    expect(list.map((r) => r.priority)).toEqual(["high", "high", "medium", "low"]);
  });

  it("say when the property, deal or lead they are about was deleted, and the Tasks page does too", async () => {
    await newOrg();
    const elsewhere = org.id;
    await newOrg();
    const { storage } = await import("../../server/storage");
    const live = await addProperty(org.id);
    const deal = async () =>
      (await db.insert(S.deals).values({ organizationId: org.id, propertyId: live, type: "acquisition", status: "negotiating" } as typeof S.deals.$inferInsert).returning())[0].id;
    const [lead] = await db.insert(S.leads).values({ organizationId: org.id, firstName: "Jo", lastName: "Park", type: "seller", status: "new" }).returning();
    const member = (await db.insert(S.teamMembers).values({ organizationId: org.id, userId: `u-${org.id}`, role: "owner", isActive: true } as typeof S.teamMembers.$inferInsert).returning())[0].id;
    const about = (title: string, entityType: string, entityId: number | null) => addTask(title, { entityType, entityId, assignedTo: member });
    const [goneProperty, goneDeal, notOurs] = [await addProperty(org.id), await deal(), await addProperty(elsewhere)];
    await about("gone property", "property", goneProperty);
    await about("live property", "property", live);
    await about("gone deal", "deal", goneDeal);
    await about("live deal", "deal", await deal());
    await about("gone lead", "lead", lead.id);
    await about("about nothing", "none", null);
    // Not this account's record: no word about it.
    await about("not ours", "property", notOurs);
    // The app's own deletes: a property and a deal are marked by status, a lead by a date.
    await storage.deleteProperty(goneProperty, org.id);
    await storage.deleteProperty(notOurs, elsewhere);
    await storage.bulkDeleteDeals(org.id, [goneDeal]);
    await storage.deleteLead(lead.id, org.id);

    const said = Object.fromEntries((await rows()).map((r) => [r.title, / · The (\w+) was deleted$/.exec(r.description)?.[1] ?? null]));
    expect(said).toEqual({
      "gone property": "property", "live property": null, "gone deal": "deal", "live deal": null, "gone lead": "lead", "about nothing": null, "not ours": null,
    });
    const deleted = { "gone property": true, "live property": false, "gone deal": true, "live deal": false, "gone lead": true, "about nothing": false, "not ours": false };
    for (const list of ["/api/tasks", "/api/tasks/my"]) {
      const body = (await request(app).get(list).expect(200)).body as Array<{ title: string; recordDeleted: boolean }>;
      expect(Object.fromEntries(body.map((t) => [t.title, t.recordDeleted])), list).toEqual(deleted);
    }
  });
});
