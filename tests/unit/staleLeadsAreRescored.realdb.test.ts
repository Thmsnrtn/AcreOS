/**
 * Background lead scoring keeps scoring. Before, an id cursor that only ever
 * rose meant each lead was scored once for life, so hot/warm/cold froze.
 *
 * The run stays bounded: at most `scoringLimit` leads, each at most once a day,
 * the longest-waiting first. And scoring a lead every day must not look like
 * someone working it: `updatedAt` (which the stale-lead alert reads), a follow-up
 * date already set, and the timeline are left alone when nothing changed.
 *
 * Real database, real service. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("staleLeadsAreRescored");
const describeReal = realDbAvailable ? describe : describe.skip;
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const DAY = 86_400_000;
const LEADS = 45;
const LIMIT = 20;
const OLD = new Date(Date.now() - 200 * DAY);
const FOLLOW_UP = new Date(Date.now() + 3 * DAY);

describeReal("stale leads are rescored (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let nurturer: typeof import("../../server/services/leadNurturer").leadNurturerService;
  let orgId = 0;

  const run = async () => {
    const r = await nurturer.processLeadsForOrg(orgId, { scoringLimit: LIMIT, generateFollowUps: false, checkAging: false });
    expect(r.errors).toEqual([]);
    return r.scored;
  };
  const rows = () => db.select().from(schema.leads).where(drizzle.eq(schema.leads.organizationId, orgId)).orderBy(schema.leads.id);
  const activities = () => db.select().from(schema.leadActivities).where(drizzle.eq(schema.leadActivities.organizationId, orgId));
  const age = (days: number) =>
    db.update(schema.leads).set({ lastScoreAt: new Date(Date.now() - days * DAY) }).where(drizzle.eq(schema.leads.organizationId, orgId));

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ leadNurturerService: nurturer } = await import("../../server/services/leadNurturer"));
    orgId = (
      await db.insert(schema.organizations).values({ name: `RS ${suffix}`, slug: `rs-${suffix}`, ownerId: `rs-${suffix}` }).returning({ id: schema.organizations.id })
    )[0].id;
    await db.insert(schema.leads).values(
      Array.from({ length: LEADS }, (_, i) => ({ organizationId: orgId, firstName: "L", lastName: `${i}`, type: "seller", status: "new", createdAt: OLD, updatedAt: OLD, nextFollowUpAt: FOLLOW_UP })),
    );
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq, like } = drizzle;
    await db.delete(schema.leadActivities).where(eq(schema.leadActivities.organizationId, orgId));
    await db.delete(schema.activityLog).where(eq(schema.activityLog.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.jobCursors).where(like(schema.jobCursors.jobType, `lead_nurturing_${orgId}`));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("a run scores at most its limit, reaches every lead, then has nothing to do", async () => {
    const scored: number[] = [];
    for (let i = 0; i < 5; i++) scored.push(await run());
    expect(scored).toEqual([LIMIT, LIMIT, LEADS - 2 * LIMIT, 0, 0]);
  }, 60_000);

  it("a lead last scored over a day ago is scored again, whatever its id", async () => {
    await age(2);
    // A lead someone has just worked: its score must move with it.
    const [first] = await rows();
    await db.update(schema.leads).set({ status: "negotiating", responses: 3, lastContactedAt: new Date(), lastScoreAt: new Date(Date.now() - 3 * DAY) }).where(drizzle.and(drizzle.eq(schema.leads.id, first.id), drizzle.eq(schema.leads.organizationId, orgId)));
    const scored: number[] = [];
    for (let i = 0; i < 4; i++) scored.push(await run());
    expect(scored).toEqual([LIMIT, LIMIT, LEADS - 2 * LIMIT, 0]);
    const after = (await rows())[0];
    expect(after.score ?? 0).toBeGreaterThan(first.score ?? 0);
    expect(after.nurturingStage).not.toBe(first.nurturingStage);
  }, 60_000);

  it("rescoring an unchanged lead is not activity on it", async () => {
    const before = (await activities()).length;
    await age(2);
    for (let i = 0; i < 3; i++) await run();
    expect((await activities()).length).toBe(before);
    for (const l of await rows()) {
      expect(l.updatedAt?.getTime(), "updatedAt moved, so a stale lead would never go stale").toBe(OLD.getTime());
      expect(l.nextFollowUpAt?.getTime(), "the follow-up date was pushed out").toBe(FOLLOW_UP.getTime());
    }
  }, 60_000);
});
