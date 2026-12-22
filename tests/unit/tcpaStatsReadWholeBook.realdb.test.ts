/**
 * DEFECT-0171 — the TCPA compliance figures count the WHOLE live lead book.
 *
 * GET /api/compliance/tcpa/stats took `total` and `withConsent` from
 * storage.getLeads — capped at the newest 5000 live leads — and
 * `withoutConsent` / `optedOut` from uncapped reads that also counted
 * soft-deleted leads. The compliance panel divides one by the other, so the
 * consent rate described no population at all.
 *
 * This seeds 5000 fresh consenting leads in front of a handful of OLD leads in
 * every consent state (two of them soft-deleted), proves getLeads drops the
 * old ones, and reads the stats and both lists back through the real routes.
 * Every expected number is counted by hand from the seed below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/utils/permissions", () => ({
  attachPermissionContext: () => (_req: any, _res: any, next: any) => next(),
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  // The caller sees every lead; the assigned-only rule is assignedOnlyLeadRoutes.realdb.
  getUserPermissionContext: async () => null,
}));

useRealDb("tcpaStatsReadWholeBook");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const FRESH = 5000;

describeReal("TCPA compliance figures read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;
  const id: Record<string, number> = {};
  const t0 = Date.now();

  const appFor = async (org: number) => {
    const { registerImportExportRoutes } = await import("../../server/routes-import-export");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "TCPA book", settings: {} };
      req.organizationId = org;
      req.user = { id: "tcpa-book-user" };
      next();
    });
    registerImportExportRoutes(app);
    return app;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const org = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `TCPA book ${tag} ${suffix}`, slug: `tcpa-book-${tag}-${suffix}`, ownerId: `tcpa-book-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    orgId = await org("a");
    otherOrgId = await org("b");

    // OLD leads, one per consent state, each a day apart.
    const old: Array<[string, Record<string, unknown>]> = [
      ["consented", { tcpaConsent: true }],
      ["refused", { tcpaConsent: false }],
      ["unrecorded", { tcpaConsent: null }],
      ["doNotContact", { tcpaConsent: null, doNotContact: true }],
      ["optOutDate", { tcpaConsent: false, optOutDate: new Date(Date.UTC(2021, 0, 1)) }],
      ["deletedUnrecorded", { tcpaConsent: null, deletedAt: new Date() }],
      ["deletedOptedOut", { tcpaConsent: null, doNotContact: true, deletedAt: new Date() }],
    ];
    for (const [i, [name, extra]] of old.entries()) {
      const [l] = await db
        .insert(schema.leads)
        .values({
          organizationId: orgId,
          firstName: "Old",
          lastName: name,
          type: "seller",
          status: "new",
          createdAt: new Date(Date.UTC(2020, 0, 1 + i)),
          ...extra,
        })
        .returning();
      id[name] = l.id;
    }

    // 5000 FRESH leads, newer than all of the above, every one consenting.
    const at = (g: number) => new Date(t0 - 60 * 60 * 1000 + g);
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(schema.leads).values(
        gs.map((g) => ({ organizationId: orgId, firstName: "Fresh", lastName: `Lead${g}`, type: "seller", status: "new", tcpaConsent: true, createdAt: at(g) })),
      );
    }
  }, 240_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { inArray } = drizzle;
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, [orgId, otherOrgId]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
  }, 120_000);

  it("the capped getter really does drop the old leads (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const leads = await storage.getLeads(orgId);
    expect(leads).toHaveLength(5000);
    expect(leads.every((l: { firstName: string }) => l.firstName === "Fresh")).toBe(true);
  }, 60_000);

  it("GET /api/compliance/tcpa/stats counts every live lead, once, in one population", async () => {
    const res = await request(await appFor(orgId)).get("/api/compliance/tcpa/stats");
    expect(res.status).toBe(200);
    // Live: 5000 fresh + 5 old (two old ones are soft-deleted).
    // With consent: 5000 fresh + consented. Without: refused, unrecorded,
    // doNotContact, optOutDate. Opted out: doNotContact, optOutDate.
    expect(res.body).toEqual({ total: 5005, withConsent: 5001, withoutConsent: 4, optedOut: 2 });
    expect(res.body.withConsent + res.body.withoutConsent).toBe(res.body.total);
  }, 60_000);

  it("the no-consent and opted-out lists name the same live leads the stats count", async () => {
    const app = await appFor(orgId);
    const noConsent = await request(app).get("/api/compliance/tcpa/no-consent");
    expect(noConsent.status).toBe(200);
    expect(noConsent.body.map((l: { id: number }) => l.id).sort()).toEqual(
      [id.refused, id.unrecorded, id.doNotContact, id.optOutDate].sort(),
    );
    const optedOut = await request(app).get("/api/compliance/tcpa/opted-out");
    expect(optedOut.status).toBe(200);
    expect(optedOut.body.map((l: { id: number }) => l.id).sort()).toEqual([id.doNotContact, id.optOutDate].sort());
  }, 60_000);

  it("another org's leads are not counted", async () => {
    const { tcpaConsentFigures } = await import("../../server/storage/tcpaConsentFigures");
    expect(await tcpaConsentFigures(otherOrgId)).toEqual({ total: 0, withConsent: 0, withoutConsent: 0, optedOut: 0 });
  }, 60_000);
});
