/**
 * "A lead scores 80 or more" reaches the team's channel.
 *
 * The message is on by default in Settings > Integrations and was never sent:
 * it was checked when a lead was created, before any score exists. It now goes
 * out from the places that write a score, once, when a lead reaches the line.
 *
 * Real database, real scorers. Only the outgoing post is replaced.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

const sent = vi.hoisted(() => [] as Array<{ org: number; key: string; title: string; body: string }>);
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/services/teamWebhookDispatcher", () => ({
  dispatchTeamEvent: async (org: number, key: string, p: { title: string; body: string }) => { sent.push({ org, key, title: p.title, body: p.body }); },
}));

useRealDb("bigLeadAlert");
const describeReal = realDbAvailable ? describe : describe.skip;
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

describeReal("a lead reaching a score of 80 is told to the team (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let d: typeof import("drizzle-orm");
  let orgId = 0;

  const nightly = async () => {
    const { leadNurturerService } = await import("../../server/services/leadNurturer");
    const r = await leadNurturerService.processLeadsForOrg(orgId, { generateFollowUps: false, checkAging: false });
    expect(r.errors).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 60));
  };
  const add = async (rows: Array<Partial<import("../../shared/schema").Lead> & { firstName: string }>) =>
    db.insert(s.leads).values(rows.map((r) => ({ organizationId: orgId, lastName: "Lee", type: "seller", status: "new", lastContactedAt: new Date(), ...r }))).returning({ id: s.leads.id });
  const again = () => db.update(s.leads).set({ lastScoreAt: null }).where(d.eq(s.leads.organizationId, orgId));

  beforeAll(async () => {
    d = await import("drizzle-orm");
    s = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    orgId = (await db.insert(s.organizations).values({ name: `Big ${suffix}`, slug: `big-${suffix}`, ownerId: `big-${suffix}` }).returning({ id: s.organizations.id }))[0].id;
  }, 120_000);
  beforeEach(async () => {
    sent.length = 0;
    for (const t of [s.leadScoreHistory, s.leadActivities]) await db.delete(t).where(d.eq(t.organizationId, orgId));
    await db.delete(s.leads).where(d.eq(s.leads.organizationId, orgId));
  });
  afterAll(async () => {
    if (!db || !orgId) return;
    for (const t of [s.leadScoreHistory, s.leadActivities, s.activityLog, s.leads, s.leadScoringProfiles]) await db.delete(t).where(d.eq(t.organizationId, orgId));
    await db.delete(s.jobCursors).where(d.eq(s.jobCursors.jobType, `lead_nurturing_${orgId}`));
    await db.delete(s.organizations).where(d.eq(s.organizations.id, orgId));
  }, 120_000);

  it("the nightly pass tells the team once, and not again the next night", async () => {
    const [{ id }] = await add([{ firstName: "Ann", status: "accepted" }, { firstName: "Quiet" }]);
    await nightly();
    expect(sent).toEqual([{ org: orgId, key: "big_lead_arrived", title: "A lead now scores 80 or more", body: `Ann Lee (lead ${id}): 85 out of 100` }]);
    await again();
    await nightly();
    expect(sent).toHaveLength(1);
  }, 60_000);

  it("one run sends one message, however many leads it found", async () => {
    await add(Array.from({ length: 13 }, (_, i) => ({ firstName: `P${i}`, status: "accepted" })));
    await nightly();
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe("13 leads now score 80 or more");
    expect(sent[0].body.split("\n")).toHaveLength(11);
    expect(sent[0].body).toMatch(/and 3 more$/);
  }, 60_000);

  it("a sample lead is not the customer's", async () => {
    await add([{ firstName: "Sam", status: "accepted", source: "sample_data" }]);
    await nightly();
    expect(sent).toEqual([]);
  }, 60_000);

  it("scoring leads by hand, one or many, tells the team too", async () => {
    const { leadScoringService } = await import("../../server/services/leadScoring");
    const [a, b] = await add([{ firstName: "Bo", score: 79 }, { firstName: "Cy", score: 90 }]);
    // Every fact at its best, so the saved score is 100.
    vi.spyOn(leadScoringService as unknown as { calculateFactors: () => Promise<unknown> }, "calculateFactors")
      .mockResolvedValue({ all: { value: true, score: 400, weight: 1, explanation: "" } });
    const results = await leadScoringService.batchScoreLeads([a.id, b.id], orgId);
    expect(results).toHaveLength(2);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toBe(`Bo Lee (lead ${a.id}): 100 out of 100`);
  }, 60_000);

  it("exactly 80 counts, and 79 does not", async () => {
    const { leadScoringService } = await import("../../server/services/leadScoring");
    const factors = vi.spyOn(leadScoringService as unknown as { calculateFactors: () => Promise<unknown> }, "calculateFactors");
    const [a, b] = await add([{ firstName: "Low" }, { firstName: "Line" }]);
    // The saved score is (400 + the total) / 8.
    factors.mockResolvedValue({ all: { value: true, score: 232, weight: 1, explanation: "" } });
    await leadScoringService.batchScoreLeads([a.id], orgId);
    factors.mockResolvedValue({ all: { value: true, score: 240, weight: 1, explanation: "" } });
    await leadScoringService.batchScoreLeads([b.id], orgId);
    const saved = await db.select({ id: s.leads.id, score: s.leads.score }).from(s.leads).where(d.eq(s.leads.organizationId, orgId));
    expect(new Map(saved.map((r) => [r.id, r.score]))).toEqual(new Map([[a.id, 79], [b.id, 80]]));
    await vi.waitFor(() => expect(sent.map((m) => m.body)).toEqual([`Line Lee (lead ${b.id}): 80 out of 100`]));
  }, 60_000);

  it("both score buttons on a lead tell the team", async () => {
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const { leadScoringService } = await import("../../server/services/leadScoring");
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { Object.assign(req, { organization: { id: orgId }, organizationId: orgId, user: { id: "u" } }); next(); });
    registerLeadRoutes(app);
    const [a, b] = await add([{ firstName: "Di", status: "accepted" }, { firstName: "Ed" }]);
    expect((await request(app).post(`/api/leads/${a.id}/score`)).status).toBe(200);
    await vi.waitFor(() => expect(sent.map((m) => m.body)).toEqual([`Di Lee (lead ${a.id}): 85 out of 100`]));
    vi.spyOn(leadScoringService as unknown as { calculateFactors: () => Promise<unknown> }, "calculateFactors")
      .mockResolvedValue({ all: { value: true, score: 400, weight: 1, explanation: "" } });
    expect((await request(app).post(`/api/leads/${b.id}/betty-score`).send({})).status).toBe(200);
    await vi.waitFor(() => expect(sent.at(-1)!.body).toBe(`Ed Lee (lead ${b.id}): 100 out of 100`));
    expect(sent).toHaveLength(2);
  }, 60_000);
});
