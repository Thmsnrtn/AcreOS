/**
 * The lead-dedupe page counts every duplicate cluster, not the 100 it lists.
 *
 * `findDuplicateClusters` returned the 100 largest clusters, and
 * `GET /api/leads/duplicate-clusters` sent exactly that list. The dedupe page
 * stated "N clusters found · M duplicates ready to merge." from it, so a book
 * with 106 clusters read "100 clusters found", and the duplicates count missed
 * every cluster past the 100th (DEFECT-0171).
 *
 * The scanner now returns every cluster. The route counts them all, sends the
 * 100 largest, and returns `totalClusters` and `totalDuplicates`.
 *
 * The book org holds 105 same-phone pairs and one same-phone trio (106
 * clusters, 107 duplicates). Another org holds one pair.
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

useRealDb("leadDedupeCountsEveryCluster");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

type Cluster = { matchType: string; matchValue: string; leads: Array<{ id: number; organizationId: number }> };
type Scan = { clusters: Cluster[]; totalClusters: number; totalDuplicates: number };

describeReal("lead dedupe counts every cluster (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let emptyOrg = 0;
  let trioPhone = "";

  const scan = async (org: number) => {
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Lead dedupe", settings: {} };
      req.organizationId = org;
      req.user = { id: "lead-dedupe-user" };
      next();
    });
    registerLeadRoutes(app);
    const res = await request(app).get("/api/leads/duplicate-clusters");
    expect(res.status).toBe(200);
    return res.body as Scan;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Lead dedupe ${tag} ${suffix}`, slug: `lead-dedupe-${tag}-${suffix}`, ownerId: `lead-dedupe-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");
    emptyOrg = await newOrg("empty");

    // One phone per cluster; distinct names and no email or APN, so the
    // phone is the only match and every group is exactly one cluster.
    const phone = (i: number) => `303555${String(i).padStart(4, "0")}`;
    const lead = (org: number, i: number, k: number) => ({
      organizationId: org,
      firstName: `Owner${i}`,
      lastName: `Copy${k}`,
      phone: phone(i),
      type: "seller",
      status: "new",
    });
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 105; i++) rows.push(lead(bookOrg, i, 0), lead(bookOrg, i, 1));
    rows.push(lead(bookOrg, 500, 0), lead(bookOrg, 500, 1), lead(bookOrg, 500, 2));
    trioPhone = phone(500);
    rows.push(lead(otherOrg, 900, 0), lead(otherOrg, 900, 1));
    await db.insert(schema.leads).values(rows);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, otherOrg, emptyOrg].filter(Boolean);
    await db.delete(schema.leads).where(drizzle.inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("counts all 106 clusters and 107 duplicates while listing the 100 largest", async () => {
    const body = await scan(bookOrg);
    expect(body.totalClusters).toBe(106);
    expect(body.totalDuplicates).toBe(107);
    expect(body.clusters).toHaveLength(100);
    expect(body.clusters[0].matchValue).toBe(trioPhone);
    expect(body.clusters[0].leads).toHaveLength(3);
    expect(body.clusters.every((c) => c.leads.every((l) => l.organizationId === bookOrg))).toBe(true);
  });

  it("the scanner itself returns every cluster, largest first", async () => {
    const { findDuplicateClusters } = await import("../../server/services/leadDedupeScanner");
    const all = await findDuplicateClusters(bookOrg);
    expect(all).toHaveLength(106);
    expect(all[0].leads).toHaveLength(3);
  });

  it("an org with one pair lists it whole", async () => {
    const body = await scan(otherOrg);
    expect(body.totalClusters).toBe(1);
    expect(body.totalDuplicates).toBe(1);
    expect(body.clusters).toHaveLength(1);
  });

  it("an org with no duplicates counts zero", async () => {
    expect(await scan(emptyOrg)).toEqual({ clusters: [], totalClusters: 0, totalDuplicates: 0 });
  });
});
