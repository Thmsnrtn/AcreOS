/**
 * Real routes on a real database: what editing a campaign may change, and that
 * an A/B test which never sent anything cannot be made or won.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { AB_TESTS_NOT_RUN, AB_TEST_NO_SENDS } from "../../shared/outreach/abTests";

useRealDb("campaignEditAndAbTests");

vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: req.header("x-test-user"), email: `${req.header("x-test-user")}@campaign-edit.test` };
    next();
  },
}));

describe.runIf(realDbAvailable)("editing a campaign, and A/B tests", () => {
  const tag = `ce${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const mine = `${tag}-a`;
  const theirs = `${tag}-b`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgs: number[] = [];

  const campaign = async (orgId: number, over: object = {}) =>
    (await db.insert(schema.campaigns).values({ organizationId: orgId, name: "Fall", type: "direct_mail", status: "draft", subject: "S", content: "C", ...over } as never).returning())[0];
  const row = async (id: number) => (await db.select().from(schema.campaigns).where(orm.eq(schema.campaigns.id, id)))[0];
  const put = (user: string, id: number, body: object) => request(app).put(`/api/campaigns/${id}`).set("x-test-user", user).send(body);
  const abTest = async (campaignId: number, sent: [number, number]) => {
    const [test] = await db.insert(schema.abTests).values({ organizationId: orgs[0], campaignId, name: "Old test", testType: "subject", status: "running" } as never).returning();
    await db.insert(schema.abTestVariants).values([
      { testId: test.id, name: "A", isControl: true, subject: "Subject A", sent: sent[0], responded: 1 },
      { testId: test.id, name: "B", isControl: false, subject: "Subject B", sent: sent[1], responded: 9 },
    ] as never);
    return test.id;
  };

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    for (const ownerId of [mine, theirs]) {
      const [org] = await db.insert(schema.organizations).values({ name: ownerId, slug: ownerId, ownerId, subscriptionTier: "scale" } as never).returning();
      orgs.push(org.id);
      await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: ownerId, role: "owner", isActive: true } as never);
    }
  }, 120_000);
  afterAll(async () => {
    const tests = db ? await db.select({ id: schema.abTests.id }).from(schema.abTests).where(orm.inArray(schema.abTests.organizationId, orgs)) : [];
    if (tests.length) await db.delete(schema.abTestVariants).where(orm.inArray(schema.abTestVariants.testId, tests.map((t) => t.id)));
    const mineOnly = db ? await db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(orm.inArray(schema.campaigns.organizationId, orgs)) : [];
    if (mineOnly.length) await db.delete(schema.campaignVariants).where(orm.inArray(schema.campaignVariants.campaignId, mineOnly.map((c) => c.id)));
    if (orgs.length) await deleteOrgRows(db as never, orgs);
    await (await import("../../server/db")).pool.end();
  });

  it("changes the words, the planned date and the budget", async () => {
    const c = await campaign(orgs[0]);
    const r = await put(mine, c.id, { name: "Spring", subject: "New", content: "Hello", scheduledDate: "2027-03-01", budget: "250" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await row(c.id)).toMatchObject({ name: "Spring", subject: "New", content: "Hello", budget: "250", status: "draft" });
    expect((await put(mine, c.id, { subject: null, scheduledDate: null, budget: null })).status).toBe(200);
    expect(await row(c.id)).toMatchObject({ subject: null, scheduledDate: null, budget: null });
  });

  it.each([
    { totalSent: 0 }, { totalResponded: 50 }, { spent: "0" }, { organizationId: 1 }, { type: "email" }, { trackingCode: "X" },
    { status: "completed" }, { optimizationScore: 100 }, { id: 9 },
  ])("refuses %j and changes nothing", async (body) => {
    const c = await campaign(orgs[0]);
    const r = await put(mine, c.id, { name: "Changed", ...body });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(await row(c.id)).toEqual(c);
  });

  it("the message is a record once it has been sent, but the campaign can still be paused", async () => {
    const c = await campaign(orgs[0], { totalSent: 3, status: "active" });
    const r = await put(mine, c.id, { content: "Rewritten" });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("already been sent");
    expect((await put(mine, c.id, { status: "paused" })).status).toBe(200);
    expect(await row(c.id)).toMatchObject({ content: "C", status: "paused", totalSent: 3 });
  });

  it("another organization's campaign is not found", async () => {
    const c = await campaign(orgs[0]);
    for (const body of [{ content: "Theirs" }, { name: "Theirs" }]) expect((await put(theirs, c.id, body)).status).toBe(404);
    expect(await row(c.id)).toEqual(c);
  });

  it("a teammate who may not send mail cannot ask who a mailing would reach", async () => {
    const c = await campaign(orgs[0]);
    const member = `${tag}-m`;
    await db.insert(schema.teamMembers).values({ organizationId: orgs[0], userId: member, role: "member", isActive: true } as never);
    const ask = (user: string) => request(app).post(`/api/campaigns/${c.id}/pre-send-check`).set("x-test-user", user).send({ leadIds: [1] });
    const refused = await ask(member);
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(refused.body.leftOut).toBeUndefined();
    expect((await ask(mine)).status).toBe(200);
  });

  it("nothing new can be made, started or handed its own numbers", async () => {
    const c = await campaign(orgs[0]);
    const id = await abTest(c.id, [0, 0]);
    const as = (r: request.Test) => r.set("x-test-user", mine);
    const answers = await Promise.all([
      as(request(app).post(`/api/campaigns/${c.id}/ab-test`)).send({ name: "New" }),
      as(request(app).patch(`/api/ab-tests/${id}/start`)).send({}),
      as(request(app).post(`/api/ab-tests/${id}/variants`)).send({ name: "C" }),
      as(request(app).patch(`/api/ab-test-variants/1/metrics`)).send({ sent: 100, responded: 90 }),
      as(request(app).post(`/api/campaigns/${c.id}/variants`)).send({ name: "Variant A", splitPercent: 50 }),
    ]);
    for (const r of answers) {
      expect(r.status).toBe(400);
      expect(r.body.message).toBe(AB_TESTS_NOT_RUN);
    }
    expect(await db.select().from(schema.abTests).where(orm.eq(schema.abTests.campaignId, c.id))).toHaveLength(1);
    expect(await db.select().from(schema.campaignVariants).where(orm.eq(schema.campaignVariants.campaignId, c.id))).toHaveLength(0);
  });

  it.each([[[0, 0]], [[40, 0]]] as Array<[[number, number]]>)("a test with sends %j has no winner, and its record stays readable", async (sent) => {
    const c = await campaign(orgs[0]);
    const id = await abTest(c.id, sent);
    const complete = await request(app).patch(`/api/ab-tests/${id}/complete`).set("x-test-user", mine).send({});
    expect(complete.status).toBe(400);
    expect(complete.body.message).toBe(AB_TEST_NO_SENDS);
    // A winner saved before this change is not applied either.
    const [b] = await db.select().from(schema.abTestVariants).where(orm.and(orm.eq(schema.abTestVariants.testId, id), orm.eq(schema.abTestVariants.name, "B")));
    await db.update(schema.abTests).set({ status: "completed", winnerId: b.id } as never).where(orm.eq(schema.abTests.id, id));
    const apply = await request(app).post(`/api/ab-tests/${id}/apply-winner`).set("x-test-user", mine).send({});
    expect(apply.status).toBe(400);
    expect(apply.body.message).toBe(AB_TEST_NO_SENDS);
    expect((await row(c.id)).subject).toBe("S");

    const list = await request(app).get("/api/ab-tests").set("x-test-user", mine);
    expect(list.body.find((t: { id: number }) => t.id === id)).toMatchObject({ name: "Old test", variants: [{ name: "A" }, { name: "B" }] });
  });

  it("a saved campaign variant with no sends cannot be declared the winner", async () => {
    const c = await campaign(orgs[0]);
    const variants = await db.insert(schema.campaignVariants).values([{ campaignId: c.id, name: "A" }, { campaignId: c.id, name: "B" }] as never).returning();
    const r = await request(app).post(`/api/campaigns/${c.id}/variants/${variants[1].id}/declare-winner`).set("x-test-user", mine).send({});
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.message).toBe(AB_TEST_NO_SENDS);
    const list = await request(app).get(`/api/campaigns/${c.id}/variants`).set("x-test-user", mine);
    expect(list.body).toHaveLength(2);
  });
});
