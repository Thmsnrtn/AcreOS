/**
 * 2027-01-01: two counts that read as facts and weren't.
 *
 * Mail results. A mailing with no code to scan read "0.0% response rate" and
 * "0 QR scans", every month read "0 calls" although nothing counts calls, and
 * a month's spend kept the credits that came back for pieces never mailed.
 *
 * Pax's daily row limit. Batches waiting for a tap weren't counted, so several
 * could each fit the limit and together go past it.
 *
 * The real routes and the real counting, on a real database.
 */
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("measuredOrNot.realdb.test.ts");
vi.setConfig({ testTimeout: 120_000, hookTimeout: 200_000 });

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    Object.assign(req, { user: { id, email: `${id}@example.test` } });
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

const tag = `meas${randomUUID().slice(0, 8)}`;
const OWNER = `${tag}-owner`;
const MINUTE = 60_000;

describe.runIf(realDbAvailable)("measured, or said not to be (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let app: import("express").Express;
  let orgId = 0;
  let otherOrg = 0;

  const get = async (path: string) => {
    const r = await request(app).get(`/api/outreach/mail/${path}`).set("x-test-user", OWNER);
    expect(r.status, r.text).toBe(200);
    return r;
  };
  /** One mailing at 75 cents a piece. `coded`: the piece carries a code to scan. */
  const mailing = async (pieces: Array<{ status: string; coded?: boolean; scans?: number; deliveredAt?: Date }>, over: Record<string, unknown> = {}) => {
    const [row] = await db.insert(s.mailShipments).values({
      organizationId: orgId, createdByUserId: OWNER, status: "sent", pieceType: "postcard_4x6", speed: "standard", provider: "lob", pieceCount: pieces.length,
      perPieceCents: 75, totalCents: 75 * pieces.length, copySnapshot: "Hello", leavesAt: new Date(), sentAt: new Date(), label: "June owners", ...over,
    } as never).returning();
    await db.insert(s.mailShipmentPieces).values(pieces.map((p, i) => ({
      shipmentId: row.id, organizationId: orgId, recipientName: `Owner ${i}`, addressLine1: `${i} Ranch Rd`, city: "Llano", state: "TX", zip: "78643",
      status: p.status, qrCode: p.coded ? `${tag}-${row.id}-${i}` : null, qrScanCount: p.scans ?? 0, deliveredAt: p.deliveredAt ?? null,
    }) as never));
    return row.id;
  };
  const template = async (id: number) => (await get("results/compare-templates")).body.find((t: { templateId: number }) => t.templateId === id);
  const picker = async (id: number) => (await get("templates")).body.find((t: { id: number }) => t.id === id);

  beforeAll(async () => {
    process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { users } = await import("../../shared/models/auth");
    const orgs = await db.insert(s.organizations).values([
      { name: tag, slug: tag, ownerId: OWNER, subscriptionTier: "pro" },
      { name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${OWNER}-b`, subscriptionTier: "pro" },
    ] as never).returning();
    [orgId, otherOrg] = orgs.map((o) => o.id);
    await db.insert(users).values({ id: OWNER, email: `${OWNER}@example.test` });
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: OWNER, role: "owner", isActive: true } as never);
    const express = (await import("express")).default;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
  });
  beforeEach(async () => {
    await db.delete(s.mailShipmentPieces).where(orm.eq(s.mailShipmentPieces.organizationId, orgId));
    await db.delete(s.mailShipments).where(orm.eq(s.mailShipments.organizationId, orgId));
  });
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId, otherOrg]).catch(() => undefined);
    const { users } = await import("../../shared/models/auth");
    await db.delete(users).where(orm.eq(users.id, OWNER));
  });

  it("a template whose mail carried no code has no response rate, here or beside its name", async () => {
    await mailing([{ status: "sent" }, { status: "delivered" }], { templateId: 1 });
    expect(await template(1)).toMatchObject({ totalSent: 2, totalResponses: null, responseRatePct: null });
    expect(await picker(1)).not.toHaveProperty("responseRate");
  });

  it("the rate is of the pieces that carried one, and nobody answering them is a real zero", async () => {
    await mailing([{ status: "sent" }, { status: "sent" }, { status: "sent", coded: true, scans: 3 }, { status: "sent", coded: true }, { status: "failed", coded: true }], { templateId: 2 });
    expect(await template(2)).toMatchObject({ totalSent: 4, totalResponses: 1, responseRatePct: 50 });
    expect((await picker(2)).responseRate).toBe(0.5);
    await mailing([{ status: "sent", coded: true }], { templateId: 3 });
    expect(await template(3)).toMatchObject({ totalResponses: 0, responseRatePct: 0 });
    expect((await picker(3)).responseRate).toBe(0);
  });

  it("a month says when deliveries and scans weren't measured, and never gives a count of calls", async () => {
    await mailing([{ status: "sent" }, { status: "sent" }]);
    const [before] = (await get("results/cohort-by-month")).body;
    expect(before).toMatchObject({ sent: 2, delivered: null, qrScans: null });
    expect(before).not.toHaveProperty("calls");
    await mailing([{ status: "delivered", coded: true, scans: 4, deliveredAt: new Date() }, { status: "sent", coded: true }]);
    expect((await get("results/cohort-by-month")).body[0]).toMatchObject({ sent: 4, delivered: 1, qrScans: 4 });
  });

  it("a month's spend leaves out what was refunded, and keeps what is paid for and still waiting", async () => {
    await mailing([{ status: "sent" }, { status: "failed" }, { status: "suppressed" }]);
    await mailing([{ status: "pending" }, { status: "pending" }], { status: "queued", sentAt: null });
    await mailing([{ status: "pending" }], { status: "cancelled", sentAt: null });
    expect((await get("results/cohort-by-month")).body[0].spendCents).toBe(75 * 3);
  });

  it("the daily curve is scans only", async () => {
    const id = await mailing([{ status: "sent", coded: true }]);
    const days = (await get(`results/response-timeline/${id}`)).body;
    expect(days).toHaveLength(30);
    expect(Object.keys(days[0]).sort()).toEqual(["cumulativeQr", "day", "qrScans"]);
  });

  it("the downloaded file leaves the scan count blank for a piece with no code, and has no column of calls", async () => {
    const id = await mailing([{ status: "sent" }, { status: "sent", coded: true }]);
    const [header, ...rows] = (await get(`results/${id}/export.csv`)).text.trim().split("\n");
    expect(header).toBe("recipient,address,city,state,zip,delivered_at,qr_scan_count,qr_code");
    expect(rows.map((r) => r.split(",").slice(-2)).sort()).toEqual([["", ""], ["0", `${tag}-${id}-1`]]);
  });

  describe("Pax's daily row limit", () => {
    const ask = (rows: unknown, over: Record<string, unknown> = {}) =>
      db.insert(s.pendingActions).values({
        organizationId: orgId, toolName: "create_properties_batch", args: { properties: rows }, contentHash: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * MINUTE), ...over,
      } as never);
    const lots = (n: number) => Array.from({ length: n }, (_, i) => ({ apn: String(i) }));
    const verdict = async (n: number) => {
      const { checkPaxLimit } = await import("../../server/services/paxLimits");
      const { defaultPaxLimits } = await import("../../shared/pax-controls");
      return checkPaxLimit({
        orgId, limits: { ...defaultPaxLimits(), batchRowsPerDay: 10 }, toolName: "create_properties_batch", args: { properties: lots(n) }, stage: "ask", timezone: "UTC",
      });
    };
    beforeEach(async () => {
      await db.delete(s.pendingActions).where(orm.inArray(s.pendingActions.organizationId, [orgId, otherOrg]));
      await db.delete(s.activityLog).where(orm.eq(s.activityLog.organizationId, orgId));
    });

    it("counts the batches still waiting for a tap with the rows already made", async () => {
      await ask(lots(4));
      await ask(lots(2), { status: "approved" });
      await db.insert(s.activityLog).values({
        organizationId: orgId, agentType: "pax", action: "create_properties_batch", entityType: "property", entityId: 0, description: "x", changes: { after: { rowsCreated: 1 } },
      } as never);
      expect(await verdict(3)).toEqual({ allowed: true });
      expect(await verdict(4)).toMatchObject({ allowed: false, kind: "batchRows", cap: 10, used: 7 });
    });

    it("the batch that already waits can be asked for again, and the one waiting is handed back", async () => {
      const { proposePendingAction } = await import("../../server/services/approvalKernel");
      const batch = (n: number) => ({ organizationId: orgId, toolName: "create_properties_batch", args: { properties: lots(n) } });
      const first = await proposePendingAction(batch(8));
      expect(await verdict(8)).toEqual({ allowed: true });
      expect((await proposePendingAction(batch(8))).id).toBe(first.id);
      expect(await verdict(7), "another batch is a new one").toMatchObject({ allowed: false, used: 8 });
      for (const over of [{ status: "rejected" }, { status: "pending", expiresAt: new Date(Date.now() - MINUTE) }, { organizationId: otherOrg, expiresAt: new Date(Date.now() + 60 * MINUTE) }]) {
        await db.update(s.pendingActions).set(over as never).where(orm.eq(s.pendingActions.id, first.id));
        await ask(lots(5), { expiresAt: new Date(Date.now() + 60 * MINUTE) });
        expect(await verdict(8), JSON.stringify(over)).toMatchObject({ allowed: false });
      }
    });

    it("not the ones that are over, asked another day, another account's, or another kind", async () => {
      for (const status of ["rejected", "executed", "expired"]) await ask(lots(9), { status });
      await ask(lots(9), { expiresAt: new Date(Date.now() - MINUTE) });
      await ask(lots(9), { createdAt: new Date(Date.now() - 48 * 60 * MINUTE) });
      await ask(lots(9), { organizationId: otherOrg });
      await ask(lots(9), { toolName: "send_sms" });
      await ask("not a list");
      expect(await verdict(10)).toEqual({ allowed: true });
    });
  });
});
