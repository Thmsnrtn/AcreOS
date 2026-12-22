/**
 * The offer-approval queue lists every pending approval, not the newest 200 rows.
 *
 * `GET /api/team-readiness/offer-approvals` used to return the 200 newest
 * approvals of ANY status, and the page split that list into "Pending" and
 * "Recently decided". A pending approval older than 200 newer rows therefore
 * left the queue: the page read "No offers awaiting approval" while an offer
 * over the org's threshold sat held, undecidable from the only screen that
 * decides it.
 *
 * The route now lists pending approvals oldest first (up to 500, with
 * `pendingBeyond` counting the rest) and, separately, the 200 most recently
 * DECIDED approvals.
 *
 * The book org holds 3 pending approvals older than everything else, 210
 * decided ones, and 1 newer pending. The cap org holds 502 pending.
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
vi.mock("../../server/utils/permissions", async (orig) => ({
  ...(await orig<typeof import("../../server/utils/permissions")>()),
  requireAdminOrAbove: () => (_req: any, _res: any, next: any) => next(),
}));

useRealDb("offerApprovalsQueue");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const MIN = 60 * 1000;

type Row = { id: number; organizationId: number; status: string; submittedBy: string; createdAt: string; decidedAt: string | null };
type Listing = { approvals: Row[]; pendingBeyond: number };

describeReal("offer approval queue (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let capOrg = 0;
  let otherOrg = 0;
  let emptyOrg = 0;

  const list = async (org: number) => {
    const { registerTeamReadinessRoutes } = await import("../../server/routes-team-readiness");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Offer approvals", settings: {} };
      req.organizationId = org;
      req.user = { id: "offer-approvals-user" };
      next();
    });
    registerTeamReadinessRoutes(app);
    const res = await request(app).get("/api/team-readiness/offer-approvals");
    expect(res.status).toBe(200);
    return res.body as Listing;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Offer approvals ${tag} ${suffix}`, slug: `offer-approvals-${tag}-${suffix}`, ownerId: `offer-approvals-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    capOrg = await newOrg("cap");
    otherOrg = await newOrg("other");
    emptyOrg = await newOrg("empty");

    const offerFor = async (org: number) =>
      (await db.insert(schema.offers).values({ organizationId: org }).returning())[0].id;
    const offerIds = new Map<number, number>();
    for (const org of [bookOrg, capOrg, otherOrg]) offerIds.set(org, await offerFor(org));

    const now = Date.now();
    const row = (org: number, tag: string, status: string, createdMinAgo: number, decidedMinAgo: number | null) => ({
      organizationId: org,
      offerId: offerIds.get(org)!,
      submittedBy: tag,
      status,
      thresholdAmount: "100000",
      offerAmount: "150000",
      createdAt: new Date(now - createdMinAgo * MIN),
      decidedAt: decidedMinAgo === null ? null : new Date(now - decidedMinAgo * MIN),
    });
    await db.insert(schema.offerApprovals).values([
      // Three pending approvals older than every decided one.
      ...Array.from({ length: 3 }, (_, i) => row(bookOrg, `old-pending-${i}`, "pending", 20_000 - i, null)),
      // 210 decided: decided-i was CREATED (5000 - i) minutes ago and DECIDED
      // i minutes ago, so creation order and decision order run opposite ways.
      ...Array.from({ length: 210 }, (_, i) =>
        row(bookOrg, `decided-${i}`, i % 2 ? "approved" : "declined", 5_000 - i, i),
      ),
      row(bookOrg, "new-pending", "pending", 1, null),
      ...Array.from({ length: 2 }, (_, i) => row(otherOrg, `other-${i}`, "pending", 30_000, null)),
    ]);
    await db
      .insert(schema.offerApprovals)
      .values(Array.from({ length: 502 }, (_, i) => row(capOrg, `cap-${i}`, "pending", 10_000 - i, null)));
  }, 120_000);

  afterAll(async () => {
    if (!db || !bookOrg) return;
    const { inArray } = drizzle;
    const orgs = [bookOrg, capOrg, otherOrg, emptyOrg];
    await db.delete(schema.offerApprovals).where(inArray(schema.offerApprovals.organizationId, orgs));
    await db.delete(schema.offers).where(inArray(schema.offers.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("lists every pending approval, oldest first, however many newer rows there are", async () => {
    const b = await list(bookOrg);
    const pending = b.approvals.filter((a) => a.status === "pending");
    expect(pending.map((a) => a.submittedBy)).toEqual(["old-pending-0", "old-pending-1", "old-pending-2", "new-pending"]);
    expect(b.pendingBeyond).toBe(0);
    expect(b.approvals.every((a) => a.organizationId === bookOrg)).toBe(true);
  });

  it("the history is the 200 most recently decided, newest decision first", async () => {
    const b = await list(bookOrg);
    const decided = b.approvals.filter((a) => a.status !== "pending");
    expect(decided).toHaveLength(200);
    expect(decided.map((a) => a.submittedBy)).toEqual(Array.from({ length: 200 }, (_, i) => `decided-${i}`));
  });

  it("a queue past the cap lists the oldest 500 and counts the rest", async () => {
    const b = await list(capOrg);
    expect(b.approvals).toHaveLength(500);
    expect(b.approvals.map((a) => a.submittedBy)).toEqual(Array.from({ length: 500 }, (_, i) => `cap-${i}`));
    expect(b.pendingBeyond).toBe(2);
  });

  it("an empty org reads an empty queue", async () => {
    expect(await list(emptyOrg)).toEqual({ approvals: [], pendingBeyond: 0 });
  });
});
