/**
 * A save made without signal is dated when it was made, and is recorded once —
 * against a REAL database, over HTTP. SYNTHETIC data.
 *
 * Before 2026-12-31 a call or an auction result kept on the phone was dated
 * when the phone found signal, often the next day, and a win's certificate took
 * that day as the day of the sale. And neither route knew a save it had already
 * recorded when the answer was lost and the phone sent it again.
 */
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("keptSavesAreDatedWhenMade.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0, timezone: "America/Chicago" }, user: { id: "kept-user" } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));

const tag = `kept${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const HOUR = 3600;
const agoOf = (d: Date | string | null) => Math.round((Date.now() - new Date(d!).getTime()) / 1000);
const about = (seconds: number) => (got: number) => Math.abs(got - seconds) < 30;

describe.runIf(realDbAvailable)("a save made without signal", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let app: express.Express;
  let lead = 0;
  let lot = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    const [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: tag, timezone: "America/Chicago" } as never).returning();
    h.org.id = org.id;
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.user = h.user; req.organization = h.org; req.organizationId = h.org.id; next(); });
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    app.use("/api/tax-researcher", (await import("../../server/routes-tax-researcher")).default);
  }, 200_000);
  afterAll(async () => { if (h.org.id) await deleteOrgRows(db, [h.org.id]); });

  beforeEach(async () => {
    [{ id: lead }] = await db.insert(schema.leads).values({ organizationId: h.org.id, type: "seller", firstName: "Pat", lastName: tag } as never).returning({ id: schema.leads.id });
    [{ id: lot }] = await db.insert(schema.taxSaleListings).values({ organizationId: h.org.id, apn: `${tag}-${lead}`, county: "Synth", state: "TX", saleType: "redeemable_deed" } as never).returning({ id: schema.taxSaleListings.id });
  });

  const call = (headers: Record<string, string> = {}, body: object = { channel: "phone", outcome: "warm" }) =>
    request(app).post(`/api/leads/${lead}/contact-event`).set(headers).send(body);
  const activities = () => db.select().from(schema.leadActivities).where(eq(schema.leadActivities.leadId, lead));
  const theLead = async () => (await db.select().from(schema.leads).where(eq(schema.leads.id, lead)))[0];
  const passed = (headers: Record<string, string> = {}) =>
    request(app).post(`/api/tax-researcher/listings/${lot}/bid-log`).set(headers).send({ action: "passed" });
  const bidRows = () => db.select().from(schema.auctionBidLog).where(and(eq(schema.auctionBidLog.listingId, lot), eq(schema.auctionBidLog.organizationId, h.org.id)));

  it("a call is dated when it was made: on the timeline, on the reply it records, and on the lead", async () => {
    expect((await call({ "x-kept-for-seconds": String(3 * HOUR) })).status).toBe(200);
    const rows = await activities();
    expect(rows.map((r) => r.type).sort()).toEqual(["phone_outcome", "phone_response"]);
    for (const row of rows) {
      expect(agoOf(row.createdAt)).toSatisfy(about(3 * HOUR));
      expect(agoOf((row.metadata as { at: string }).at)).toSatisfy(about(3 * HOUR));
    }
    expect(agoOf((await theLead()).lastContactedAt)).toSatisfy(about(3 * HOUR));
  });

  it("an older call never moves the lead's last contact back", async () => {
    await call();
    expect((await call({ "x-kept-for-seconds": String(3 * HOUR) })).status).toBe(200);
    expect(agoOf((await theLead()).lastContactedAt)).toSatisfy(about(0));
  });

  it.each([["nothing said", undefined], ["not a number", "yesterday"], ["negative", "-60"], ["longer than anyone waits", String(400 * 24 * HOUR)]])(
    "with %s about the wait, it is dated now", async (_why, value) => {
      expect((await call(value === undefined ? {} : { "x-kept-for-seconds": value })).status).toBe(200);
      for (const row of await activities()) expect(agoOf(row.createdAt)).toSatisfy(about(0));
    });

  it("a call sent again because its answer was lost is on the record once", async () => {
    const key = { "idempotency-key": `${tag}-call-${lead}` };
    const first = await call(key);
    const again = await call({ ...key, "x-kept-for-seconds": "60" });
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body).toEqual(first.body);
    expect(await activities()).toHaveLength(2); // the outcome and the reply, not four
  });

  it("an auction result is dated when it was made, and recorded once", async () => {
    const key = { "idempotency-key": `${tag}-bid-${lot}` };
    expect((await passed({ ...key, "x-kept-for-seconds": String(20 * HOUR) })).status).toBe(201);
    expect((await passed({ ...key, "x-kept-for-seconds": String(21 * HOUR) })).status).toBe(201);
    const rows = await bidRows();
    expect(rows).toHaveLength(1);
    expect(agoOf(rows[0].performedAt)).toSatisfy(about(20 * HOUR));
  });

  it("a win sent the next day starts its certificate on the day of the sale", async () => {
    const { orgTodayIso } = await import("../../server/utils/orgToday");
    const wait = 30 * HOUR;
    // The account's own day (2027-01-01). The UTC day is tomorrow for a US account every evening, and a date in the future is refused.
    const today = await orgTodayIso(h.org.id);
    const f = (value: unknown) => ({ value, source: "SYNTHETIC Code §1", asOf: today, basis: "state_law", verification: "checked_against_statute" });
    const county = "Synth";
    (await import("../../server/routes-tax-procedures")).registerTaxProcedureRoutes(app);
    await request(app).post(`/api/tax-procedures/TX/${county}`).send({ fields: { instrument: f("redeemable_deed"), bidMethod: f("premium bid"), returnModel: f({ kind: "none" }), redemptionPeriodMonths: f(6) } }).expect(200);
    await request(app).post(`/api/tax-procedures/TX/${county}/verification`).send({ completedOn: today, method: "called the SYNTHETIC county" }).expect(200);
    const res = await request(app).post(`/api/tax-researcher/listings/${lot}/bid-log`).set("x-kept-for-seconds", String(wait)).send({ action: "won", amountCents: 60_000 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const [row] = await db.select().from(schema.taxSaleListings).where(eq(schema.taxSaleListings.id, lot));
    expect(agoOf(row.bidDate)).toSatisfy(about(wait));
    const [cert] = await db.select().from(schema.taxCertificates).where(eq(schema.taxCertificates.organizationId, h.org.id));
    expect(cert, JSON.stringify(res.body.certificate)).toBeDefined();
    const saleDay = await orgTodayIso(h.org.id, new Date(Date.now() - wait * 1000));
    expect(new Date(cert.saleDate as never).toISOString().slice(0, 10)).toBe(saleDay);
  });
});
