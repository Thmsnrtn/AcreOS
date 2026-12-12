/**
 * DEFECT-0171 — the Focus List scores every lead it could show, not just the
 * newest 5000.
 *
 * `GET /api/leads/focus` ranks the leads not contacted in the last 24h by the
 * nurturer's score and returns the top ten. It scored the capped list, so a
 * lead the org had worked for months (negotiating, engaged, contacted two days
 * ago) never reached the list once 5000 newer leads existed.
 *
 * Seeds OLD worked leads behind 5000 FRESH unworked ones and drives the real
 * route. Every expected score below is hand-computed from the nurturer's
 * weights (base 50; a 2-day-old contact costs 4):
 *   - workedA: negotiating +25, 3 opens +30 (cap)  → 100 (clamped)
 *   - assigned: qualified +20                       → 66
 *   - workedB: interested +15                       → 61
 *   - fresh:   created an hour ago, never contacted → 50
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

const H = vi.hoisted(() => ({ ctx: undefined as unknown }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/utils/permissions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachPermissionContext: () => (req: any, _res: any, next: any) => {
    req.permissionContext = H.ctx;
    next();
  },
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

useRealDb("focusListReadsWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;
const MEMBER = 4242;
const DAY = 24 * 60 * 60 * 1000;

describeReal("the Focus List scores the whole lead book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  const id: Record<string, number> = {};
  const fresh: number[] = [];

  const appFor = async (org: number) => {
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Focus book", settings: {} };
      req.organizationId = org;
      req.user = { id: "focus-book-user" };
      next();
    });
    registerLeadRoutes(app);
    return app;
  };
  const focus = async () => {
    const res = await request(await appFor(orgId)).get("/api/leads/focus");
    expect(res.status).toBe(200);
    return res.body as Array<{ id: number; score: number }>;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Focus ${tag} ${suffix}`, slug: `focus-${tag}-${suffix}`, ownerId: `focus-${tag}-${suffix}` })
          .returning()
      )[0].id;
    orgId = await newOrg("a");
    otherOrgId = await newOrg("b");

    const now = Date.now();
    const twoDaysAgo = new Date(now - 2 * DAY);
    const lead = async (key: string, extra: Record<string, unknown>, org = orgId) => {
      const [l] = await db
        .insert(schema.leads)
        .values({ organizationId: org, firstName: "Old", lastName: key, type: "seller", status: "new", createdAt: new Date(Date.UTC(2020, 0, 1)), ...extra })
        .returning();
      id[key] = l.id;
    };
    await lead("workedA", { status: "negotiating", emailOpens: 3, lastContactedAt: twoDaysAgo });
    await lead("workedB", { status: "interested", lastContactedAt: twoDaysAgo });
    await lead("assigned", { status: "qualified", lastContactedAt: twoDaysAgo, assignedTo: MEMBER });
    // Same standing as workedA, but each one the list must not show:
    await lead("recent", { status: "negotiating", emailOpens: 3, lastContactedAt: new Date(now - 60 * 60 * 1000) });
    await lead("deleted", { status: "negotiating", emailOpens: 3, lastContactedAt: twoDaysAgo, deletedAt: new Date() });
    await lead("otherOrg", { status: "negotiating", emailOpens: 3, lastContactedAt: twoDaysAgo }, otherOrgId);

    // 5000 FRESH unworked leads, newer than all of the above.
    const t0 = now - 60 * 60 * 1000;
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      const rows = await db
        .insert(schema.leads)
        .values(gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", createdAt: new Date(t0 + g) })))
        .returning({ id: schema.leads.id });
      fresh.push(...rows.map((r: { id: number }) => r.id));
    }
  }, 300_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { inArray } = drizzle;
    const orgs = [orgId, otherOrgId];
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 120_000);

  it("the capped list really does drop the old leads (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { firstName: string }) => l.firstName === "Fresh")).toBe(true);
  }, 60_000);

  it("ranks the old worked leads first, then the newest fresh ones; never a recent, deleted or foreign lead", async () => {
    H.ctx = undefined;
    const list = await focus();
    const newestFresh = fresh.slice(-7).reverse(); // inserted in creation order
    expect(list.map((l) => l.id)).toEqual([id.workedA, id.assigned, id.workedB, ...newestFresh]);
    expect(list.slice(0, 4).map((l) => l.score)).toEqual([100, 66, 61, 50]);
  }, 120_000);

  it("an assigned-only caller's focus is drawn from their own leads, over the whole book", async () => {
    H.ctx = { teamMemberId: MEMBER, permissions: { viewOnlyAssignedLeads: true } };
    try {
      const list = await focus();
      expect(list.map((l) => l.id)).toEqual([id.assigned]);
    } finally {
      H.ctx = undefined;
    }
  }, 120_000);
});
