/**
 * A person limited to the leads assigned to them can see the lead they just
 * added, however they added it: by hand, from a photo, from the road, or by
 * asking Pax. It used to belong to nobody, so it vanished from their list. An
 * assignment rule still decides first, and for everyone else nothing changes.
 * Import history follows the assigned-leads rule.
 *
 * The real route graph over a real database; only sign-in is replaced (by a
 * header) and the network is refused. SYNTHETIC data, own organization.
 */
import http from "node:http";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("limitedPeopleKeepTheirLeads.realdb.test.ts");
vi.setConfig({ testTimeout: 60_000, hookTimeout: 240_000 });

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { header: (n: string) => string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    const id = req.header("x-test-user");
    req.user = { id, email: `${id}@test.test` };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

const tag = `lpk${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const who = { owner: `${tag}-owner`, va: `${tag}-va`, member: `${tag}-member`, limited: `${tag}-limited` };
type Who = keyof typeof who;
const memberIds = {} as Record<Who, number>;
let app: import("express").Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let org: import("../../shared/schema").Organization;
let tools: typeof import("../../server/ai/tools");
let calls = 0;

const send = (as: Who, verb: "get" | "post", url: string, body: Record<string, unknown> = {}) => {
  const r = request(app)[verb](url).set("cf-connecting-ip", `10.9.${++calls >> 8}.${calls & 255}`).set("x-test-user", who[as]);
  return verb === "get" ? r : r.set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
};
const lead = async (id: number) => (await db.select().from(s.leads).where(eq(s.leads.id, id)))[0];

/** Every way a person without the import permission can add a lead. */
const WAYS: Record<string, (as: Who) => Promise<number>> = {
  "the Add lead form": async (as) => {
    const r = await send(as, "post", "/api/leads", { firstName: "Hand", lastName: tag, type: "seller" });
    expect(r.status, r.text).toBe(201);
    return r.body.id;
  },
  "a photo (quick capture)": async (as) => {
    const image = `data:text/plain;base64,${Buffer.from("Dana Reed\n(520) 555-0142\n12 Oak Street\n").toString("base64")}`;
    const r = await send(as, "post", "/api/leads/quick-capture", { image });
    expect(r.status, r.text).toBe(200);
    expect(r.body.lead, r.text).not.toBeNull();
    return r.body.lead.id;
  },
  "a capture from the road": async (as) => {
    const r = await send(as, "post", "/api/field-scout/quick-add", { lat: 34.2, lng: -110.1 });
    expect(r.status, r.text).toBe(201);
    return r.body.leadId;
  },
  "asking Pax": async (as) => {
    const r = await tools.executeTool("create_lead", { first_name: "Pax", last_name: tag }, org, { userId: who[as], turnId: `${tag}-${++calls}` });
    expect(r.success, JSON.stringify(r)).toBe(true);
    return (r.data as { lead: { id: number } }).lead.id;
  },
};

describe.runIf(realDbAvailable)("a person limited to their assigned leads", () => {
  beforeAll(async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("the network is refused in this test"); });
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    tools = await import("../../server/ai/tools");
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    app = (await import("express")).default();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
    [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: who.owner, subscriptionTier: "scale" } as never).returning();
    for (const [k, role, limited] of [["owner", "owner", null], ["va", "va", null], ["member", "member", null], ["limited", "member", true]] as const) {
      const [m] = await db.insert(s.teamMembers)
        .values({ organizationId: org.id, userId: who[k], role, isActive: true, viewOnlyAssignedLeads: limited } as never).returning();
      memberIds[k] = m.id;
    }
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await deleteOrgRows(db, [org.id]).catch(() => undefined);
    await db.delete(s.organizations).where(eq(s.organizations.id, org.id)).catch(() => undefined);
  });

  describe.each(Object.keys(WAYS))("%s", (way) => {
    it.each(["va", "limited"] as const)("gives the lead to the person who added it (%s), who can open it", async (as) => {
      const id = await WAYS[way](as);
      expect((await lead(id)).assignedTo).toBe(memberIds[as]);
      expect((await send(as, "get", `/api/leads/${id}`)).status).toBe(200);
      expect((await send(as === "va" ? "limited" : "va", "get", `/api/leads/${id}`)).status, "nobody else's").toBe(404);
    });

    it.each(["owner", "member"] as const)("changes nothing for %s, who sees every lead", async (as) => {
      expect((await lead(await WAYS[way](as))).assignedTo).toBeNull();
    });
  });

  it("an assignment rule still decides first", async () => {
    const [rule] = await db.insert(s.leadAssignmentRules).values({
      organizationId: org.id, name: "All", ruleType: "round_robin", priority: 1, isActive: true, weightedAssignees: [{ teamMemberId: memberIds.member, weight: 1 }],
    } as never).returning();
    try {
      expect((await lead(await WAYS["the Add lead form"]("va"))).assignedTo).toBe(memberIds.member);
    } finally {
      await db.delete(s.leadAssignmentRules).where(eq(s.leadAssignmentRules.id, rule.id));
    }
  });

  it("import history follows the assigned-leads rule", async () => {
    const job = async (as: Who) => (await db.insert(s.importJobs).values({
      organizationId: org.id, userId: who[as], kind: "leads", status: "completed", errors: [{ row: 2, error: `row of ${as}` }],
    } as never).returning())[0].id;
    const ids = { owner: await job("owner"), limited: await job("limited") };
    const listed = async (as: Who) => {
      const r = await send(as, "get", "/api/import/jobs");
      expect(r.status, r.text).toBe(200);
      return (r.body.jobs as Array<{ id: number }>).map((j) => j.id).sort((a, b) => a - b);
    };
    const all = Object.values(ids).sort((a, b) => a - b);
    expect(await listed("owner")).toEqual(all);
    expect(await listed("member")).toEqual(all);
    expect(await listed("limited")).toEqual([ids.limited]);
    expect(await listed("va")).toEqual([]);
    const one = async (as: Who, id: number) => (await send(as, "get", `/api/import/jobs/${id}`)).status;
    expect(await one("limited", ids.limited)).toBe(200);
    expect(await one("limited", ids.owner)).toBe(404);
    expect(await one("va", ids.owner)).toBe(404);
    expect(await one("member", ids.owner)).toBe(200);
  });
});
