/**
 * A won lot's certificate and a re-imported lot list, against a REAL database
 * over HTTP (2026-12-21). SYNTHETIC data.
 *
 *   - "Owner-occupied at the sale" on a win reaches the certificate: a Texas
 *     homestead gets 24 months to redeem, not 6. Not ticked stays unknown;
 *   - a win whose certificate was blocked is reported as having none, and can
 *     be finished later WITH THE DATE OF THE WIN, not the day it is finished;
 *   - a certificate typed in by hand after the win counts; another
 *     organization's, or one older than the win, does not;
 *   - the same list imported twice with no sale selected adds no second copy,
 *     and says which rows it already has — while the same parcel at a later
 *     sale, over the counter, or in another organization is still a new lot.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("taxWonLotAndReimport.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 }, user: { id: "wl-user" } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_req: any, _res: any, next: any) => next() }));

const tag = `wl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const county = `Synth${tag}`;
const orgIds: number[] = [];
let app: express.Express;
let auctionId = 0;
const today = new Date().toISOString().slice(0, 10);
const f = (value: unknown) => ({ value, source: "SYNTHETIC Code §1", asOf: today, basis: "state_law", verification: "checked_against_statute" });
const FIELDS = { instrument: f("redeemable_deed"), bidMethod: f("premium bid"), returnModel: f({ kind: "flat_penalty", penaltyBps: 2500 }), redemptionPeriodMonths: f(6) };
const T = "/api/tax-researcher";

async function addLot(apn: string, state: string, extra: Record<string, unknown> = {}) {
  const { db } = await import("../../server/db");
  const { taxSaleListings } = await import("@shared/schema");
  const [l] = await db.insert(taxSaleListings).values({ organizationId: orgIds[0], apn: `${tag}-${apn}`, county, state, saleType: "redeemable_deed", ...extra }).returning({ id: taxSaleListings.id });
  return l.id;
}
const win = (id: number, body: object = {}) => request(app).post(`${T}/listings/${id}/bid-log`).send({ action: "won", amountCents: 1_000_000, ...body });
async function certOf(listingId: number) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return (await db.execute(sql`SELECT sale_date::text AS sale_date, redemption_deadline::text AS deadline, owner_occupied_at_sale AS occupied FROM tax_certificates WHERE listing_id = ${listingId}`)).rows[0] as { sale_date: string; deadline: string; occupied: boolean | null } | undefined;
}
async function worksheet(): Promise<Array<{ id: number; apn: string; hasCertificate?: boolean }>> {
  return (await request(app).get(`${T}/auction-worksheet`)).body.listings;
}

describe.runIf(realDbAvailable)("won lots and re-imported lists — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, taxSaleAuctions } = await import("@shared/schema");
    for (const s of ["a", "b"]) {
      const [org] = await db.insert(organizations).values({ name: `${tag}-${s}`, slug: `${tag}-${s}`, ownerId: `${tag}-${s}` } as never).returning();
      orgIds.push(org.id);
    }
    h.org = { id: orgIds[0] };
    const [a] = await db.insert(taxSaleAuctions).values({ organizationId: orgIds[0], county, state: "TX", auctionType: "redeemable_deed", auctionDate: new Date("2027-01-05T00:00:00Z"), auctionFormat: "in_person" } as never).returning({ id: taxSaleAuctions.id });
    auctionId = a.id;
    const { registerTaxProcedureRoutes } = await import("../../server/routes-tax-procedures");
    const taxResearcherRouter = (await import("../../server/routes-tax-researcher")).default;
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => { req.user = h.user; req.organization = h.org; req.organizationId = h.org.id; next(); });
    registerTaxProcedureRoutes(app);
    app.use(T, taxResearcherRouter);
    // Biddable counties and a registered bidder, so those gates are not measured here.
    for (const st of ["TX", "WY"]) {
      expect((await request(app).post(`/api/tax-procedures/${st}/${county}`).send({ fields: FIELDS })).status).toBe(200);
      expect((await request(app).post(`/api/tax-procedures/${st}/${county}/verification`).send({ completedOn: today, method: "called the SYNTHETIC county" })).status).toBe(200);
    }
    for (const item of ["deposit", "funds", "entity_docs", "w9"]) {
      expect((await request(app).put(`${T}/auctions/${auctionId}/registration/${item}`).send({ kind: "requirement", requirement: { status: "not_required", source: "SYNTHETIC notice", asOf: today } })).status).toBe(200);
    }
    expect((await request(app).put(`${T}/auctions/${auctionId}/registration/bidder_registration`).send({ kind: "done", note: null })).status).toBe(200);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { deleteOrganization } = await import("../../server/services/orgDeletion");
    for (const id of orgIds) {
      await deleteOrganization(id).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("Texas, sale 2027-01-05: owner-occupied is 24 months, not stated is 6 and stays unknown", async () => {
    const homestead = await addLot("h", "TX", { auctionId });
    const other = await addLot("o", "TX", { auctionId });
    const w = await win(homestead, { ownerOccupiedAtSale: true });
    expect(w.status).toBe(201);
    expect(w.body.certificate).toMatchObject({ status: "created", redemptionDeadline: "2029-01-05" });
    expect(w.body.certificate.deadlineBasis).toMatch(/24 months/);
    expect(await certOf(homestead)).toEqual({ sale_date: "2027-01-05", deadline: "2029-01-05", occupied: true });

    expect((await win(other)).body.certificate).toMatchObject({ status: "created", redemptionDeadline: "2027-07-05" });
    expect(await certOf(other)).toEqual({ sale_date: "2027-01-05", deadline: "2027-07-05", occupied: null });
  });

  it("a blocked win is reported without a certificate, and finishing it later keeps the day of the win", async () => {
    const id = await addLot("blocked", "WY");
    expect((await win(id)).body.certificate).toMatchObject({ status: "blocked", needsRedemptionDeadline: true });
    expect((await worksheet()).find((l) => l.id === id)).toMatchObject({ hasCertificate: false });

    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`UPDATE tax_sale_listings SET bid_date = '2026-03-10 15:00:00' WHERE id = ${id}`);
    const ask = await request(app).post(`${T}/listings/${id}/won-certificate`).send({ wonAmountCents: 1_000_000 });
    expect(ask.status).toBe(400);
    expect(ask.body.details).toMatchObject({ needsRedemptionDeadline: true });
    expect(await certOf(id)).toBeUndefined();

    const done = await request(app).post(`${T}/listings/${id}/won-certificate`).send({ wonAmountCents: 1_000_000, redemptionDeadline: "2030-03-10" });
    expect(done.status).toBe(201);
    expect(await certOf(id)).toEqual({ sale_date: "2026-03-10", deadline: "2030-03-10", occupied: null });
    expect((await worksheet()).find((l) => l.id === id)).toMatchObject({ hasCertificate: true });
  });

  it("a certificate typed in after the win counts; an older one, or another organization's, does not", async () => {
    const id = await addLot("typed", "WY");
    await win(id);
    const { db } = await import("../../server/db");
    const { taxCertificates } = await import("@shared/schema");
    const cert = (over: Record<string, unknown>) => ({ organizationId: orgIds[0], state: "WY", county: county.toUpperCase(), apn: `${tag}-typed`, saleType: "lien", saleDate: "2020-01-01", purchaseAmountCents: 1, redemptionDeadline: "2030-01-01", status: "active", ...over });
    const has = async () => (await worksheet()).find((l) => l.id === id)!.hasCertificate;
    await db.insert(taxCertificates).values(cert({ organizationId: orgIds[1] }) as never);
    await db.insert(taxCertificates).values(cert({ createdAt: new Date("2020-01-02T00:00:00Z") }) as never);
    expect(await has()).toBe(false);
    await db.insert(taxCertificates).values(cert({ saleDate: today }) as never);
    expect(await has()).toBe(true);
  });

  const csv = (rows: Array<[string, string, string?]>) =>
    ["Parcel ID,County,State,Sale Type,Sale Date,Tax Years,Source", ...rows.map(([apn, date, src]) => `${tag}-${apn},${county},TX,redeemable_deed,${date},2024,${src ?? ""}`)].join("\n");
  const commit = (text: string, auction: number | null = null) =>
    request(app).post(`${T}/imports/lot-list/commit`).send({
      csv: text, auctionId: auction, fileName: "synthetic.csv",
      mapping: { apn: 0, county: 1, state: 2, saleType: 3, saleDate: 4, delinquentYears: 5, acquisitionSource: 6 },
    });
  const copies = async (apn: string) => (await worksheet()).filter((l) => l.apn === `${tag}-${apn}`).length;

  it("the same list twice with no sale selected adds nothing the second time, and names the rows", async () => {
    const list = csv([["r1", "2026-11-04"], ["r2", "2026-11-04"]]);
    expect((await commit(list)).body.summary).toMatchObject({ insertedCount: 2, rejectedCount: 0 });
    const preview = await request(app).post(`${T}/imports/lot-list/preview`).send({ csv: list, auctionId: null });
    expect(preview.body.summary).toMatchObject({ validCount: 0, rejectedCount: 2 });

    const again = await commit(list);
    expect(again.body.summary).toMatchObject({ insertedCount: 0, rejectedCount: 2 });
    expect(again.body.rejected.map((r: any) => r.errors[0].message)).toEqual([
      `Parcel ${tag}-r1 is already on this worksheet. Not imported twice.`,
      `Parcel ${tag}-r2 is already on this worksheet. Not imported twice.`,
    ]);
    expect([await copies("r1"), await copies("r2")]).toEqual([1, 1]);
  });

  it("the sale picker counts each sale's own lots", async () => {
    const { db } = await import("../../server/db");
    const { taxSaleAuctions } = await import("@shared/schema");
    const sale = async (org: number) =>
      (await db.insert(taxSaleAuctions).values({ organizationId: org, county, state: "TX", auctionType: "redeemable_deed", auctionDate: new Date("2027-03-02T00:00:00Z"), auctionFormat: "online" } as never).returning({ id: taxSaleAuctions.id }))[0].id;
    const [full, empty] = [await sale(orgIds[0]), await sale(orgIds[0])];
    for (const n of [1, 2, 3]) await addLot(`count${n}`, "TX", { auctionId: full });
    const counts = new Map(
      ((await request(app).get(`${T}/auctions`)).body.auctions as Array<{ id: number; lotCount: number }>).map((a) => [a.id, a.lotCount]),
    );
    expect([counts.get(full), counts.get(empty)]).toEqual([3, 0]);
  });

  it("a list already imported into a sale is not doubled by a second import with no sale", async () => {
    const list = csv([["s1", "2027-01-05"]]);
    expect((await commit(list, auctionId)).body.summary.insertedCount).toBe(1);
    expect((await commit(list)).body.summary.insertedCount).toBe(0);
    expect(await copies("s1")).toBe(1);
  });

  it("a later sale, an over-the-counter offer, or another organization is a new lot", async () => {
    expect((await commit(csv([["r1", "2027-11-02"]]))).body.summary.insertedCount).toBe(1);
    expect((await commit(csv([["r1", "2026-11-04", "OTC"]]))).body.summary.insertedCount).toBe(1);
    expect(await copies("r1")).toBe(3);
    h.org = { id: orgIds[1] };
    try {
      expect((await commit(csv([["r1", "2026-11-04"]]))).body.summary.insertedCount).toBe(1);
      expect(await copies("r1")).toBe(1);
    } finally {
      h.org = { id: orgIds[0] };
    }
  });
});
