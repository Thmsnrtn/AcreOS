/**
 * Settings > Import checks the plan's cap, counts the whole file, and accepts
 * what the import accepts (2026-12-21).
 *
 * POST /api/import/:entityType was the one lead writer that never asked: a Free
 * org could import past its cap. The preview counted the first 100 rows and
 * refused a file over 500 that the import takes in the background.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { TIER_LIMITS } from "../../shared/billing/tier-limits";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("importPlanLimit.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/solene/verifyQueue", () => ({ enqueueVerifyDispatch: vi.fn(), buildImportVerifyCriteria: vi.fn() }));
const user = vi.hoisted(() => ({ id: "" }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: user.id, email: `${user.id}@import-cap.test` };
    next();
  },
}));

const tag = `icap${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
user.id = `${tag}-owner`;
const CAP = TIER_LIMITS.free.leads!;

let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let jobs: typeof import("../../server/services/migrationJobs");
let orgId = 0;

const leadsCsv = (n: number, broken: readonly number[] = []) =>
  ["First Name,Last Name,Email", ...Array.from({ length: n }, (_, i) => (broken.includes(i) ? `,,x${i}@${tag}.test` : `P${i},${tag},p${i}@${tag}.test`))].join("\n");
const upload = (path: string, csv: string) => request(app).post(path).attach("file", Buffer.from(csv), { filename: "list.csv", contentType: "text/csv" });
const count = async () => (await db.select({ id: s.leads.id }).from(s.leads).where(orm.eq(s.leads.organizationId, orgId))).length;
const have = (n: number) =>
  db.insert(s.leads).values(Array.from({ length: n }, (_, i) => ({ organizationId: orgId, firstName: `H${i}`, lastName: tag, email: `h${i}@${tag}.test` })) as never);
const tier = (subscriptionTier: string) => db.update(s.organizations).set({ subscriptionTier } as never).where(orm.eq(s.organizations.id, orgId));

describe.runIf(realDbAvailable)("Settings > Import", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    jobs = await import("../../server/services/migrationJobs");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-import-export")).registerImportExportRoutes(app);
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: user.id, subscriptionTier: "free" } as never).returning();
    orgId = org.id;
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: user.id, role: "owner", isActive: true } as never);
  }, 120_000);
  beforeEach(async () => {
    await tier("free");
    for (const t of [s.importJobs, s.leads, s.properties]) await db.delete(t).where(orm.eq(t.organizationId, orgId));
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const t of [s.importJobs, s.leads, s.properties, s.notes, s.auditLog, s.teamMembers]) await db.delete(t).where(orm.eq(t.organizationId, orgId)).catch(() => undefined);
    await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId)).catch(() => undefined);
    await pool.end();
  });

  it("a file that passes the plan's lead cap is refused whole, with the plan-limit answer", async () => {
    await have(CAP - 2);
    const res = await upload("/api/import/leads", leadsCsv(3));
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: "PLAN_LIMIT_REACHED", details: { resourceType: "leads", currentCount: CAP - 2, currentLimit: CAP, requested: 3 } });
    expect(await count()).toBe(CAP - 2);
  });

  it("a file that exactly fits is imported, and a plan without that cap takes more", async () => {
    await have(CAP - 2);
    expect((await upload("/api/import/leads", leadsCsv(2))).body).toMatchObject({ successCount: 2 });
    await tier("scale");
    expect((await upload("/api/import/leads", leadsCsv(5))).body).toMatchObject({ successCount: 3, duplicatesSkipped: 2 });
  });

  it("a big file is refused before it is queued", async () => {
    const res = await upload("/api/import/leads", leadsCsv(501));
    expect(res.status).toBe(429);
    expect(res.body.details.requested).toBe(501);
    expect(await jobs.listImportJobs(orgId)).toEqual([]);
  });

  it("a queued file that no longer fits when it runs is refused whole, never imported in part", async () => {
    await have(CAP - 1);
    const [job] = await db.insert(s.importJobs)
      .values({ organizationId: orgId, userId: user.id, kind: "leads", status: "running", totalRows: 3, payloadBytes: Buffer.from(leadsCsv(3)), heartbeatAt: new Date() } as never).returning();
    await jobs.runImportJob(job);
    const done = await jobs.getImportJob(orgId, job.id);
    expect(done).toMatchObject({ status: "failed", successCount: 0 });
    expect(done!.errorMessage).toMatch(new RegExp(`Adding 3 leads would take you past the ${CAP} leads Free allows.*Nothing from this file was imported`));
    expect(await count()).toBe(CAP - 1);
  });

  it("properties and notes ask the same way", async () => {
    const n = TIER_LIMITS.free.properties! + 1;
    const properties = ["APN,County,State,Acres", ...Array.from({ length: n }, (_, i) => `1-${i}-200,Travis,TX,1`)].join("\n");
    expect((await upload("/api/import/properties", properties)).body).toMatchObject({ error: "PLAN_LIMIT_REACHED", details: { resourceType: "properties", requested: n } });
    const m = TIER_LIMITS.free.notes! + 1;
    const notes = ["borrowerFirstName,borrowerLastName,originalPrincipal", ...Array.from({ length: m }, (_, i) => `A${i},B,1000`)].join("\n");
    expect((await upload("/api/import/notes", notes).field("intent", "originated")).body).toMatchObject({ error: "PLAN_LIMIT_REACHED", details: { resourceType: "notes", requested: m } });
  });

  describe("the preview", () => {
    it("counts every row, and lists a problem past the first hundred", async () => {
      const res = await upload("/api/import/leads/preview", leadsCsv(1200, [3, 150, 1100]));
      expect(res.status, JSON.stringify(res.body).slice(0, 200)).toBe(200);
      expect(res.body).toMatchObject({ totalRows: 1200, validRows: 1197, invalidRows: 3 });
      expect(res.body.rows.filter((r: { valid: boolean }) => !r.valid).map((r: { rowNumber: number }) => r.rowNumber)).toEqual([5, 152, 1102]);
      expect(res.body.rows).toHaveLength(102);
    });

    it("refuses exactly what the import refuses", async () => {
      await tier("scale");
      const over = leadsCsv(jobs.MAX_IMPORT_ROWS + 1);
      const [preview, real] = [await upload("/api/import/leads/preview", over), await upload("/api/import/leads", over)];
      expect([preview.status, preview.body.message]).toEqual([400, real.body.message]);
      expect(real.status).toBe(400);
    }, 60_000);

    it("a file that is not a CSV is the uploader's to fix, not a server fault", async () => {
      expect((await upload("/api/import/leads/preview", "\n\n")).status).toBe(400);
    });
  });

  it("a finished background import says how many rows were skipped and why", async () => {
    await tier("scale");
    await have(1);
    const csv = ["First Name,Last Name,Email", ...Array.from({ length: 600 }, (_, i) => `P${i},${tag},p${i}@${tag}.test`), `H0,${tag},h0@${tag}.test`].join("\n");
    const [job] = await db.insert(s.importJobs)
      .values({ organizationId: orgId, userId: user.id, kind: "leads", status: "running", totalRows: 601, payloadBytes: Buffer.from(csv), heartbeatAt: new Date() } as never).returning();
    await jobs.runImportJob(job);
    const res = await request(app).get(`/api/import/jobs/${job.id}`);
    expect(res.body).toMatchObject({ status: "completed", successCount: 600, duplicatesSkipped: 1 });
    expect(res.body.result.skipReasons).toEqual([{ reason: "A lead with this email is already in RangeMeridian", count: 1, rows: [602] }]);
  }, 60_000);
});
