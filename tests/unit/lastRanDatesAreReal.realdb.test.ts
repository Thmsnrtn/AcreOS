/**
 * A "last ran" time that exists is shown, and an "oldest expires" time too.
 *
 * `sql<Date>` only labels a value: PostgreSQL's answer to a raw max() or min()
 * arrives as text, not as a Date. Until 2026-12-27 the Pax page threw that text
 * away, so workflows, sequences and lead scoring never showed when they last
 * ran, and the weekly digest never said when the first waiting ask expires.
 *
 * Real route and digest on PostgreSQL. Skips without ACREOS_REAL_DATABASE_URL.
 */
import express, { type Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("lastRanDatesAreReal.realdb.test.ts");

const tag = `lastran${Math.random().toString(36).slice(2, 10)}`;
const RAN = { workflow: new Date("2026-12-20T03:04:05.678Z"), sequence: new Date("2026-12-21T14:15:16Z"), scoring: new Date("2026-12-22T23:59:59Z") };
const earlier = (d: Date) => new Date(d.getTime() - 86_400_000);

describe.runIf(realDbAvailable)("times read from the database (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  const org: Record<string, { id: number }> = {};

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    for (const name of ["busy", "quiet"]) {
      [org[name]] = await db.insert(s.organizations).values({ name: `${tag}-${name}`, slug: `${tag}-${name}`, ownerId: `${tag}-${name}` }).returning();
      await db.insert(s.teamMembers).values({ organizationId: org[name].id, userId: `${tag}-${name}`, displayName: "Owner", role: "owner" });
    }
    const organizationId = org.busy.id;
    const [wf] = await db.insert(s.workflows).values({ organizationId, name: "w", trigger: { event: "lead.created" }, actions: [] } as never).returning();
    await db.insert(s.workflowRuns).values([RAN.workflow, earlier(RAN.workflow)].map((startedAt) => ({ workflowId: wf.id, status: "completed", startedAt })) as never);
    const leads = await db.insert(s.leads).values([RAN.scoring, earlier(RAN.scoring)].map((lastScoreAt, i) => ({ organizationId, firstName: "A", lastName: `L${i}`, lastScoreAt }))).returning();
    const [seq] = await db.insert(s.campaignSequences).values({ organizationId, name: "s" }).returning();
    await db.insert(s.sequenceEnrollments).values([RAN.sequence, earlier(RAN.sequence)].map((lastStepSentAt, i) => ({ sequenceId: seq.id, leadId: leads[i].id, lastStepSentAt })));

    app = express();
    app.use((req, _res, next) => {
      const name = String(req.headers["x-test-org"]);
      Object.assign(req, { user: { id: `${tag}-${name}` }, organization: org[name], organizationId: org[name].id });
      next();
    });
    app.use("/api/pax", (await import("../../server/routes-pax-controls")).default);
  });

  afterAll(async () => {
    await db.delete(s.sequenceEnrollments).where((await import("drizzle-orm")).inArray(s.sequenceEnrollments.sequenceId, db.select({ id: s.campaignSequences.id }).from(s.campaignSequences).where((await import("drizzle-orm")).eq(s.campaignSequences.organizationId, org.busy.id))));
    await deleteOrgRows(db, [org.busy.id, org.quiet.id]);
    const { pool } = await import("../../server/db");
    await pool.end();
  });

  const lastTimes = async (name: string) => {
    const { runsOnItsOwn: runs } = (await request(app).get("/api/pax/controls").set("x-test-org", name).expect(200)).body;
    return [runs.workflows.lastRanAt, runs.sequences.lastSendAt, runs.leadScoring.lastRanAt];
  };

  it("the Pax page gets the latest time of each, to the instant", async () => {
    expect(await lastTimes("busy")).toEqual([RAN.workflow, RAN.sequence, RAN.scoring].map((d) => d.toISOString()));
  });

  it("nothing has run: no time, not a made-up one", async () => {
    expect(await lastTimes("quiet")).toEqual([null, null, null]);
  });

  it("the weekly digest names the ask that expires first", async () => {
    const { digestService } = await import("../../server/services/digest");
    const inHours = (h: number) => new Date(Date.now() + h * 3_600_000);
    const [later, first] = [inHours(30), inHours(3)];
    const waiting = async (name: string) => (await digestService.generateWeeklyDigest(org[name].id)).paxWaiting;
    expect(await waiting("quiet")).toEqual({ count: 0, oldestExpiresAt: null });
    await db.insert(s.pendingActions).values([later, first].map((expiresAt, i) => ({ organizationId: org.busy.id, status: "pending", toolName: "send_email", args: {}, contentHash: `${tag}${i}`, expiresAt })));
    const paxWaiting = await waiting("busy");
    expect(paxWaiting).toEqual({ count: 2, oldestExpiresAt: first });
    expect(digestService.formatPaxWaitingLine({ paxWaiting, timeZone: "America/Denver" })).toMatch(/\(2, oldest expires /);
  });
});
