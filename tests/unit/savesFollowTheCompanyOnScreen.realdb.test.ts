/**
 * A change is saved in the company its page was loaded for, and work is given
 * only to people on the team now. The real company step and routes, on a real
 * database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("savesFollowTheCompanyOnScreen.realdb.test.ts");

const signIn = vi.hoisted(() => (req: { header: (n: string) => string | undefined; user?: object }, res: import("express").Response, next: () => void) => {
  const id = req.header("x-test-user");
  if (!id) return void res.status(401).json({ error: "unauthorized" });
  req.user = { id, email: `${id}@saves.test` };
  next();
});
vi.mock("../../server/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../server/auth")>()), isAuthenticated: signIn }));
vi.mock("../../server/auth/clerkAuth", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../server/auth/clerkAuth")>()), isAuthenticated: signIn }));
vi.mock("../../server/middleware/csrf", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/csrf")>()),
  csrfProtection: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

describe.runIf(realDbAvailable)("saves and assignments follow the company on screen", () => {
  const tag = `sav${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ANN = `${tag}-ann`;
  const GONE = `${tag}-gone`;
  const NEW = `${tag}-new`;
  const WORDS = "This page was showing another company. Reload it before saving.";
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let alder = 0;
  let birch = 0;
  const member = { ann: 0, gone: 0, elsewhere: 0 };

  type Ask = { page?: number; open?: number; who?: string };
  const send = (method: "post" | "put" | "get", url: string, body: object, { page, open = alder, who = ANN }: Ask = {}) => {
    const r = request(app)[method](url).set("x-test-user", who).set("Cookie", `acreos_active_org=${open}`);
    if (page !== undefined) r.set("x-company-id", String(page));
    return method === "get" ? r : r.send(body);
  };
  const tasksIn = async (company: number) => (await db.select().from(s.tasks).where(orm.eq(s.tasks.organizationId, company))).map((t) => t.title).sort();

  beforeAll(async () => {
    const express = (await import("express")).default;
    const cookies = (await import("cookie-parser")).default;
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    // Chained audit rows can't be deleted, and nothing here is about them.
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);
    app = express();
    app.use(express.json(), cookies());
    (await import("../../server/auth/routes")).registerAuthRoutes(app);
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    (await import("../../server/routes-crm-extras")).registerCRMExtrasRoutes(app);
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    const company = async (name: string) =>
      (await db.insert(s.organizations).values({ name, slug: `${tag}-${name}`, ownerId: ANN, subscriptionTier: "scale", onboardingCompleted: true }).returning())[0].id;
    alder = await company("alder");
    birch = await company("birch");
    const join = async (organizationId: number, userId: string, role: string, isActive: boolean) =>
      (await db.insert(s.teamMembers).values({ organizationId, userId, role, isActive, displayName: userId }).returning())[0].id;
    member.ann = await join(alder, ANN, "owner", true);
    member.elsewhere = await join(birch, ANN, "owner", true);
    member.gone = await join(alder, GONE, "member", false);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const made = await db.select({ id: s.organizations.id }).from(s.organizations).where(orm.like(s.organizations.ownerId, `${tag}-%`));
    await deleteOrgRows(db, made.map((o) => o.id));
    await pool.end();
  });

  describe("a page and its company", () => {
    it("every answer names its company, and a change from that page is saved there", async () => {
      const page = await send("get", "/api/organization", {});
      expect(page.headers["x-company-id"]).toBe(String(alder));
      const saved = await send("post", "/api/tasks", { title: "from alder" }, { page: alder });
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
      expect(await tasksIn(alder)).toContain("from alder");
    });

    it("a change from a page showing another company is refused in plain words, and nothing is written", async () => {
      const before = [await tasksIn(alder), await tasksIn(birch)];
      const refused = await send("post", "/api/tasks", { title: "late" }, { page: alder, open: birch });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ error: "COMPANY_CHANGED", message: WORDS });
      expect([await tasksIn(alder), await tasksIn(birch)]).toEqual(before);
    });

    it("a request that names no company is served as before", async () => {
      expect((await send("post", "/api/tasks", { title: "unnamed" }, { open: birch })).status).toBe(201);
      expect(await tasksIn(birch)).toContain("unnamed");
    });

    it("someone with no company left is refused before one is made for them", async () => {
      const refused = await send("post", "/api/tasks", { title: "x" }, { page: alder, open: alder, who: NEW });
      expect(refused.status).toBe(409);
      expect(await db.select().from(s.organizations).where(orm.eq(s.organizations.ownerId, NEW))).toEqual([]);
    });

    it("switching company, signing out, letting a device go and joining a team still work from any page", async () => {
      const switched = await send("post", "/api/auth/switch-organization", { organizationId: birch }, { page: alder, open: birch });
      expect(switched.status, JSON.stringify(switched.body)).toBe(200);
      expect((await send("post", "/api/auth/logout", {}, { page: alder, open: birch })).status).toBe(200);
      expect((await send("post", "/api/push/forget-device", { endpoint: "https://push.example.test/x" }, { page: alder, open: birch })).status).toBe(200);
      const joined = await send("post", "/api/organization/invitations/accept", { token: "no-such-invitation" }, { page: alder, open: birch });
      expect(joined.body.error, "the invitation itself is what is answered about").not.toBe("COMPANY_CHANGED");
    });
  });

  describe("giving work to someone", () => {
    const NOT_NOW = "That person isn't on your team now. Choose someone who is.";

    it("a task goes only to someone on this team now", async () => {
      for (const assignedTo of [member.gone, member.elsewhere]) {
        const refused = await send("post", "/api/tasks", { title: "nobody's", assignedTo });
        expect(refused.status).toBe(400);
        expect(refused.body.message).toBe(NOT_NOW);
      }
      expect(await tasksIn(alder)).not.toContain("nobody's");
      const given = await send("post", "/api/tasks", { title: "ann's", assignedTo: member.ann });
      expect(given.status).toBe(201);
      const moved = await send("put", `/api/tasks/${given.body.id}`, { assignedTo: member.gone });
      expect(moved.status).toBe(400);
      expect(moved.body.message).toBe(NOT_NOW);
    });

    it("a task a former teammate still holds can be edited, and handed on", async () => {
      const [left] = await db.insert(s.tasks).values({ organizationId: alder, title: "left behind", assignedTo: member.gone, createdBy: GONE }).returning();
      const edited = await send("put", `/api/tasks/${left.id}`, { title: "left behind, edited", assignedTo: member.gone });
      expect(edited.status, JSON.stringify(edited.body)).toBe(200);
      const handed = await send("put", `/api/tasks/${left.id}`, { assignedTo: member.ann });
      expect(handed.body.assignedTo).toBe(member.ann);
      expect((await send("put", `/api/tasks/${left.id}`, { assignedTo: null })).body.assignedTo).toBeNull();
    });

    it("a lead says the same", async () => {
      const [lead] = await db.insert(s.leads).values({ organizationId: alder, firstName: "Lee", lastName: tag, type: "seller" }).returning();
      const refused = await send("put", `/api/leads/${lead.id}`, { assignedTo: member.gone });
      expect(refused.status).toBe(400);
      expect(refused.body.message).toBe(NOT_NOW);
    });

    it("what a teammate still holds counts their open leads and tasks here, and nothing else", async () => {
      await db.delete(s.tasks).where(orm.eq(s.tasks.organizationId, alder));
      await db.delete(s.leads).where(orm.eq(s.leads.organizationId, alder));
      const lead = { organizationId: alder, firstName: "Lee", lastName: tag, type: "seller", assignedTo: member.gone };
      await db.insert(s.leads).values([
        lead, { ...lead, status: "contacted" },
        { ...lead, status: "closed" }, { ...lead, status: "dead" }, { ...lead, status: "archived" }, { ...lead, deletedAt: new Date() },
        { ...lead, assignedTo: member.ann }, { ...lead, organizationId: birch },
      ]);
      const task = { organizationId: alder, title: "t", createdBy: ANN, assignedTo: member.gone };
      await db.insert(s.tasks).values([
        task, { ...task, status: "in_progress" }, { ...task, status: "pending" },
        { ...task, status: "completed" }, { ...task, status: "cancelled" },
        { ...task, assignedTo: member.ann }, { ...task, organizationId: birch },
      ]);
      const held = await send("get", `/api/team/${member.gone}/open-work`, {});
      expect(held.status).toBe(200);
      expect(held.body).toEqual({ openLeads: 2, openTasks: 3 });
      expect((await send("get", "/api/team/x/open-work", {})).status).toBe(400);
      const [{ id }] = await db.insert(s.teamMembers).values({ organizationId: alder, userId: NEW, role: "member" }).returning();
      expect((await send("get", `/api/team/${id}/open-work`, {}, { who: NEW })).status).toBe(403);
    });
  });
});
