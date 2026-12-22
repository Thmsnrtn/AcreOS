/**
 * The lead score has two implementations: the nurturer's
 * `calculateLeadScore` (JS, what every row's badge shows) and
 * `leadRepo.computedScoreSql` (SQL, what the hot/warm/cold list pages by and
 * what the Leads page's quality distribution counts). The SQL one claimed a
 * lockstep pin, `leadStageSql.test.ts`, that never existed, and with nothing
 * holding them together they had drifted: a last contact dated in the future
 * scored +0 in JS and up to +20 in SQL, so a stage-filtered list could hold a
 * lead whose own badge put it in another stage.
 *
 * Part 1 pins the two row by row over a grid of every status, source,
 * engagement and contact age (past, never, future), and the four stage bands
 * against `segmentLead`.
 *
 * Part 2 drives `GET /api/leads/quality-distribution`, which replaced a tier
 * mix the browser derived from the rows of the page on screen and labelled
 * "{n} total". Expected figures are hand-computed from the nurturer's weights
 * (base 50; −2 a day since contact, at most −20). Contact ages carry a half day
 * so no row sits on a day boundary between the JS and SQL clocks.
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

useRealDb("leadScoreSqlLockstep");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const MEMBER = 4343;

const STATUSES = ["new", "mailed", "responded", "interested", "qualified", "negotiating", "accepted", "under_contract", "closed", "dead"];
const SOURCES = ["referral", "website", "tax_list", null];
const ENGAGEMENT: Array<[number, number]> = [[0, 0], [1, 0], [0, 1], [3, 2]];
/** Days since last contact; null = never contacted. Negative = dated in the future. */
const CONTACT_AGES: Array<number | null> = [null, 0.5, 3.5, 7.5, 8.5, 12.5, 40.5, -2.5, -9.5];

describeReal("the lead score's SQL mirror and the quality distribution (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let gridOrg = 0;
  let bookOrg = 0;
  let otherOrg = 0;

  const appFor = async (org: number) => {
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Lead quality book", settings: {} };
      req.organizationId = org;
      req.user = { id: "lead-quality-user" };
      next();
    });
    registerLeadRoutes(app);
    return app;
  };
  const distribution = async (org: number) => {
    const res = await request(await appFor(org)).get("/api/leads/quality-distribution");
    expect(res.status).toBe(200);
    return res.body as { total: number; tiers: Record<"A" | "B" | "C" | "D", number>; overdue: number };
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Lead quality ${tag} ${suffix}`, slug: `lead-quality-${tag}-${suffix}`, ownerId: `lead-quality-${tag}-${suffix}` })
          .returning()
      )[0].id;
    gridOrg = await newOrg("grid");
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");

    const now = Date.now();
    const ago = (days: number) => new Date(now - days * DAY);

    // Part 1 grid: every status x contact age x responses, cycling source and engagement.
    const grid: Record<string, unknown>[] = [];
    let k = 0;
    for (const status of STATUSES) {
      for (const age of CONTACT_AGES) {
        for (const responses of [0, 2]) {
          const [opens, clicks] = ENGAGEMENT[k % ENGAGEMENT.length];
          grid.push({
            organizationId: gridOrg,
            firstName: "Grid",
            lastName: `L${k}`,
            type: "seller",
            status,
            source: SOURCES[(k >> 1) % SOURCES.length],
            emailOpens: opens,
            emailClicks: clicks,
            responses,
            lastContactedAt: age === null ? null : ago(age),
            // A never-contacted lead is aged from its creation.
            createdAt: age === null ? ago(1.5 + (k % 20)) : ago(400),
          });
          k++;
        }
      }
    }
    await db.insert(schema.leads).values(grid);

    // Part 2 book.
    const lead = (extra: Record<string, unknown>, org = bookOrg) => ({
      organizationId: org,
      firstName: "Book",
      lastName: "Lead",
      type: "seller",
      status: "new",
      createdAt: ago(400),
      lastContactedAt: ago(0.5),
      ...extra,
    });
    await db.insert(schema.leads).values([
      // A: negotiating +25, one open +10 → 85
      lead({ status: "negotiating", emailOpens: 1 }),
      lead({ status: "negotiating", emailOpens: 1 }),
      lead({ status: "negotiating", emailOpens: 1 }),
      // A on its floor: interested +15, one click +15 → 80
      lead({ status: "interested", emailClicks: 1 }),
      // B on its floor: website source +10 → 60
      lead({ source: "website" }),
      // B: qualified +20 → 70 (two assigned to MEMBER)
      lead({ status: "qualified" }),
      lead({ status: "qualified" }),
      lead({ status: "qualified", assignedTo: MEMBER }),
      lead({ status: "qualified", assignedTo: MEMBER }),
      // C on its floor: contacted 5 days ago → 50 − 10 = 40
      lead({ lastContactedAt: ago(5.5) }),
      lead({ lastContactedAt: ago(5.5) }),
      lead({ lastContactedAt: ago(5.5) }),
      lead({ lastContactedAt: ago(5.5) }),
      lead({ lastContactedAt: ago(5.5) }),
      // C, not overdue: never contacted, created 2 days ago → 50 − 4 = 46
      lead({ lastContactedAt: null, createdAt: ago(2.5) }),
      // C: contact dated 9.5 days in the FUTURE → JS 50 (no bonus); the old SQL said 70 (B)
      lead({ lastContactedAt: new Date(now + 9.5 * DAY) }),
      // D, overdue: contacted 12 days ago → 50 − 20 = 30
      lead({ lastContactedAt: ago(12.5) }),
      lead({ lastContactedAt: ago(12.5) }),
      // D, overdue: never contacted, created 9 days ago → 50 − 18 = 32
      lead({ lastContactedAt: null, createdAt: ago(9.5) }),
      // Never counted: a deleted A, and another org's A.
      lead({ status: "negotiating", emailOpens: 1, deletedAt: new Date() }),
      lead({ status: "negotiating", emailOpens: 1 }, otherOrg),
    ]);
  }, 120_000);

  afterAll(async () => {
    if (!db || !gridOrg) return;
    const { inArray } = drizzle;
    const orgs = [gridOrg, bookOrg, otherOrg];
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("computedScoreSql equals calculateLeadScore on every row of the grid", async () => {
    const { leadRepo } = await import("../../server/storage/leadRepo");
    const { leadNurturerService } = await import("../../server/services/leadNurturer");
    const { eq } = drizzle;
    const rows = await db
      .select({ lead: schema.leads, sqlScore: leadRepo.computedScoreSql() })
      .from(schema.leads)
      .where(eq(schema.leads.organizationId, gridOrg));
    expect(rows).toHaveLength(STATUSES.length * CONTACT_AGES.length * 2);

    const drift = rows
      .map((r: { lead: any; sqlScore: number }) => ({
        id: r.lead.id,
        status: r.lead.status,
        lastContactedAt: r.lead.lastContactedAt,
        js: leadNurturerService.calculateLeadScore(r.lead).score,
        sql: Number(r.sqlScore),
      }))
      .filter((r: { js: number; sql: number }) => r.js !== r.sql);
    expect(drift).toEqual([]);

    // Vacuity: the grid really spans the score range and the future-dated rows.
    const scores: number[] = rows.map((r: { sqlScore: number }) => Number(r.sqlScore));
    expect(Math.min(...scores)).toBe(0);
    expect(Math.max(...scores)).toBe(100);
    expect(rows.filter((r: { lead: any }) => r.lead.lastContactedAt && new Date(r.lead.lastContactedAt).getTime() > Date.now()).length).toBe(40);
  });

  it("each SQL stage band holds exactly the rows segmentLead puts in that stage", async () => {
    const { leadRepo } = await import("../../server/storage/leadRepo");
    const { leadNurturerService } = await import("../../server/services/leadNurturer");
    const { and, eq } = drizzle;
    const all = await db.select().from(schema.leads).where(eq(schema.leads.organizationId, gridOrg));
    for (const stage of ["hot", "warm", "cold", "dead"] as const) {
      const inBand = await db
        .select({ id: schema.leads.id })
        .from(schema.leads)
        .where(and(eq(schema.leads.organizationId, gridOrg), leadRepo.stageConditionSql.call(null as never, stage)));
      const expected = all
        .filter((l: any) => leadNurturerService.segmentLead(leadNurturerService.calculateLeadScore(l).score) === stage)
        .map((l: any) => l.id)
        .sort((a: number, b: number) => a - b);
      expect(expected.length).toBeGreaterThan(0);
      expect(inBand.map((r: { id: number }) => r.id).sort((a: number, b: number) => a - b)).toEqual(expected);
    }
  });

  it("the distribution counts every live lead in the org, by tier, with the overdue count", async () => {
    H.ctx = undefined;
    expect(await distribution(bookOrg)).toEqual({ total: 19, tiers: { A: 4, B: 5, C: 7, D: 3 }, overdue: 3 });
  });

  it("an assigned-only caller counts only their own leads, as the list shows them", async () => {
    H.ctx = { permissions: { viewOnlyAssignedLeads: true }, teamMemberId: MEMBER };
    expect(await distribution(bookOrg)).toEqual({ total: 2, tiers: { A: 0, B: 2, C: 0, D: 0 }, overdue: 0 });
    // The list's own rule for an assigned-only caller with no team member: unassigned leads only.
    H.ctx = { permissions: { viewOnlyAssignedLeads: true }, teamMemberId: undefined };
    expect(await distribution(bookOrg)).toEqual({ total: 17, tiers: { A: 4, B: 3, C: 7, D: 3 }, overdue: 3 });
    H.ctx = undefined;
  });

  it("an empty org reads zero, not an error", async () => {
    H.ctx = undefined;
    const [{ id: emptyOrg }] = await db
      .insert(schema.organizations)
      .values({ name: `Lead quality empty ${suffix}`, slug: `lead-quality-empty-${suffix}`, ownerId: `lead-quality-empty-${suffix}` })
      .returning();
    try {
      expect(await distribution(emptyOrg)).toEqual({ total: 0, tiers: { A: 0, B: 0, C: 0, D: 0 }, overdue: 0 });
    } finally {
      await db.delete(schema.organizations).where(drizzle.eq(schema.organizations.id, emptyOrg));
    }
  });
});
