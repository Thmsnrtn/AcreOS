/**
 * The redemption alerts one certificate raises, night by night, through the
 * REAL nightly job, the REAL certificate routes and the REAL Today route on a
 * REAL database (2026-12-21). SYNTHETIC data.
 *
 *   - the deadline day is still redeemable: the job says "closes today" (and
 *     buzzes the phone), never "file foreclosure"; the window lapses the day
 *     after — on the same day the clock route says so;
 *   - a certificate has ONE open alert at a time; each newer one resolves the
 *     older; the dedupe keys survive, so nothing is raised twice;
 *   - Today shows the sentence, not the job's key, and opens the clock;
 *   - recording the certificate as redeemed ends its alerts.
 */
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { inArray } from "drizzle-orm";
import { taxCertificates } from "@shared/schema";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("redemptionAlertsSupersede.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 }, otherOrg: 0, user: { id: "ras-user" }, push: vi.fn(async () => undefined), foreclosure: vi.fn(async () => undefined) }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/middleware/roleGuard", async (orig) => ({ ...(await orig<Record<string, unknown>>()), requireRole: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/orgPushFanout", () => ({ pushOrgEvent: h.push }));
vi.mock("../../server/services/certificateEvents", () => ({
  emitCertAcquired: vi.fn(), emitCertRedeemed: vi.fn(), emitCertRedemptionApproaching: vi.fn(async () => undefined), emitCertForeclosureEligible: h.foreclosure, certEventRowFrom: (r: unknown) => r,
}));
// The job reads every org's certificates, and other real-database files run it
// at the same time on the same database. So this file's certificates carry the
// sample prefix, which hides them from everyone else's run, and its own runs
// read only its own two orgs. (That the job excludes sample rows is proved in
// sampleTaxFilters and sampleTaxRows.)
vi.mock("../../server/services/onboarding/sampleFilters", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  realTaxCertificate: () => inArray(taxCertificates.organizationId, [h.org.id, h.otherOrg]),
}));
// The headline's AI composition stays off; the template is deterministic.
vi.mock("../../server/services/aiRouter", async (orig) => ({ ...(await orig<Record<string, unknown>>()), routeAITask: async () => { throw new Error("no provider (test)"); } }));

const tag = `SAMPLE-ras${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const DAY = 86_400_000;
const DEADLINE = "2040-06-15";

describe.runIf(realDbAvailable)("redemption alerts, night by night — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: express.Express;
  let certId = "";
  let neighbourId = "";
  let otherId = "";

  /** The job as scheduled: 03:15 UTC, `offset` days from the deadline. */
  const night = async (offset: number) => {
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(Date.parse(DEADLINE) + offset * DAY + (3 * 60 + 15) * 60_000));
    h.push.mockClear();
    h.foreclosure.mockClear();
    const { runRedemptionClockRefresh } = await import("../../server/jobs/redemptionClockRefresh");
    expect((await runRedemptionClockRefresh()).errors).toBe(0);
  };
  /** The phone job as scheduled: 18:15 UTC the same day. */
  const noon = async (offset: number) => {
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(Date.parse(DEADLINE) + offset * DAY + (18 * 60 + 15) * 60_000));
    h.push.mockClear();
    const { runRedemptionPush } = await import("../../server/jobs/redemptionPush");
    return runRedemptionPush();
  };
  const alerts = async (id: string) => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    return (await db.execute(sql`SELECT id, type, status, severity, title, message, resolved_at, metadata FROM system_alerts WHERE metadata->>'certificateId' = ${id} ORDER BY id`)).rows as Array<Record<string, any>>;
  };
  const open = async (id: string) => (await alerts(id)).filter((a) => a.status !== "resolved" && a.status !== "dismissed");
  /** Calls whose `arg`-th argument names the certificate (later ones may hold a transaction). */
  const calledFor = (fn: { mock: { calls: unknown[][] } }, arg: number, needle: string) => fn.mock.calls.filter((c) => JSON.stringify(c[arg]).includes(needle)).length;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    // 2026-12-28: a window lapses by the holder's own day, and the nights below are
    // counted in UTC days, so these holders are on UTC. The US evening is in
    // customersOwnDay.realdb.
    const mkOrg = async (s: string) => (await db.insert(organizations).values({ name: s, slug: s, ownerId: `${s}-o`, timezone: "UTC" } as never).returning())[0].id;
    h.org = { id: await mkOrg(tag) };
    h.otherOrg = await mkOrg(`${tag}x`);
    const mkCert = async (organizationId: number, apn: string) =>
      (await db.insert(taxCertificates).values({ organizationId, state: "TX", county: "SYNTHETIC", apn, saleType: "deed", saleDate: "2026-01-05", purchaseAmountCents: 1000, redemptionDeadline: DEADLINE, deadlineSource: "operator_entered" }).returning())[0].id;
    certId = await mkCert(h.org.id, `${tag}-A`);
    neighbourId = await mkCert(h.org.id, `${tag}-B`);
    otherId = await mkCert(h.otherOrg, `${tag}-C`);
    const { registerTaxCertificateRoutes } = await import("../../server/routes-tax-certificates");
    const { default: today } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    registerTaxCertificateRoutes(app);
    app.use("/api/today", (req: any, _res, next) => { req.user = h.user; req.organization = h.org; req.organizationId = h.org.id; next(); }, today);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of [h.org.id, h.otherOrg]) {
      await db.execute(sql`DELETE FROM system_alerts WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM tax_certificates WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("one open alert at every point in the window, and the job lapses on the day the clock does", async () => {
    const expected: Array<[number, string]> = [
      [-90, "redemption_clock_90d"],
      [-60, "cert_redemption_60d"],
      [-59, "cert_redemption_60d"],
      [-30, "redemption_clock_30d"],
      [-8, "redemption_clock_30d"],
      [-7, "redemption_clock_threshold"],
      [-6, "redemption_clock_threshold"],
      [-1, "redemption_clock_threshold"],
      [0, "redemption_clock_threshold"],
      [1, "cert_foreclosure_eligible"],
      [2, "cert_foreclosure_eligible"],
    ];
    await night(-91);
    expect(await alerts(certId)).toEqual([]);
    for (const [offset, type] of expected) {
      await night(offset);
      const now = await open(certId);
      expect(now.map((a) => a.type), `night ${offset}`).toEqual([type]);
      if (type === "redemption_clock_threshold") expect(now[0].metadata.daysRemaining, `night ${offset}`).toBe(0 - offset);
      const clk = await request(app).get(`/api/tax-certificates/${certId}/clock`);
      expect(clk.body.phase === "redemption_expired", `night ${offset}: the clock and the job agree`).toBe(type === "cert_foreclosure_eligible");
      expect(calledFor(h.foreclosure, 0, certId), `night ${offset}: foreclosure workflow`).toBe(offset === 1 ? 1 : 0);
    }
    const all = await alerts(certId);
    expect(all.filter((a) => a.status === "resolved").every((a) => a.resolved_at !== null)).toBe(true);
    // Eight alerts raised in all, no key twice.
    expect(all).toHaveLength(8);
    expect(new Set(all.map((a) => a.message)).size).toBe(8);
    expect(all.filter((a) => a.type === "cert_foreclosure_eligible")).toHaveLength(1);
  });

  it("the deadline day: 'closes today', critical, and the phone buzzes — no foreclosure alert", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM system_alerts WHERE organization_id IN (${h.org.id}, ${h.otherOrg})`);
    await night(0);
    expect(await open(certId)).toEqual([expect.objectContaining({ type: "redemption_clock_threshold", title: "Redemption window closes today", severity: "critical" })]);
    expect((await alerts(certId)).some((a) => a.type === "cert_foreclosure_eligible")).toBe(false);
    // 2026-12-24: the phone buzzes from the daytime job, never from the night one.
    expect(calledFor(h.push, 1, `${tag}-A`)).toBe(0);
    await noon(0);
    expect(h.push.mock.calls.filter((c: unknown[]) => JSON.stringify(c[1]).includes(`${tag}-A`))).toEqual([
      [h.org.id, expect.objectContaining({ family: "redemption_alert", about: { kind: "payload", data: { certificateId: certId } }, title: "Redemption window closes today", body: expect.stringContaining(DEADLINE), url: "/redemption-clock" })],
    ]);
    expect(h.push.mock.calls.filter((c: unknown[]) => JSON.stringify(c[1]).includes(`${tag}-C`)).map((c: unknown[]) => c[0])).toEqual([h.otherOrg]);
    // The same night again raises nothing.
    const before = (await alerts(certId)).length;
    await night(0);
    expect((await alerts(certId)).length).toBe(before);
  });

  it("the phone hears only of an alert raised today, still open, on a certificate still active", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const clear = () => db.execute(sql`DELETE FROM system_alerts WHERE organization_id IN (${h.org.id}, ${h.otherOrg})`);
    const buzzed = async (offset: number) => {
      await noon(offset);
      return ["A", "B", "C"].filter((c) => calledFor(h.push, 1, `${tag}-${c}`) > 0);
    };
    await clear();
    await night(-8);
    expect(await buzzed(-8), "a 30-day alert is not a last-week one").toEqual([]);
    await night(-7);
    expect(await buzzed(-7)).toEqual(["A", "B", "C"]);
    // The night job did not run: yesterday's alert says the wrong number of days.
    expect(await buzzed(-6)).toEqual([]);
    await night(-5);
    await db.execute(sql`UPDATE system_alerts SET status = 'dismissed' WHERE metadata->>'certificateId' = ${neighbourId}`);
    await db.execute(sql`UPDATE tax_certificates SET status = 'redeemed' WHERE id = ${otherId}`);
    // Another organization's alert that names this certificate counts for nothing.
    await db.execute(sql`INSERT INTO system_alerts (organization_id, type, severity, title, message, metadata) SELECT ${h.otherOrg}, type, severity, title, message, metadata FROM system_alerts WHERE metadata->>'certificateId' = ${certId} AND status NOT IN ('resolved', 'dismissed')`);
    try {
      expect(await buzzed(-5)).toEqual(["A"]);
      expect(calledFor(h.push, 1, `${tag}-A`)).toBe(1);
    } finally {
      await db.execute(sql`UPDATE tax_certificates SET status = 'active' WHERE id = ${otherId}`);
      await clear();
    }
  });

  it("Today shows the sentence and opens the clock, for every kind of redemption alert", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { REDEMPTION_ALERT_TYPES } = await import("../../server/services/tax/redemptionAlerts");
    const seen = new Set<string>();
    for (const offset of [-80, -50, -20, -5, 1]) {
      await db.execute(sql`DELETE FROM system_alerts WHERE organization_id IN (${h.org.id}, ${h.otherOrg})`);
      await night(offset);
      const [alert] = await open(certId);
      seen.add(alert.type);
      const res = await request(app).get("/api/today?tz=0");
      expect(res.status).toBe(200);
      const item = res.body.queue.find((i: { id: string }) => i.id === `alert-${alert.id}`);
      expect(item, `${alert.type} reaches Today`).toBeTruthy();
      expect(item.actionUrl).toBe("/redemption-clock");
      expect(item.actionLabel).toBe("Open redemption clock");
      expect(item.description).toContain(`SYNTHETIC County, TX (APN ${tag}-A)`);
      expect(item.description).toContain(DEADLINE);
      expect(item.description).toContain("as entered from the county's records");
      expect(item.description).not.toContain(certId);
    }
    expect([...seen].sort()).toEqual([...REDEMPTION_ALERT_TYPES].sort());
  });

  it("recording it as redeemed ends its alerts, and only its own", async () => {
    await night(1);
    expect(await open(certId)).toHaveLength(1);
    // Correcting a fact is not an outcome: the alert stays.
    expect((await request(app).patch(`/api/tax-certificates/${certId}`).send({ ownerOccupiedAtSale: true })).status).toBe(200);
    expect(await open(certId)).toHaveLength(1);
    const res = await request(app).patch(`/api/tax-certificates/${certId}`).send({ status: "redeemed", redeemedAt: DEADLINE, redeemedAmountCents: 123_456 });
    expect(res.status).toBe(200);
    expect(res.body.certificate).toMatchObject({ status: "redeemed", redeemedAt: DEADLINE, redeemedAmountCents: 123_456 });
    expect(await open(certId)).toEqual([]);
    expect(await open(neighbourId)).toHaveLength(1);
    expect(await open(otherId)).toHaveLength(1);
    await night(2);
    expect(await open(certId)).toEqual([]);
  });

  it("an alert the customer dismissed stays dismissed, and is not raised again", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`UPDATE system_alerts SET status = 'dismissed' WHERE organization_id = ${h.org.id} AND metadata->>'certificateId' = ${neighbourId} AND type = 'cert_foreclosure_eligible'`);
    await night(3);
    expect((await alerts(neighbourId)).filter((a) => a.type === "cert_foreclosure_eligible").map((a) => a.status)).toEqual(["dismissed"]);
    expect(await open(neighbourId)).toEqual([]);
  });

  it("an SCRA hold on a lapsed date leaves no stale alert open, and none that says to foreclose", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`UPDATE tax_certificates SET scra_tolling_applied = true WHERE id = ${otherId}`);
    await night(4);
    expect(await open(otherId)).toEqual([]);
  });
});
