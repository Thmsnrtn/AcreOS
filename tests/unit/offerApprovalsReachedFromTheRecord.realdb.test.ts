/**
 * The offer-approval queue is reached from the record (founder ruling
 * 2026-12-21: link it from the lead and opportunity detail views, never
 * from the nav).
 *
 * GET /api/team-readiness/offer-approvals/pending-for counts the offers on
 * ONE lead or ONE property that are waiting for approval. The detail pages
 * show a link to /team/offer-approvals only when that count is above zero.
 *
 *   1. it counts the PENDING approvals of offers on that lead, or on that
 *      property: decided approvals and other records' offers do not count;
 *   2. tenant scope, from both sides: another org's approval on the same
 *      lead id is never counted, nor is an approval row that names this
 *      org but points at another org's offer;
 *   3. it is behind the same admin gate as the queue it links to;
 *   4. a query naming neither or both of leadId / propertyId is refused.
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
// The admin gate, reduced to the decision it makes: a member is refused.
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  requireAdminOrAbove: () => (req: any, res: any, next: any) =>
    req.headers["x-test-role"] === "member" ? res.status(403).json({ error: "FORBIDDEN" }) : next(),
}));

useRealDb("offerApprovalsFromTheRecord");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("offer approvals reached from the record (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let org = 0;
  let other = 0;
  const ids: Record<string, number> = {};

  const ask = async (asOrg: number, query: string, role = "admin") => {
    const { registerTeamReadinessRoutes } = await import("../../server/routes-team-readiness");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: asOrg, name: "From the record", settings: {} };
      req.organizationId = asOrg;
      req.user = { id: "offer-approvals-record-user" };
      next();
    });
    registerTeamReadinessRoutes(app);
    return request(app).get(`/api/team-readiness/offer-approvals/pending-for?${query}`).set("x-test-role", role);
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `From the record ${tag} ${suffix}`, slug: `oa-record-${tag}-${suffix}`, ownerId: `oa-record-${tag}-${suffix}` })
          .returning()
      )[0].id;
    org = await newOrg("a");
    other = await newOrg("b");
    const lead = async (o: number, k: string) =>
      (await db.insert(schema.leads).values({ organizationId: o, firstName: k, lastName: "T" } as any).returning())[0].id;
    ids.lead1 = await lead(org, "one");
    ids.lead2 = await lead(org, "two");
    ids.prop = (
      await db.insert(schema.properties).values({ organizationId: org, apn: `oa-record-${suffix}`, county: "Harris", state: "TX", sizeAcres: "1" } as any).returning()
    )[0].id;
    const offer = async (o: number, v: { leadId?: number; propertyId?: number }) =>
      (await db.insert(schema.offers).values({ organizationId: o, ...v }).returning())[0].id;
    ids.o1 = await offer(org, { leadId: ids.lead1, propertyId: ids.prop });
    ids.o2 = await offer(org, { leadId: ids.lead1 });
    ids.o3 = await offer(org, { leadId: ids.lead2 });
    ids.o4 = await offer(org, { propertyId: ids.prop });
    ids.oOther = await offer(other, { leadId: ids.lead1, propertyId: ids.prop });
    const approval = (o: number, offerId: number, status: string, tag: string) => ({
      organizationId: o,
      offerId,
      submittedBy: tag,
      status,
      thresholdAmount: "100000",
      offerAmount: "150000",
      decidedAt: status === "pending" ? null : new Date(),
    });
    await db.insert(schema.offerApprovals).values([
      approval(org, ids.o1, "pending", "o1-pending"),
      approval(org, ids.o2, "pending", "o2-pending"),
      approval(org, ids.o2, "approved", "o2-approved"),
      approval(org, ids.o3, "declined", "o3-declined"),
      approval(org, ids.o4, "pending", "o4-pending"),
      // Another org's own approval on the same lead and property ids.
      approval(other, ids.oOther, "pending", "other-pending"),
      // A row that names this org but points at another org's offer.
      approval(org, ids.oOther, "pending", "crossed-pending"),
    ]);
  }, 120_000);

  afterAll(async () => {
    if (!db || !org) return;
    const { inArray } = drizzle;
    const orgs = [org, other];
    await db.delete(schema.offerApprovals).where(inArray(schema.offerApprovals.organizationId, orgs));
    await db.delete(schema.offers).where(inArray(schema.offers.organizationId, orgs));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("counts the pending approvals of offers on that lead only", async () => {
    const one = await ask(org, `leadId=${ids.lead1}`);
    expect(one.status).toBe(200);
    expect(one.body).toEqual({ pending: 2 });
    const two = await ask(org, `leadId=${ids.lead2}`);
    expect(two.body).toEqual({ pending: 0 });
  });

  it("counts the pending approvals of offers on that property only", async () => {
    const res = await ask(org, `propertyId=${ids.prop}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ pending: 2 });
  });

  it("never counts another org's approvals or offers on the same ids", async () => {
    // Control: the other org's pending approval is real and countable by it.
    expect((await ask(other, `leadId=${ids.lead1}`)).body).toEqual({ pending: 1 });
    expect((await ask(other, `propertyId=${ids.prop}`)).body).toEqual({ pending: 1 });
  });

  it("is behind the same admin gate as the queue", async () => {
    const res = await ask(org, `leadId=${ids.lead1}`, "member");
    expect(res.status).toBe(403);
    expect(res.body).not.toHaveProperty("pending");
  });

  it("refuses a query naming neither or both records", async () => {
    expect((await ask(org, "")).status).toBe(422);
    expect((await ask(org, `leadId=${ids.lead1}&propertyId=${ids.prop}`)).status).toBe(422);
    expect((await ask(org, "leadId=abc")).status).toBe(422);
  });
});
