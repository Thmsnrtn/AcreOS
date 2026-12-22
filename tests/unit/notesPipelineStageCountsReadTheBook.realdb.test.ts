/**
 * The Note acquisition pipeline counts each stage over the whole book.
 *
 * `GET /api/note-acquisitions` returns at most the 200 most recently updated
 * acquisitions. Until 2026-12-21 the page tallied those cards per stage, so
 * once a book passed 200 the oldest stages read short, and a terminal stage
 * (passed / on book) holding only older rows was hidden as empty. The route
 * now returns `stageCounts` and `total`, counted in SQL over the org's rows.
 *
 * The book is 205 rows: 3 passed (oldest), 200 sourcing, 2 diligence (newest).
 * The cards hold 2 diligence and 198 sourcing; the counts hold all 205.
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
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));

useRealDb("notesPipelineStageCounts");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const MIN = 60 * 1000;

type Listing = { acquisitions: Array<{ id: string; stage: string }>; stageCounts: Record<string, number>; total: number };

describeReal("note acquisition pipeline stage counts (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let emptyOrg = 0;

  const list = async (org: number, query = "") => {
    const { registerNoteAcquisitionRoutes } = await import("../../server/routes-note-acquisitions");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Note pipeline", settings: {} };
      req.organizationId = org;
      req.user = { id: "note-pipeline-user" };
      next();
    });
    registerNoteAcquisitionRoutes(app);
    const res = await request(app).get(`/api/note-acquisitions${query}`);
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
          .values({ name: `Note pipeline ${tag} ${suffix}`, slug: `note-pipeline-${tag}-${suffix}`, ownerId: `note-pipeline-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");
    emptyOrg = await newOrg("empty");

    const now = Date.now();
    const row = (org: number, stage: string, minutesAgo: number, i: number) => ({
      organizationId: org,
      payerName: `Payer ${stage} ${i}`,
      stage,
      createdAt: new Date(now - minutesAgo * MIN),
      updatedAt: new Date(now - minutesAgo * MIN),
    });
    await db.insert(schema.noteAcquisitions).values([
      ...Array.from({ length: 3 }, (_, i) => row(bookOrg, "passed", 10_000 + i, i)),
      ...Array.from({ length: 200 }, (_, i) => row(bookOrg, "sourcing", 1_000 + i, i)),
      ...Array.from({ length: 2 }, (_, i) => row(bookOrg, "diligence", 1 + i, i)),
      ...Array.from({ length: 4 }, (_, i) => row(otherOrg, "passed", 5 + i, i)),
    ]);
  }, 60_000);

  afterAll(async () => {
    if (!db || !bookOrg) return;
    const { inArray } = drizzle;
    const orgs = [bookOrg, otherOrg, emptyOrg];
    await db.delete(schema.noteAcquisitions).where(inArray(schema.noteAcquisitions.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("counts every stage over the whole book while the cards stay capped", async () => {
    const b = await list(bookOrg);
    expect(b.acquisitions).toHaveLength(200);
    const shown: Record<string, number> = {};
    for (const a of b.acquisitions) shown[a.stage] = (shown[a.stage] ?? 0) + 1;
    expect(shown).toEqual({ diligence: 2, sourcing: 198 });
    expect(b.stageCounts).toEqual({ passed: 3, sourcing: 200, diligence: 2 });
    expect(b.total).toBe(205);
  });

  it("the counts describe the book even when the list is filtered to a stage", async () => {
    const b = await list(bookOrg, "?stage=passed");
    expect(b.acquisitions.map((a) => a.stage)).toEqual(["passed", "passed", "passed"]);
    expect(b.stageCounts).toEqual({ passed: 3, sourcing: 200, diligence: 2 });
  });

  it("an empty book reads zero", async () => {
    expect(await list(emptyOrg)).toEqual({ acquisitions: [], stageCounts: {}, total: 0 });
  });
});
