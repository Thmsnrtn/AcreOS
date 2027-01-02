/**
 * What happens to a rehab project when its property is deleted, and how a
 * project made by mistake is deleted, through the real routes, Pax reads and
 * database. Only the S3 client is a double.
 *
 * A project whose property was deleted used to stay in the rehabs list, on the
 * Today card and in its totals for good, and no project could be deleted.
 *
 * SYNTHETIC data only; every run uses its own tagged organizations.
 */
import { and, eq } from "drizzle-orm";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const h = vi.hoisted(() => ({ org: 0, deletes: [] as string[], storeDown: false }));
useRealDb("rehabAfterDelete.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: object, _res: unknown, next: () => void) => { Object.assign(req, { user: { id: "rehab-user" } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => { Object.assign(req, { organization: { id: h.org, timezone: "UTC" }, organizationId: h.org }); next(); },
}));
vi.mock("@aws-sdk/client-s3", () => {
  class DeleteObjectCommand { constructor(public input: { Key: string }) {} }
  class S3Client {
    async send(cmd: unknown) {
      if (h.storeDown) throw new Error("S3 unavailable");
      if (cmd instanceof DeleteObjectCommand) h.deletes.push(cmd.input.Key);
      return {};
    }
  }
  return { S3Client, DeleteObjectCommand };
});

const tag = `rad-${Math.random().toString(36).slice(2, 10)}`;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe.runIf(realDbAvailable)("a rehab project after a delete (real database)", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
  let db: typeof import("../../server/db").db;
  let pool: typeof import("../../server/db").pool;
  let s: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let pax: typeof import("../../server/ai/flipTools");
  let api: ReturnType<typeof request>;
  let org = 0;

  beforeAll(async () => {
    vi.stubEnv("DOCUMENTS_S3_BUCKET", "acre-docs");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIA_TEST");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    s = await import("@shared/schema");
    ({ db, pool } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    pax = await import("../../server/ai/flipTools");
    const app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, limit: 10_000 }));
    (await import("../../server/routes-rehabs")).registerRehabRoutes(app);
    (await import("../../server/routes-rehab-photos")).registerRehabPhotoRoutes(app);
    (await import("../../server/routes-construction-draws")).registerConstructionDrawRoutes(app);
    (await import("../../server/routes-bid-estimates")).registerBidEstimateRoutes(app);
    (await import("../../server/routes-contractors")).registerContractorRoutes(app);
    api = request(app);
  });
  // A fresh organization for every test, so its totals are its own.
  const orgs: number[] = [];
  const newOrg = async () => {
    const slug = `${tag}-${orgs.length}`;
    const [o] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug }).returning();
    orgs.push(o.id);
    return o.id;
  };
  beforeEach(async () => { org = await newOrg(); h.org = org; h.deletes = []; h.storeDown = false; });
  // The audit log keeps its rows, and their organization with them.
  afterAll(async () => { await deleteOrgRows(db, orgs).catch(() => undefined); vi.unstubAllEnvs(); });

  const property = async (organizationId = org) =>
    (await db.insert(s.properties).values({ organizationId, apn: `${tag}-${Math.random().toString(36).slice(2)}`, county: "Knox", state: "TN", sizeAcres: "0.2", status: "owned" }).returning())[0].id;
  async function project(over: Partial<typeof s.rehabs.$inferInsert> = {}) {
    const propertyId = over.propertyId ?? (await property());
    const res = await api.post("/api/rehabs").send({ propertyId, name: "House", status: "planning", arvCents: 20_000_000, budgetTotalCents: 5_000_000 });
    expect(res.status, res.text).toBe(201);
    const id = res.body.rehab.id as string;
    if (Object.keys(over).length > 0) await db.update(s.rehabs).set(over).where(eq(s.rehabs.id, id));
    return { id, propertyId };
  }
  const line = async (rehabId: string, over: Partial<typeof s.rehabLineItems.$inferInsert> = {}) =>
    (await db.insert(s.rehabLineItems).values({ organizationId: h.org, rehabId, category: "kitchen", scope: "Kitchen", budgetCents: 100_000, ...over }).returning())[0].id;
  const draw = async (rehabId: string, over: Partial<typeof s.constructionDraws.$inferInsert> = {}) =>
    (await db.insert(s.constructionDraws).values({ organizationId: h.org, rehabId, sequence: 1, label: "Draw 1", pctOfLoan: "0.25", amountCents: 100, ...over }).returning())[0].id;
  const contractor = async () => (await db.insert(s.contractors).values({ organizationId: h.org, name: "Reyes Build" }).returning())[0].id;
  const pay = async (over: Partial<typeof s.contractorPayments.$inferInsert>) =>
    db.insert(s.contractorPayments).values({ organizationId: h.org, contractorId: await contractor(), paidAt: day(0), taxYear: Number(day(0).slice(0, 4)), amountCents: 500_000, method: "check", ...over });
  const stored = async (id: string) => (await db.select().from(s.rehabs).where(eq(s.rehabs.id, id)))[0];
  const listed = async () => ((await api.get("/api/rehabs").expect(200)).body.rehabs as Array<{ id: string }>).map((r) => r.id);
  const card = async () => (await api.get("/api/flipper/dashboard").expect(200)).body;
  const remove = (id: string) => api.delete(`/api/rehabs/${id}`);
  const data = (r: Awaited<ReturnType<typeof pax.paxGetRehabDetail>>) => {
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.data as Record<string, any>;
  };

  describe("when its property is deleted", () => {
    it("leaves the list, the Today card, every total and Pax's list; the other project stays", async () => {
      const [gone, kept] = [await project(), await project()];
      for (const p of [gone, kept]) {
        await line(p.id, { spentCents: 40_000 });
        await api.post(`/api/rehabs/${p.id}/draws`).send({ label: "Draw", pctOfLoan: 0.5, amountCents: 100, status: "requested", inspectionAt: day(-3) }).expect(201);
      }
      expect((await card()).totals).toMatchObject({ projectCount: 2, totalArvCents: 40_000_000 });
      await storage.deleteProperty(gone.propertyId, org);

      expect(await listed()).toEqual([kept.id]);
      const now = await card();
      expect(now.activeRehabs.map((r: { id: string }) => r.id)).toEqual([kept.id]);
      expect(now.totals).toMatchObject({ projectCount: 1, totalArvCents: 20_000_000, totalBudgetCents: 100_000 });
      expect(now.stalledDraws).toBe(1);
      for (const args of [{}, { status: "planning" }]) {
        const told = data(await pax.paxGetRehabProjects(org, args));
        expect(told.projects.map((p: { id: string }) => p.id)).toEqual([kept.id]);
        expect(told.coverage).toContain("A project whose property was deleted is not in it");
      }
    });

    it("the last project gone leaves the card empty", async () => {
      const p = await project();
      await draw(p.id, { status: "inspected", inspectionAt: day(-3) });
      await storage.deleteProperty(p.propertyId, org);
      expect(await card()).toEqual({ hasData: false });
    });

    it("still opens by its link, and both the page and Pax say its property was deleted", async () => {
      const p = await project();
      await line(p.id, { spentCents: 40_000 });
      const open = async () => (await api.get(`/api/rehabs/${p.id}`).expect(200)).body;
      expect((await open()).propertyDeleted).toBe(false);
      expect(data(await pax.paxGetRehabDetail(org, p.id))).toMatchObject({ rehab: { propertyDeleted: false }, coverage: expect.not.stringContaining("was deleted") });
      await storage.deleteProperty(p.propertyId, org);
      expect(await open()).toMatchObject({ propertyDeleted: true, rehab: { id: p.id, status: "planning" }, totals: { spentCents: 40_000 } });
      expect(data(await pax.paxGetRehabDetail(org, p.id))).toMatchObject({ rehab: { propertyDeleted: true }, coverage: expect.stringContaining("Its property was deleted") });
    });

    it("the money spent on it stays: what contractors were paid, the 1099 count and the recorded costs", async () => {
      const p = await project();
      await line(p.id, { spentCents: 40_000 });
      await pay({ rehabId: p.id });
      await storage.deleteProperty(p.propertyId, org);
      const [{ contractorId }] = await db.select().from(s.contractorPayments).where(eq(s.contractorPayments.organizationId, org));
      const paid = (await api.get(`/api/contractors/${contractorId}/payments`).expect(200)).body;
      expect(JSON.stringify(paid)).toContain("House");
      expect(JSON.stringify(paid)).toContain("500000");
      expect((await card()).necEligible).toBe(1);
      const { readRehabCosts } = await import("../../server/storage/rehabCosts");
      expect((await readRehabCosts(org)).get(p.propertyId)).toMatchObject({ rehabSpentCents: 40_000 });
    });

    it("no project can be started on a deleted property", async () => {
      const propertyId = await property();
      await storage.deleteProperty(propertyId, org);
      await api.post("/api/rehabs").send({ propertyId, name: "House" }).expect(404);
    });
  });

  describe("deleting a project", () => {
    it("takes its lines, photos, draws, bids, tasks and notices with it, and nobody else's", async () => {
      const [p, still] = [await project(), await project()];
      const bid = (rehabId: string) => db.insert(s.bidEstimates).values({ organizationId: org, rehabId, totalCents: 100 });
      for (const r of [p, still]) {
        await line(r.id);
        await draw(r.id, { status: "requested" });
        await bid(r.id);
        for (const key of [`s3://acre-docs/org/${org}/rehabs/${r.id}.jpg`, "rehabs/before-storage.jpg"]) {
          await db.insert(s.rehabPhotos).values({ organizationId: org, rehabId: r.id, s3Key: key });
        }
        for (const entityType of ["rehab", "property"]) {
          await db.insert(s.tasks).values({ organizationId: org, title: `Look at the ${entityType}`, createdBy: "system", entityType, entityId: r.propertyId });
          await db.insert(s.notifications).values({ organizationId: org, userId: "rehab-user", type: "system_alert", title: `About the ${entityType}`, entityType, entityId: r.propertyId });
        }
      }
      expect((await remove(p.id).expect(200)).body).toEqual({ deleted: true, id: p.id });

      for (const table of [s.rehabLineItems, s.constructionDraws, s.bidEstimates, s.rehabPhotos]) {
        const left = await db.select({ rehabId: table.rehabId }).from(table).where(eq(table.organizationId, org));
        expect(new Set(left.map((r) => r.rehabId))).toEqual(new Set([still.id]));
      }
      expect(h.deletes).toEqual([`org/${org}/rehabs/${p.id}.jpg`]);
      for (const table of [s.tasks, s.notifications]) {
        const left = await db.select({ type: table.entityType, id: table.entityId }).from(table).where(eq(table.organizationId, org));
        expect(left.map((r) => `${r.type} ${r.id}`).sort()).toEqual([`property ${p.propertyId}`, `property ${still.propertyId}`, `rehab ${still.propertyId}`].sort());
      }
      expect((await db.select().from(s.properties).where(eq(s.properties.id, p.propertyId)))[0].status).toBe("owned");
      const [entry, ...more] = await db.select().from(s.auditLog).where(and(eq(s.auditLog.organizationId, org), eq(s.auditLog.entityType, "rehab")));
      expect(more).toEqual([]);
      expect(entry).toMatchObject({ action: "delete", userId: "rehab-user", metadata: { rehabId: p.id, photos: 2 }, changes: { before: { name: "House", lines: [{ scope: "Kitchen" }] } } });
    });

    it("leaves every list, and nothing can be read from it or added to it", async () => {
      const p = await project();
      await remove(p.id).expect(200);
      expect(await listed()).toEqual([]);
      expect(await card()).toEqual({ hasData: false });
      expect(data(await pax.paxGetRehabProjects(org, {})).projects).toEqual([]);
      expect((await pax.paxGetRehabDetail(org, p.id)).ok).toBe(false);
      const url = `/api/rehabs/${p.id}`;
      await api.get(url).expect(404);
      await api.get(`${url}/draws`).expect(404);
      await api.patch(url).send({ status: "demo" }).expect(404);
      await api.post(`${url}/line-items`).send({ category: "kitchen", scope: "Kitchen" }).expect(404);
      await api.post(`${url}/seed-template`).send({ templateKey: "bath_gut" }).expect(404);
      await api.post(`${url}/holding-entries`).send({ entryDate: day(0), category: "taxes", amountCents: 100 }).expect(404);
      await api.post(`${url}/draws`).send({ label: "Draw", pctOfLoan: 0.5, amountCents: 100 }).expect(404);
      await api.post(`${url}/draws/seed`).send({ loanCents: 100 }).expect(404);
      await api.post(`${url}/bids`).send({ totalCents: 100, categoryBreakdown: { kitchen: 100 }, contractorId: await contractor() }).expect(404);
      await api.post(`${url}/photos`).attach("photos", Buffer.from([0xff, 0xd8, 0xff, 0xe0]), { filename: "a.jpg", contentType: "image/jpeg" }).expect((r) => { if (r.status < 400) throw new Error("a photo was added"); });
      await remove(p.id).expect(404);
      const { readRehabCosts } = await import("../../server/storage/rehabCosts");
      expect((await readRehabCosts(org)).size).toBe(0);
      expect((await stored(p.id)).status).toBe("deleted");
    });

    const real: Array<[string, string, (p: { id: string }) => Promise<unknown>, string]> = [
      ["money spent on a line", "spending on 1 line", (p) => line(p.id, { spentCents: 1 }), "clear it first"],
      ["an amount committed on a line", "a committed amount on 1 line", (p) => line(p.id, { committedCents: 1 }), "clear it first"],
      ["closing costs paid", "the closing costs you paid", (p) => api.patch(`/api/rehabs/${p.id}`).send({ purchaseClosingCents: 1 }).expect(200), "clear it first"],
      ["a holding cost", "1 holding cost", (p) => api.post(`/api/rehabs/${p.id}/holding-entries`).send({ entryDate: day(0), category: "taxes", amountCents: 100 }).expect(200), "set its status to closed"],
      ["a draw marked funded", "1 funded draw", (p) => draw(p.id, { status: "funded" }), "clear it first"],
      ["a draw with a funded date", "1 funded draw", (p) => draw(p.id, { status: "inspected", fundedAt: day(-1) }), "clear it first"],
      ["a payment to a contractor", "1 contractor payment", (p) => pay({ rehabId: p.id }), "clear it first"],
      ["a payment that names only the line", "1 contractor payment", async (p) => pay({ rehabLineItemId: await line(p.id) }), "clear it first"],
      ["a change order", "1 change order", async (p) => api.post(`/api/rehabs/${p.id}/change-orders`).send({ lineItemId: await line(p.id), description: "Bigger tank", amountCents: 100 }).expect(200), "set its status to closed"],
      ["an accepted bid", "an accepted bid", (p) => db.insert(s.bidEstimates).values({ organizationId: org, rehabId: p.id, totalCents: 100, isAccepted: true }), "clear it first"],
      ["a recorded sale", "the sale", async (p) => { await api.patch(`/api/rehabs/${p.id}`).send({ status: "closed" }).expect(200); await api.post(`/api/rehabs/${p.id}/realized`).send({ salePriceCents: 100, sellingCostsCents: 0, closingDate: day(0) }).expect(200); }, "the sale."],
    ];
    it.each(real)("is refused when it has %s, and nothing on it changes", async (_what, words, record, next) => {
      const p = await project();
      await line(p.id, { scope: "Another line" });
      await draw(p.id, { sequence: 9 });
      await record(p);
      const before = [await stored(p.id), await db.select().from(s.rehabLineItems).where(eq(s.rehabLineItems.rehabId, p.id)), await db.select().from(s.constructionDraws).where(eq(s.constructionDraws.rehabId, p.id))];
      const res = await remove(p.id);
      expect(res.status, res.text).toBe(400);
      expect(res.body.details).toEqual({ code: "REHAB_HAS_RECORDS" });
      expect(res.body.message).toContain(`real records on it: ${words}.`);
      expect(res.body.message).toContain(next);
      expect([await stored(p.id), await db.select().from(s.rehabLineItems).where(eq(s.rehabLineItems.rehabId, p.id)), await db.select().from(s.constructionDraws).where(eq(s.constructionDraws.rehabId, p.id))]).toEqual(before);
    });

    it("a photo whose file can't be deleted keeps the whole project, and trying again works", async () => {
      const p = await project();
      await line(p.id);
      await db.insert(s.rehabPhotos).values({ organizationId: org, rehabId: p.id, s3Key: `s3://acre-docs/org/${org}/rehabs/a.jpg` });
      h.storeDown = true;
      await remove(p.id).expect(500);
      expect(await listed()).toEqual([p.id]);
      expect(await db.select().from(s.rehabPhotos).where(eq(s.rehabPhotos.rehabId, p.id))).toHaveLength(1);
      expect(await db.select().from(s.rehabLineItems).where(eq(s.rehabLineItems.rehabId, p.id))).toHaveLength(1);
      h.storeDown = false;
      await remove(p.id).expect(200);
      expect(h.deletes).toHaveLength(1);
    });

    it("a project of another organization isn't found, and stays", async () => {
      const p = await project();
      h.org = await newOrg();
      await remove(p.id).expect(404);
      h.org = org;
      expect(await listed()).toEqual([p.id]);
    });

    /** Runs `act` while another save holds what it needs, and lets that save finish once it is seen waiting. */
    async function whileSaving(sqlText: string, values: unknown[], act: () => request.Test): Promise<request.Response> {
      const client = await pool.connect();
      try {
        const me = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
        await client.query("BEGIN");
        await client.query(sqlText, values);
        const answer = act().then((r) => r);
        const end = Date.now() + 20_000;
        for (;;) {
          const { rows } = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [me]);
          if (rows.length > 0) break;
          if (Date.now() > end) throw new Error("it never waited");
          await new Promise((r) => setTimeout(r, 25));
        }
        await client.query("COMMIT");
        return await answer;
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    }

    it("a payment or spending being saved while the delete waits is counted", async () => {
      const paid = await project();
      const res = await whileSaving(
        "INSERT INTO contractor_payments (organization_id, contractor_id, rehab_id, paid_at, tax_year, amount_cents) VALUES ($1, $2, $3, $4, 2026, 100)",
        [org, await contractor(), paid.id, day(0)], () => remove(paid.id));
      expect(res.status, res.text).toBe(400);
      const spent = await project();
      const lineId = await line(spent.id);
      const res2 = await whileSaving("UPDATE rehab_line_items SET spent_cents = 100 WHERE id = $1", [lineId], () => remove(spent.id));
      expect(res2.status, res2.text).toBe(400);
      expect((await listed()).sort()).toEqual([paid.id, spent.id].sort());
    });

    it("a change saved as the delete finishes doesn't bring it back", async () => {
      const p = await project();
      const res = await whileSaving("UPDATE rehabs SET status = 'deleted' WHERE id = $1", [p.id], () => api.patch(`/api/rehabs/${p.id}`).send({ status: "demo" }));
      expect(res.status, res.text).toBe(404);
      expect((await stored(p.id)).status).toBe("deleted");
    });
  });

  describe("starting again on the same property", () => {
    it("opens a clean project: nothing of the deleted one is on it", async () => {
      const p = await project();
      await api.patch(`/api/rehabs/${p.id}`).send({ status: "demo", lenderName: "Old Lender", holdingCostMonthlyCents: 9 }).expect(200);
      await api.post(`/api/rehabs/${p.id}/baselines`).send({ plannedHoldMonths: 3 }).expect(200);
      await db.update(s.rehabs).set({ notes: "old", spentTotalCents: 7, actualListingDate: day(0), closedAt: day(0) }).where(eq(s.rehabs.id, p.id));
      await remove(p.id).expect(200);

      const again = await api.post("/api/rehabs").send({ propertyId: p.propertyId, name: "The right one" });
      expect(again.status, again.text).toBe(201);
      const row = await stored(again.body.rehab.id);
      expect(row).toMatchObject({
        propertyId: p.propertyId, name: "The right one", status: "planning", startedAt: null, notes: null, spentTotalCents: 0, actualListingDate: null,
        closedAt: null, lenderName: null, holdingCostMonthlyCents: null, arvCents: null, budgetTotalCents: null,
      });
      expect(await listed()).toEqual([row.id]);

      await api.post(`/api/rehabs/${row.id}/baselines`).send({ plannedHoldMonths: 6 }).expect(200);
      const page = (await api.get(`/api/rehabs/${row.id}`).expect(200)).body;
      expect(page.timeline.transitions).toEqual([expect.objectContaining({ fromStatus: null, toStatus: "planning" })]);
      expect(page.timeline.baselines).toEqual([expect.objectContaining({ plannedHoldMonths: 6, supersedesId: null, isOriginal: true })]);
      const told = data(await pax.paxGetRehabDetail(org, row.id));
      expect(told.timeline.transitions).toHaveLength(1);
      expect(told.timeline.baselines).toHaveLength(1);

      // The old project had started work; this one is held from planning, so its start is the day it comes off hold.
      await api.patch(`/api/rehabs/${row.id}`).send({ status: "on_hold" }).expect(200);
      await api.patch(`/api/rehabs/${row.id}`).send({ status: "demo" }).expect(200);
      expect((await stored(row.id)).startedAt).toBe(day(0));
    });

    it("a property that has a project says so, and the project is left as it is", async () => {
      const p = await project();
      const before = await stored(p.id);
      const res = await api.post("/api/rehabs").send({ propertyId: p.propertyId, name: "Twice" });
      expect(res.status, res.text).toBe(400);
      expect(res.body).toMatchObject({ message: "This property already has a rehab project. Open it from your rehabs list.", details: { code: "REHAB_EXISTS" } });
      expect(await stored(p.id)).toEqual(before);
    });
  });

  it("clearing the sample data passes over a sample project the person already deleted", async () => {
    const [p, still] = [await project(), await project()];
    await remove(p.id).expect(200);
    await storage.deleteRehabsByIds(org, [p.id]);
    expect((await stored(p.id)).status).toBe("deleted");
    expect(await listed()).toEqual([still.id]);
  });
});
