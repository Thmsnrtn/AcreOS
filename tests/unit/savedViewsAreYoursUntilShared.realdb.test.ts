/**
 * "Share with team members" decides who sees a saved view (2026-12-21).
 *
 * The box was stored and never read: every member of the organization listed,
 * could open, rename, delete and make default every other member's view,
 * shared or not. The real routes over a real database: an unshared view is its
 * creator's alone, a shared one is the team's, and one that records no creator
 * stays visible to everyone (it would otherwise be visible to nobody).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("savedViewsAreYoursUntilShared.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (
      req: { header(n: string): string | undefined; user?: unknown },
      _res: unknown,
      next: () => void,
    ) => {
      const id = req.header("x-test-user") as string;
      req.user = { id, email: `${id}@saved-views.test` };
      next();
    },
  };
});
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

describe.runIf(realDbAvailable)("who sees a saved view", () => {
  const tag = `sv${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ana = `${tag}-ana`;
  const ben = `${tag}-ben`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;

  type View = { id: number; name: string; isDefault: boolean };
  const save = async (who: string, name: string, isShared: boolean): Promise<number> => {
    const res = await request(app).post("/api/saved-views").set("x-test-user", who)
      .send({ entityType: "lead", name, isShared, filters: [{ field: "stage", operator: "equals", value: "hot" }] });
    expect(res.status).toBe(201);
    return (res.body as View).id;
  };
  const list = async (who: string): Promise<View[]> => {
    const res = await request(app).get("/api/saved-views?entityType=lead").set("x-test-user", who);
    expect(res.status).toBe(200);
    return res.body as View[];
  };
  const names = async (who: string) => (await list(who)).map((v) => v.name).sort();
  const makeDefault = (who: string, id: number) => request(app).post(`/api/saved-views/${id}/set-default`).set("x-test-user", who);

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    const [org] = await db.insert(schema.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId: ana, subscriptionTier: "scale", seatCount: 5 } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: ana, role: "owner", isActive: true },
      { organizationId: orgId, userId: ben, role: "member", isActive: true },
    ] as never);
  }, 120_000);

  beforeEach(async () => {
    await db.delete(schema.savedViews).where(orm.eq(schema.savedViews.organizationId, orgId));
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      for (const t of [schema.savedViews, schema.auditLog, schema.teamMembers]) {
        await db.delete(t).where(orm.eq(t.organizationId, orgId)).catch(() => undefined);
      }
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("lists your own views and the shared ones, not another member's unshared view", async () => {
    await save(ana, "Ana private", false);
    await save(ana, "Ana shared", true);
    await save(ben, "Ben private", false);
    await db.insert(schema.savedViews).values({ organizationId: orgId, entityType: "lead", name: "No creator on record" } as never);
    expect(await names(ana)).toEqual(["Ana private", "Ana shared", "No creator on record"]);
    expect(await names(ben)).toEqual(["Ana shared", "Ben private", "No creator on record"]);
  });

  it("another member's unshared view cannot be opened, changed, deleted or made default by its id", async () => {
    const id = await save(ana, "Ana private", false);
    const as = (r: request.Test) => r.set("x-test-user", ben);
    expect((await as(request(app).get(`/api/saved-views/${id}`))).status).toBe(404);
    expect((await as(request(app).patch(`/api/saved-views/${id}`)).send({ name: "taken" })).status).toBe(404);
    expect((await as(request(app).delete(`/api/saved-views/${id}`))).status).toBe(404);
    expect((await makeDefault(ben, id)).status).toBe(404);
    // ... and Ana's is untouched, and Ana can.
    expect(await names(ana)).toEqual(["Ana private"]);
    expect((await request(app).get(`/api/saved-views/${id}`).set("x-test-user", ana)).status).toBe(200);
    expect((await makeDefault(ana, id)).body).toMatchObject({ isDefault: true });
  });

  it("choosing your own default leaves the team's default, and other members' own, alone", async () => {
    const team = await save(ana, "Team", true);
    const anas = await save(ana, "Ana private", false);
    const bens = await save(ben, "Ben private", false);
    const bens2 = await save(ben, "Ben second", false);
    const defaults = async (who: string) => (await list(who)).filter((v) => v.isDefault).map((v) => v.name).sort();

    await makeDefault(ana, team);
    await makeDefault(ana, anas);
    await makeDefault(ben, bens);
    await makeDefault(ben, bens2); // replaces only Ben's first
    expect(await defaults(ana)).toEqual(["Ana private", "Team"]);
    expect(await defaults(ben)).toEqual(["Ben second", "Team"]);

    // Going back to the team's default drops Ana's own, not Ben's.
    await makeDefault(ana, team);
    expect(await defaults(ana)).toEqual(["Team"]);
    expect(await defaults(ben)).toEqual(["Ben second", "Team"]);
  });
});
