/**
 * DEFECT-0243 (residual) — a portfolio-health alert carries a count and a
 * bounded sample of ids, not every matching id.
 *
 * Measured 2026-12-14: at 10,000 stale leads every alert's `metadata` held all
 * 10,000 ids (about 80 KB), and GET /api/portfolio-health/alerts and
 * GET /api/alerts/active shipped it on every read, while the only reader (the
 * portfolio-health page) took `.length`.
 *
 * Seeded on a real database, with more stale leads than the sample cap. The
 * real job runs; the stored row is read back; the real route is called.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("portfolioHealthAlertMetadataIsBounded");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const OLD = new Date(Date.now() - 200 * 86_400_000);
const STALE = 45;

describeReal("portfolio-health alert metadata is bounded (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let health: typeof import("../../server/services/portfolioHealth");
  let cap = 0;
  let orgId = 0;
  const staleLeadIds: number[] = [];

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    health = await import("../../server/services/portfolioHealth");
    // The cap, measured through the helper rather than read from a constant.
    const { alertRecords } = await import("../../shared/portfolio-health/alertRecords");
    cap = alertRecords(Array.from({ length: 1000 }, (_, i) => i)).sampleIds.length;
    orgId = (
      await db.insert(schema.organizations).values({ name: `PHB ${suffix}`, slug: `phb-${suffix}`, ownerId: `phb-${suffix}` }).returning()
    )[0].id;
    const inserted = await db
      .insert(schema.leads)
      .values(Array.from({ length: STALE }, (_, i) => ({ organizationId: orgId, firstName: "Stale", lastName: `B${i}`, type: "seller", status: "new", updatedAt: OLD })))
      .returning({ id: schema.leads.id });
    staleLeadIds.push(...inserted.map((r: { id: number }) => r.id));
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.systemAlerts).where(eq(schema.systemAlerts.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 120_000);

  it("the population exceeds the cap, so the bound is exercised", () => {
    expect(cap).toBeGreaterThan(0);
    expect(STALE).toBeGreaterThan(cap);
  });

  it("the stored alert carries the full count and only a capped, lowest-first sample", async () => {
    await health.runPortfolioHealthJob(orgId);
    const { and, eq } = drizzle;
    const [row] = await db
      .select({ title: schema.systemAlerts.title, metadata: schema.systemAlerts.metadata })
      .from(schema.systemAlerts)
      .where(and(eq(schema.systemAlerts.organizationId, orgId), eq(schema.systemAlerts.type, "stale_leads")));
    expect(row.title).toBe(`${STALE} Leads With No Activity`);
    expect(row.metadata.count).toBe(STALE);
    expect(row.metadata.sampleIds).toEqual([...staleLeadIds].sort((a, b) => a - b).slice(0, cap));
    expect(row.metadata).not.toHaveProperty("leadIds");
  }, 60_000);

  it("the alerts route serves the count without every id", async () => {
    const { default: router } = await import("../../server/routes-portfolio-health");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "PHB", settings: {} };
      req.organizationId = orgId;
      next();
    });
    a.use("/api/portfolio-health", router);
    const res = await request(a).get("/api/portfolio-health/alerts");
    expect(res.status).toBe(200);
    const alert = res.body.alerts.find((x: { type: string }) => x.type === "stale_leads");
    expect(alert.metadata.count).toBe(STALE);
    expect(alert.metadata.sampleIds).toHaveLength(cap);
    // No id beyond the sample reaches the wire.
    const body = JSON.stringify(res.body);
    const beyond = [...staleLeadIds].sort((x, y) => x - y).slice(cap);
    expect(beyond.length).toBe(STALE - cap);
    for (const id of beyond) expect(body).not.toMatch(new RegExp(`[\\[,]${id}[\\],]`));
  }, 60_000);
});
