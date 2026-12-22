/**
 * `GET /api/seller-intent/hot-leads` answers for the whole book.
 *
 * Until 2026-12-21 the route called `getLeadPredictions(orgId, minScore)`, a
 * per-lead reader, so `minScore` (60) was read as a lead id: the Seller intent
 * page showed lead #60's prediction history as the organization's hot leads,
 * and its tiles counted levels ("hot", "warm") the predictor never writes.
 *
 * Here the book is seeded so every rule has a row that would fail it:
 * - a lead re-analysed DOWN, whose old very_high must not count;
 * - a lead re-analysed UP;
 * - a row exactly on the threshold;
 * - a lead with no prediction;
 * - a soft-deleted lead's very_high;
 * - another org's very_high;
 * - a 102-lead org for the card cap.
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

useRealDb("sellerIntentHotLeads");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const MIN = 60 * 1000;

type Book = {
  minScore: number;
  trackedLeads: number;
  veryHigh: number;
  high: number;
  averageScore: number | null;
  aboveMinScore: number;
  predictions: Array<{ id: number; leadId: number; intentScore: number; intentLevel: string }>;
};

const levelOf = (score: number) =>
  score >= 80 ? "very_high" : score >= 60 ? "high" : score >= 40 ? "moderate" : score >= 20 ? "low" : "very_low";

describeReal("seller intent hot leads read the whole book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let capOrg = 0;
  let emptyOrg = 0;
  const lead: Record<string, number> = {};
  const latestId: Record<string, number> = {};

  const appFor = async (org: number) => {
    const { default: router } = await import("../../server/routes-seller-intent");
    const app = express();
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Seller intent book", settings: {} };
      req.organizationId = org;
      req.user = { id: "seller-intent-user" };
      next();
    });
    app.use("/api/seller-intent", router);
    return app;
  };
  const book = async (org: number, query = "") => {
    const res = await request(await appFor(org)).get(`/api/seller-intent/hot-leads${query}`);
    expect(res.status).toBe(200);
    return res.body as Book;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Seller intent ${tag} ${suffix}`, slug: `seller-intent-${tag}-${suffix}`, ownerId: `seller-intent-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");
    capOrg = await newOrg("cap");
    emptyOrg = await newOrg("empty");

    const addLead = async (org: number, name: string, extra: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.leads)
          .values({ organizationId: org, firstName: "Seller", lastName: name, type: "seller", status: "new", ...extra })
          .returning()
      )[0].id;
    const now = Date.now();
    const predict = async (org: number, leadId: number, score: number, minutesAgo: number) =>
      (
        await db
          .insert(schema.sellerIntentPredictions)
          .values({
            organizationId: org,
            leadId,
            intentScore: score,
            intentLevel: levelOf(score),
            confidence: "0.7",
            createdAt: new Date(now - minutesAgo * MIN),
          })
          .returning()
      )[0].id;

    for (const name of ["up", "down", "high71", "edge60", "low20", "vh85", "unscored"]) lead[name] = await addLead(bookOrg, name);
    lead.deleted = await addLead(bookOrg, "deleted", { deletedAt: new Date() });
    lead.other = await addLead(otherOrg, "other");

    await predict(bookOrg, lead.up, 30, 60);
    latestId.up = await predict(bookOrg, lead.up, 92, 5);
    await predict(bookOrg, lead.down, 95, 60);
    latestId.down = await predict(bookOrg, lead.down, 55, 5);
    latestId.high71 = await predict(bookOrg, lead.high71, 71, 10);
    latestId.edge60 = await predict(bookOrg, lead.edge60, 60, 10);
    latestId.low20 = await predict(bookOrg, lead.low20, 20, 10);
    latestId.vh85 = await predict(bookOrg, lead.vh85, 85, 10);
    await predict(bookOrg, lead.deleted, 99, 10);
    await predict(otherOrg, lead.other, 97, 10);

    const capLeads = await db
      .insert(schema.leads)
      .values(Array.from({ length: 102 }, (_, i) => ({ organizationId: capOrg, firstName: "Cap", lastName: `C${i}`, type: "seller", status: "new" })))
      .returning();
    await db.insert(schema.sellerIntentPredictions).values(
      capLeads.map((l: { id: number }, i: number) => ({
        organizationId: capOrg,
        leadId: l.id,
        intentScore: 61 + (i % 30),
        intentLevel: levelOf(61 + (i % 30)),
        confidence: "0.7",
      })),
    );
  }, 60_000);

  afterAll(async () => {
    if (!db || !bookOrg) return;
    const { inArray } = drizzle;
    const orgs = [bookOrg, otherOrg, capOrg, emptyOrg];
    await db.delete(schema.sellerIntentPredictions).where(inArray(schema.sellerIntentPredictions.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("counts each live lead's latest prediction, and lists those at or above the threshold", async () => {
    const b = await book(bookOrg);
    // Tracked: up, down, high71, edge60, low20, vh85. Not unscored, deleted or other.
    expect({ minScore: b.minScore, trackedLeads: b.trackedLeads, veryHigh: b.veryHigh, high: b.high, averageScore: b.averageScore, aboveMinScore: b.aboveMinScore })
      .toEqual({ minScore: 60, trackedLeads: 6, veryHigh: 2, high: 2, averageScore: Math.round((92 + 55 + 71 + 60 + 20 + 85) / 6), aboveMinScore: 4 });
    expect(b.predictions.map((p) => p.id)).toEqual([latestId.up, latestId.vh85, latestId.high71, latestId.edge60]);
    expect(b.predictions.map((p) => p.intentLevel)).toEqual(["very_high", "very_high", "high", "high"]);
  });

  it("honours minScore", async () => {
    const b = await book(bookOrg, "?minScore=80");
    expect(b.aboveMinScore).toBe(2);
    expect(b.predictions.map((p) => p.leadId)).toEqual([lead.up, lead.vh85]);
    // The tiles do not move with the threshold: they describe the book.
    expect(b.trackedLeads).toBe(6);
    expect(b.veryHigh).toBe(2);
  });

  it("refuses a minScore that is not a score", async () => {
    const app = await appFor(bookOrg);
    for (const q of ["abc", "101", "-1"]) {
      const res = await request(app).get(`/api/seller-intent/hot-leads?minScore=${q}`);
      expect(res.status, q).toBe(400);
    }
  });

  it("caps the cards, never the counts", async () => {
    // The page prints "The 100 highest of N"; the cap is pinned as a literal.
    const b = await book(capOrg);
    expect(b.trackedLeads).toBe(102);
    expect(b.aboveMinScore).toBe(102);
    expect(b.predictions).toHaveLength(100);
    const scores = b.predictions.map((p) => p.intentScore);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
  });

  it("an org with no predictions reads an empty book", async () => {
    expect(await book(emptyOrg)).toEqual({ minScore: 60, trackedLeads: 0, veryHigh: 0, high: 0, averageScore: null, aboveMinScore: 0, predictions: [] });
  });
});
