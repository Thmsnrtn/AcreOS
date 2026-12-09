/**
 * Auto top-up is set only through the billing route (risk-money audit M12,
 * #1099) — the REAL organization route against a real database.
 *
 * `PATCH /api/organization` accepted `autoTopUpEnabled`, a ZERO threshold and
 * ANY amount, under `settings_write` rather than `canManageBilling`, beside
 * the validated `POST /api/credits/auto-top-up`. So the M12 limits on the
 * billing route could be walked around by sending the same settings to the
 * generic organization update. The organization schema no longer carries the
 * keys; `.strict()` refuses them.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("autoTopUpOnlyThroughBilling.realdb.test.ts");

vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@auto-top-up.test` };
      next();
    },
  };
});
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

describe.runIf(realDbAvailable)("auto top-up is not settable through the organization update (M12)", () => {
  const tag = `atb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const as = { "x-test-user": ownerId };

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  const stored = async () =>
    (
      await db
        .select({
          enabled: schema.organizations.autoTopUpEnabled,
          threshold: schema.organizations.autoTopUpThresholdCents,
          amount: schema.organizations.autoTopUpAmountCents,
          name: schema.organizations.name,
        })
        .from(schema.organizations)
        .where(orm.eq(schema.organizations.id, orgId))
    )[0];

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue({} as never);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, autoTopUpEnabled: false, autoTopUpThresholdCents: 200, autoTopUpAmountCents: 2500 } as never)
      .returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      for (const t of [schema.activityLog, schema.teamMembers]) {
        await db.delete(t).where(orm.eq(t.organizationId, orgId)).catch(() => undefined);
      }
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("VACUITY: the owner's ordinary organization update still saves", async () => {
    const res = await request(app).patch("/api/organization").set(as).send({ name: `${tag}-renamed` });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect((await stored()).name).toBe(`${tag}-renamed`);
  });

  it.each([
    ["enabling it", { autoTopUpEnabled: true }],
    ["a zero threshold", { autoTopUpThresholdCents: 0 }],
    ["an amount over the $500 hard-stop", { autoTopUpAmountCents: 900_000 }],
    ["all three beside an ordinary field", { name: "x", autoTopUpEnabled: true, autoTopUpThresholdCents: 0, autoTopUpAmountCents: 1 }],
  ])("refuses %s and changes nothing", async (_label, body) => {
    const before = await stored();
    const res = await request(app).patch("/api/organization").set(as).send(body);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(await stored()).toEqual(before);
  });
});
