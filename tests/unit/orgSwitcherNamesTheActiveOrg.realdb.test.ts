/**
 * After switching, the header must name the organization the pages are showing
 * (staging walk, 2026-12-21). GET /api/auth/organizations never ran the
 * middleware that resolves the active org, so it always answered null and the
 * switcher fell back to the first org in the list.
 *
 * The real routes and the real middleware, on a real database.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth/clerkAuth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: h.userId, email: `${h.userId}@example.test` };
    req.cookies = Object.fromEntries(String(req.headers.cookie ?? "").split(/; */).filter(Boolean).map((c) => c.split("=", 2)));
    next();
  },
}));
useRealDb("orgSwitcherNamesTheActiveOrg.realdb.test.ts");

const tag = `orgsw-${randomUUID().slice(0, 8)}`;

describe.runIf(realDbAvailable)("GET /api/auth/organizations names the active org", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  const ids = { own: 0, client: 0, stranger: 0 };
  let app: express.Express;

  beforeAll(async () => {
    h.userId = `${tag}-va`;
    const { db } = await import("../../server/db");
    const { organizations, teamMembers } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const mk = async (name: string, ownerId: string) =>
      (await db.insert(organizations).values({ name: `${tag} ${name}`, slug: `${tag}-${name}`, ownerId, lastActiveAt: new Date() } as never).returning())[0].id;
    ids.own = await mk("own", h.userId);
    // 2026-12-30: a company its owner uses. One that was only made at sign-in
    // and never set up gives way to the team joined; the last test says so.
    await db.update(organizations).set({ onboardingCompleted: true }).where(eq(organizations.id, ids.own));
    ids.client = await mk("client", `${tag}-boss`);
    ids.stranger = await mk("stranger", `${tag}-other`);
    await db.insert(teamMembers).values({ organizationId: ids.client, userId: h.userId, role: "va", isActive: true, displayName: "VA" } as never);
    const { registerAuthRoutes } = await import("../../server/auth/routes");
    app = express();
    app.use(express.json());
    registerAuthRoutes(app);
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, teamMembers } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    const all = Object.values(ids).filter(Boolean);
    if (!all.length) return;
    await db.delete(teamMembers).where(inArray(teamMembers.organizationId, all));
    await db.delete(organizations).where(inArray(organizations.id, all)).catch(() => undefined);
  });

  it("before a switch it is the user's own org; after one it is the org switched to", async () => {
    const agent = request.agent(app);
    const before = await agent.get("/api/auth/organizations");
    expect(before.status).toBe(200);
    expect(before.body.organizations.map((o: { id: number }) => o.id).sort()).toEqual([ids.own, ids.client].sort());
    expect(before.body.activeOrganizationId).toBe(ids.own);

    const body = { organizationId: ids.client };
    const forged = await agent.post("/api/auth/switch-organization").send(body);
    expect(forged.status, "a write without the page's token is refused").toBe(403);
    expect((await agent.get("/api/auth/organizations")).body.activeOrganizationId).toBe(ids.own);

    const switched = await agent.post("/api/auth/switch-organization").set("Cookie", "csrf_token=t1").set("x-csrf-token", "t1").send(body);
    expect(switched.status).toBe(200);
    expect((await agent.get("/api/auth/organizations")).body.activeOrganizationId).toBe(ids.client);
  });

  it("a cookie for an org the user does not belong to is not honoured", async () => {
    const res = await request(app).get("/api/auth/organizations").set("Cookie", `acreos_active_org=${ids.stranger}`);
    expect(res.body.activeOrganizationId).toBe(ids.own);
  });

  it("someone who never set up their own company is shown the team they joined", async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.update(organizations).set({ onboardingCompleted: false }).where(eq(organizations.id, ids.own));
    const res = await request(app).get("/api/auth/organizations");
    expect(res.body.activeOrganizationId).toBe(ids.client);
    expect(res.body.organizations.map((o: { id: number }) => o.id)).toContain(ids.own);
  });
});
