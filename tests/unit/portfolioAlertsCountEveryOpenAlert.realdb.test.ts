/**
 * Portfolio alerts are counted over every open alert, not the 50 the list returns.
 *
 * `GET /api/ai/portfolio/alerts` returns the 50 worst-first alerts, and the
 * Portfolio page stated its "N active" badge, its four severity pills and its
 * "And N more alerts…" line from the length of that list. An org with 60
 * active alerts read "50 active", and the severity pills counted only the
 * alerts that made the page. The sentinel's alert summary did the same: its
 * "Your portfolio has N active alert(s)" and its per-severity totals came from
 * the capped list (DEFECT-0171).
 *
 * The route now answers `withTotal=1` with `{ alerts, total, bySeverity }`,
 * counted over the same filter as the list. Without it the response is still
 * the bare array the founder AI console reads. The summary reads the counts.
 *
 * The book org holds 60 active alerts (7 critical, 13 high, 25 medium, 15
 * low), 4 acknowledged (low) and 5 dismissed. Another org holds 8 active
 * critical alerts.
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
// No model: the summary takes its deterministic fallback, which states the totals.
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));

useRealDb("portfolioAlertsCount");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const MIN = 60 * 1000;

type Alert = { id: number; organizationId: number; severity: string; status: string };
type Page = { alerts: Alert[]; total: number; bySeverity: Record<string, number> };

describeReal("portfolio alert counts (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let emptyOrg = 0;

  const get = async (org: number, query: string) => {
    const { registerAIOperationsRoutes } = await import("../../server/routes-ai-operations");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Portfolio alerts", settings: {} };
      req.organizationId = org;
      req.user = { id: "portfolio-alerts-user" };
      next();
    });
    registerAIOperationsRoutes(app);
    const res = await request(app).get(`/api/ai/portfolio/alerts${query}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Portfolio alerts ${tag} ${suffix}`, slug: `portfolio-alerts-${tag}-${suffix}`, ownerId: `portfolio-alerts-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");
    emptyOrg = await newOrg("empty");

    const propertyFor = async (org: number) =>
      (
        await db
          .insert(schema.properties)
          .values({ organizationId: org, apn: `PA-${suffix}-${org}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned" } as any)
          .returning()
      )[0].id;
    const bookProperty = await propertyFor(bookOrg);
    const otherProperty = await propertyFor(otherOrg);

    const now = Date.now();
    let n = 0;
    const alert = (org: number, propertyId: number, severity: string, status = "active") => ({
      organizationId: org,
      propertyId,
      alertType: severity === "critical" ? "tax_due" : "market_change",
      severity,
      status,
      title: `Alert ${++n} ${suffix}`,
      description: "d",
      createdAt: new Date(now - n * MIN),
    });
    const rows = [
      ...Array.from({ length: 7 }, () => alert(bookOrg, bookProperty, "critical")),
      ...Array.from({ length: 13 }, () => alert(bookOrg, bookProperty, "high")),
      ...Array.from({ length: 25 }, () => alert(bookOrg, bookProperty, "medium")),
      ...Array.from({ length: 15 }, () => alert(bookOrg, bookProperty, "low")),
      ...Array.from({ length: 4 }, () => alert(bookOrg, bookProperty, "low", "acknowledged")),
      ...Array.from({ length: 5 }, () => alert(bookOrg, bookProperty, "critical", "dismissed")),
      ...Array.from({ length: 8 }, () => alert(otherOrg, otherProperty, "critical")),
    ];
    await db.insert(schema.portfolioAlerts).values(rows);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, otherOrg, emptyOrg].filter(Boolean);
    await db.delete(schema.portfolioAlerts).where(drizzle.inArray(schema.portfolioAlerts.organizationId, orgs));
    await db.delete(schema.properties).where(drizzle.inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("counts every active alert and each severity, while the list stays the worst-first 50", async () => {
    const page = (await get(bookOrg, "?status=active&withTotal=1")) as Page;
    expect(page.total).toBe(60);
    expect(page.bySeverity).toEqual({ critical: 7, high: 13, medium: 25, low: 15 });
    expect(page.alerts).toHaveLength(50);
    expect(page.alerts.every((a) => a.organizationId === bookOrg && a.status === "active")).toBe(true);
    expect(page.alerts.slice(0, 7).map((a) => a.severity)).toEqual(Array(7).fill("critical"));
  });

  it("without withTotal the response is still the bare array the founder console reads", async () => {
    const body = await get(bookOrg, "?status=active");
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(50);
  });

  it("the counts follow the list's filter: open (active + acknowledged) by default, and the severity filter", async () => {
    const open = (await get(bookOrg, "?withTotal=1")) as Page;
    expect(open.total).toBe(64);
    expect(open.bySeverity.low).toBe(19);
    const severe = (await get(bookOrg, "?status=active&severities=critical,high&withTotal=1")) as Page;
    expect(severe.total).toBe(20);
    expect(severe.bySeverity).toEqual({ critical: 7, high: 13 });
  });

  it("the alert summary states the totals over every open alert", async () => {
    const { portfolioSentinelService } = await import("../../server/services/portfolioSentinel");
    const summary = await portfolioSentinelService.generateAlertSummary(bookOrg);
    expect(summary).toContain("Your portfolio has 64 active alert(s).");
    expect(summary).toContain("There are 7 critical issue(s)");
    expect(summary).toContain("13 high-priority alert(s)");
  });

  it("an org with no alerts counts zero and reads healthy", async () => {
    const page = (await get(emptyOrg, "?status=active&withTotal=1")) as Page;
    expect(page).toEqual({ alerts: [], total: 0, bySeverity: {} });
    const { portfolioSentinelService } = await import("../../server/services/portfolioSentinel");
    expect(await portfolioSentinelService.generateAlertSummary(emptyOrg)).toContain("no active alerts");
  });
});
