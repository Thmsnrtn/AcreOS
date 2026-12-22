/**
 * A customer sees and acts on their own alerts only, never on AcreOS's alerts
 * ABOUT them, though both live in `system_alerts` under the same organization.
 *
 * Before: every customer read filtered on org and status alone, so Today and
 * /portfolio-health served "Churn risk: Acme LLC … 78/100" with its metadata,
 * and Dismiss took the row off the founder's list.
 *
 * Real database, real services, real routes. Skips without
 * ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

useRealDb("customerAlertsAreDefaultDeny");
const describeReal = realDbAvailable ? describe : describe.skip;
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const SECRET = `COGS-${suffix}`;

/** Founder rows as their writers stamp them: the customer's own organization. */
const FOUNDER_TYPES = ["churn_risk", "customer_unprofitable", "support_escalation", "nps_detractor", "ai_byok_threshold_crossed", "revenue_at_risk", "refund_request", "a_type_nobody_declared"];
const CUSTOMER_TYPES = ["note_overdue", "finance_delinquency", "trial_ending", "lead_aging_4411", "quota_approaching"];

describeReal("customer alert reads are default-deny (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let health: typeof import("../../server/services/portfolioHealth");
  let monitor: typeof import("../../server/services/proactiveMonitor").proactiveMonitor;
  let storage: typeof import("../../server/storage").storage;
  let app: express.Express;
  let orgId = 0;
  const ids: Record<string, number> = {};

  const rowOf = async (id: number) =>
    (await db.select().from(schema.systemAlerts).where(drizzle.and(drizzle.eq(schema.systemAlerts.id, id), drizzle.eq(schema.systemAlerts.organizationId, orgId))))[0];
  const insert = async (type: string, extra: Partial<typeof schema.systemAlerts.$inferInsert> = {}) => {
    const [r] = await db
      .insert(schema.systemAlerts)
      .values({ type, severity: "warning", title: `title ${type}`, message: `message ${type}`, organizationId: orgId, status: "new", metadata: { cogsCents: SECRET }, ...extra })
      .returning({ id: schema.systemAlerts.id });
    return r.id;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    health = await import("../../server/services/portfolioHealth");
    ({ proactiveMonitor: monitor } = await import("../../server/services/proactiveMonitor"));
    orgId = (
      await db.insert(schema.organizations).values({ name: `CA ${suffix}`, slug: `ca-${suffix}`, ownerId: `ca-${suffix}` }).returning({ id: schema.organizations.id })
    )[0].id;
    for (const t of [...FOUNDER_TYPES, ...CUSTOMER_TYPES]) {
      // The support chat's warning: a type the model named, under its fixed title.
      ids[t] = await insert(t, t === "quota_approaching" ? { title: "Proactive Warning: quota approaching" } : {});
    }

    const { default: router } = await import("../../server/routes-portfolio-health");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: orgId, name: "CA", settings: {} }, organizationId: orgId });
      next();
    });
    app.use("/api/portfolio-health", router);
  }, 120_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    await db.delete(schema.systemAlerts).where(drizzle.eq(schema.systemAlerts.organizationId, orgId));
    await db.delete(schema.organizations).where(drizzle.eq(schema.organizations.id, orgId));
  }, 120_000);

  it("each customer read returns the customer's alerts, and only those", async () => {
    const expected = [...CUSTOMER_TYPES].sort();
    const types = (rows: Array<{ type: string }>) => rows.map((r) => r.type).sort();
    expect(types(await health.getActiveAlerts(orgId))).toEqual(expected); // Today, /api/alerts/active
    expect(types(await monitor.getActiveAlerts(orgId))).toEqual(expected); // /api/support/alerts, support chat
    expect(types(await monitor.getAllAlerts(orgId))).toEqual(expected); // /api/monitor/alerts
    const res = await request(app).get("/api/portfolio-health/alerts");
    expect(res.status).toBe(200);
    expect(types(res.body.alerts)).toEqual(expected);
  });

  it("a writer's metadata does not reach the customer, even on an alert they can see", async () => {
    const res = await request(app).get("/api/portfolio-health/alerts");
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(JSON.stringify(await monitor.getActiveAlerts(orgId))).not.toContain(SECRET);
    expect(JSON.stringify(await monitor.getAllAlerts(orgId))).not.toContain(SECRET);
  });

  it("a customer cannot dismiss or resolve an alert they cannot see, and the founder still has it", async () => {
    const id = ids.churn_risk;
    const res = await request(app).delete(`/api/portfolio-health/alerts/${id}`);
    expect(res.status).toBe(404);
    expect(await monitor.autoResolveAlert(id, "gone", "user", { organizationId: orgId })).toBe(false);
    expect(await rowOf(id)).toMatchObject({ status: "new", resolvedAt: null, metadata: { cogsCents: SECRET } });

    const founder = await storage.getSystemAlerts(orgId);
    expect(founder.map((r) => r.type).sort()).toEqual([...FOUNDER_TYPES, ...CUSTOMER_TYPES].sort());
    expect(founder.find((r) => r.id === id)?.metadata).toEqual({ cogsCents: SECRET });
  });

  it("the customer's own alert still dismisses and still resolves", async () => {
    const res = await request(app).delete(`/api/portfolio-health/alerts/${ids.note_overdue}`);
    expect(res.status).toBe(200);
    expect((await rowOf(ids.note_overdue)).status).toBe("dismissed");
    expect(await monitor.autoResolveAlert(ids.trial_ending, "ok", "user", { organizationId: orgId })).toBe(true);
    expect((await rowOf(ids.trial_ending)).status).toBe("resolved");
  });

  it("alerts whose stored words are not for a customer are served in words that are", async () => {
    const marker = `redemption_clock_90d:7:2027-03-01`;
    await insert("redemption_clock_90d", { message: marker, metadata: { certificateId: 7, summary: "Redemption window closes in 70 day(s) (2027-03-01)." } });
    await insert("periodic_statement_blocked_no_org_identity", {
      title: `Reg Z statements blocked — CA (org ${orgId})`,
      message: "founder decision 2026-07-17 … generateStatementsForCycle with { regenerate: true }",
      metadata: { statementsBlocked: 3 },
    });
    const rows = await health.getActiveAlerts(orgId);
    expect(rows.find((r) => r.type === "redemption_clock_90d")?.message).toBe("Redemption window closes in 70 day(s) (2027-03-01).");
    const statements = rows.find((r) => r.type === "periodic_statement_blocked_no_org_identity")!;
    expect(statements.message).toMatch(/^3 borrower statements could not be emailed/);
    expect(`${statements.title} ${statements.message}`).not.toMatch(/founder|generateStatements|org \d/);
  });
});
