/**
 * A county list imported through the real handler is read back, whole and
 * right, by the real tax-delinquent list. Real Postgres, both real routes.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * The importer wrote the amount owed, years, assessed value and county to the
 * lead's columns; the list read all of them from a JSON payload in `notes`
 * that only a function with no production caller ever wrote. Every imported
 * lead showed no amount, no years, no county, no equity and "low" risk. The
 * list's own test seeded the JSON by hand, so it stayed green.
 *
 * And the import filed the PARCEL as the mailing address and dropped the
 * owner's, so the lead could not be mailed, or was mailed to an empty lot.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";
import { POSTED_ROWS } from "../fixtures/taxDelinquentCountyList";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/utils/permissions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
// lead.created fan-out is not under test and would outlive the cleanup.
vi.mock("../../server/services/leadEvents", () => ({ emitLeadCreated: vi.fn(), emitLeadUpdated: vi.fn(), safeEmitLeadEvent: vi.fn() }));

useRealDb("taxDelinquentImportReachesTheList");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

interface ListRow {
  id: number; ownerName: string; propertyAddress: string; county: string; stateCode: string;
  yearsDelinquent: number | null; taxOwedCents: number | null; propertyValueCents: number | null;
  equityPercent: number | null; risk: string | null; score: number | null;
}
interface ListBody { leads: ListRow[]; total: number; summary: { total: number; critical: number; avgEquityPercent: number | null; withEquity: number } }

describe.runIf(realDbAvailable)("tax-delinquent import → list (real DB, real routes)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: express.Express;
  const orgIds: number[] = [];
  let orgId = 0;

  const newOrg = async (tag: string) => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("../../shared/schema");
    const [o] = await db.insert(organizations)
      .values({ name: `Tax import ${tag} ${suffix}`, slug: `tax-import-${tag}-${suffix}`, ownerId: `tax-import-${tag}-${suffix}`, subscriptionTier: "pro" })
      .returning();
    orgIds.push(o.id);
    return o.id;
  };
  const post = async (mappedData: Record<string, string>[], org = orgId) => {
    const res = await request(app).post("/api/leads/import/tax-delinquent").set("x-test-org", String(org)).send({ mappedData, columnMapping: {} });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const list = async (query = "", org = orgId): Promise<ListBody> => {
    const res = await request(app).get(`/api/tax-delinquent${query}`).set("x-test-org", String(org));
    expect(res.status).toBe(200);
    return res.body;
  };
  const stored = async (apn: string, org = orgId) => {
    const { db } = await import("../../server/db");
    const { leads } = await import("../../shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const [l] = await db.select().from(leads).where(and(eq(leads.organizationId, org), eq(leads.apn, apn)));
    return l;
  };
  const byOwner = (b: ListBody, name: string) => b.leads.find((l) => l.ownerName === name);

  beforeAll(async () => {
    const { registerLeadRoutes } = await import("../../server/routes-leads");
    const { default: taxRouter } = await import("../../server/routes-tax-delinquent");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = Number(req.headers["x-test-org"]);
      Object.assign(req, { organization: { id, name: "Tax import", settings: {} }, organizationId: id, user: { id: "tax-import-user" } });
      next();
    });
    registerLeadRoutes(app);
    app.use("/api/tax-delinquent", taxRouter);

    orgId = await newOrg("main");
    const { db } = await import("../../server/db");
    const { leads } = await import("../../shared/schema");
    // An owner this org may not contact, at the address the list's last row carries.
    await db.insert(leads).values({
      organizationId: orgId, firstName: "Quiet", lastName: "Owner", address: "12 Quiet Ln", city: "Memphis", state: "TN", zip: "38104", doNotContact: true,
    });
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { activityLog, leads, organizations } = await import("../../shared/schema");
    const { inArray } = await import("drizzle-orm");
    if (orgIds.length === 0) return;
    await db.delete(activityLog).where(inArray(activityLog.organizationId, orgIds));
    await db.delete(leads).where(inArray(leads.organizationId, orgIds));
    await db.delete(organizations).where(inArray(organizations.id, orgIds));
  });

  it("the import answers with what it added, skipped and could not make mailable", async () => {
    expect(await post(POSTED_ROWS)).toMatchObject({
      totalRows: 6, successCount: 4, errorCount: 0, duplicatesSkipped: 1, suppressedSkipped: 1, withoutMailingAddress: 1,
    });
  });

  it("the list shows what the file said about each parcel", async () => {
    const l = await list();
    expect(l.total).toBe(4);
    expect(byOwner(l, "SMITH JOHN & MARY")).toMatchObject({
      propertyAddress: "Lot 7 CR 210, TN", county: "Shelby", stateCode: "TN",
      taxOwedCents: 500_000, yearsDelinquent: 4, propertyValueCents: 8_000_000, equityPercent: 94, risk: "critical",
    });
    expect(byOwner(l, "ACME LAND LLC")).toMatchObject({
      propertyAddress: "Lot 9 CR 210, TN", taxOwedCents: 31_020, yearsDelinquent: 1, propertyValueCents: null, equityPercent: null, risk: "medium",
    });
    expect(byOwner(l, "JANE DOE")).toMatchObject({ taxOwedCents: 100_000, yearsDelinquent: 2, equityPercent: 90, risk: "high" });
  });

  it("what the file did not say stays unknown: no 0, no \"low\", and the owner's address is not shown as the land", async () => {
    const l = await list();
    expect(byOwner(l, "PARK LEE")).toMatchObject({
      taxOwedCents: null, yearsDelinquent: null, propertyValueCents: null, equityPercent: null, risk: null, score: null,
    });
    // No property address in the file; "9 Elm Ave, Newark" is where the owner lives.
    expect(byOwner(l, "JANE DOE")?.propertyAddress).toBe("");
  });

  it("the tiles count the same rows the list shows", async () => {
    const l = await list();
    expect(l.summary).toEqual({
      total: l.leads.length,
      critical: l.leads.filter((r) => r.risk === "critical").length,
      avgEquityPercent: 92,
      withEquity: 2,
    });
    expect(l.summary.critical).toBe(1);
  });

  it("the state filter means the parcel's state, wherever the owner lives", async () => {
    expect((await list("?state=TN")).total).toBe(4);
    expect((await list("?state=TX")).total).toBe(0);
  });

  it("each risk filter returns exactly the rows that say so", async () => {
    for (const [risk, owners] of [["critical", ["SMITH JOHN & MARY"]], ["high", ["JANE DOE"]], ["medium", ["ACME LAND LLC"]], ["low", []]] as const) {
      const l = await list(`?risk=${risk}`);
      expect(l.leads.map((r) => r.ownerName), risk).toEqual(owners);
      expect(l.total, risk).toBe(owners.length);
    }
  });

  it("unscored leads are listed by risk, unknown last, so a short page starts with the ones that matter", async () => {
    expect((await list()).leads.map((r) => r.risk)).toEqual(["critical", "high", "medium", null]);
    expect((await list("?limit=1")).leads.map((r) => r.ownerName)).toEqual(["SMITH JOHN & MARY"]);
    expect((await list("?limit=1&page=4")).leads.map((r) => r.ownerName)).toEqual(["PARK LEE"]);
  });

  it("mail goes to the owner; the parcel is kept beside it", async () => {
    const { hasCompleteMailingAddress } = await import("../../server/services/tcpaCompliance");
    const smith = await stored("001-0001");
    expect(smith).toMatchObject({
      address: "44 Oak St", city: "Dallas", state: "TX", zip: "75201", propertyAddress: "Lot 7 CR 210, TN",
      // A county roll's one name column: "SMITH" is not a first name.
      firstName: "", lastName: "SMITH JOHN & MARY",
    });
    expect(hasCompleteMailingAddress(smith)).toBe(true);
    // The spreadsheet's dropped leading zero is restored; "LAST, FIRST" is read in order.
    expect(await stored("001-0003")).toMatchObject({ zip: "07102", state: "NJ", firstName: "JANE", lastName: "DOE", propertyAddress: null });
  });

  it("a property address alone is never the mailing address", async () => {
    const { hasCompleteMailingAddress } = await import("../../server/services/tcpaCompliance");
    const acme = await stored("001-0002");
    expect(acme).toMatchObject({ address: null, city: null, zip: null, state: "TN", propertyAddress: "Lot 9 CR 210, TN" });
    expect(hasCompleteMailingAddress(acme)).toBe(false);
  });

  it("the parcel is still a Tennessee parcel when the lead becomes a deal", async () => {
    const { readLeadDealState } = await import("../../server/services/leads/convertLeadToDeal");
    const { db } = await import("../../server/db");
    const { readiness } = await readLeadDealState(orgId, await stored("001-0001"), db);
    expect(readiness).toMatchObject({ ready: true, ref: { state: "TN", county: "shelby", apn: "001-0001" } });
    // Only the notes line carries the state of a parcel with no address.
    const doe = await readLeadDealState(orgId, { ...(await stored("001-0003")), acreage: "2" }, db);
    expect(doe.readiness).toMatchObject({ ready: true, ref: { state: "TN" } });
  });

  it("importing the same list again adds nothing and says why", async () => {
    expect(await post(POSTED_ROWS)).toMatchObject({ successCount: 0, duplicatesSkipped: 5, suppressedSkipped: 1, errorCount: 0 });
    expect((await list()).total).toBe(4);
  });

  it("a mailing address in one cell is split at its comma; one that cannot be read is kept whole and not mailed", async () => {
    const org = await newOrg("onecell");
    const base = { county: "Shelby", state: "TN", property_address: "Lot 1" };
    const r = await post([
      { ...base, parcel_id: "2-1", owner_name: "A ONE", mailing_address: "44 Oak St, Apt 4, Dallas TX 75201" },
      { ...base, parcel_id: "2-2", owner_name: "B TWO", mailing_address: "44 Oak St Dallas TX 75201" },
      { ...base, parcel_id: "2-3", owner_name: "C THREE", mailing_address: "PO Box 9", mailing_city_state_zip: "Deming, NM 88030" },
    ], org);
    expect(r).toMatchObject({ successCount: 3, withoutMailingAddress: 1 });
    expect(await stored("2-1", org)).toMatchObject({ address: "44 Oak St, Apt 4", city: "Dallas", state: "TX", zip: "75201" });
    expect(await stored("2-2", org)).toMatchObject({ address: "44 Oak St Dallas TX 75201", city: null, zip: null });
    expect(await stored("2-3", org)).toMatchObject({ address: "PO Box 9", city: "Deming", state: "NM", zip: "88030" });
  });

  it("the parcel's state never completes the owner's address, and the owner's never names the parcel's", async () => {
    const org = await newOrg("states");
    const r = await post([
      { parcel_id: "3-1", owner_name: "NO MAIL STATE", county: "Shelby", state: "TN", mailing_address: "44 Oak St", mailing_city: "Dallas", mailing_zip: "75201" },
      { parcel_id: "3-2", owner_name: "NO LAND STATE", county: "Shelby", mailing_address: "44 Oak St", mailing_city: "Dallas", mailing_state: "TX", mailing_zip: "75201" },
      { parcel_id: "3-3", owner_name: "WHOLE SITUS", county: "Shelby", mailing_address: "44 Oak St", mailing_city: "Dallas", mailing_state: "TX", mailing_zip: "75201", property_address: "12 River Rd, Memphis, TN 38101" },
      { parcel_id: "3-4", owner_name: "SPELLED OUT", county: "Shelby", state: "Tennessee", mailing_address: "44 Oak St", mailing_city: "Dallas", mailing_state: "Texas", mailing_zip: "75201" },
    ], org);
    expect(r).toMatchObject({ successCount: 4, withoutMailingAddress: 1 });
    expect((await stored("3-1", org)).state).toBeNull();
    expect((await stored("3-4", org)).state).toBe("TX");
    const l = await list("", org);
    expect(byOwner(l, "NO MAIL STATE")?.stateCode).toBe("TN");
    expect(byOwner(l, "NO LAND STATE")?.stateCode).toBe("");
    expect(byOwner(l, "SPELLED OUT")?.stateCode).toBe("TN");
    expect(byOwner(l, "WHOLE SITUS")).toMatchObject({ stateCode: "TN", propertyAddress: "12 River Rd, Memphis, TN 38101" });
    expect((await list("?state=TX", org)).total).toBe(0);
  });

  it("leads imported before these changes still read: the text-notes rows and the JSON-notes rows", async () => {
    const org = await newOrg("old");
    const { db } = await import("../../server/db");
    const { leads } = await import("../../shared/schema");
    const old = { organizationId: org, state: "TN", tags: ["tax_delinquent"], status: "new" };
    await db.insert(leads).values([
      // Exactly what the handler wrote until 2026-12-21: parcel in `address`, "" city and ZIP.
      { ...old, firstName: "Text", lastName: "Row", address: "Lot 3", city: "", zip: "", county: "Shelby", taxDelinquentAmount: "250.50", taxDelinquentYears: 3, notes: "Parcel ID: 9-1\nTaxes Owed: $250.50" },
      // Older still: columns empty, facts only in the payload.
      { ...old, firstName: "Json", lastName: "Row", notes: JSON.stringify({ apn: "9-2", county: "Fayette", propertyAddress: "Lot 5", delinquentAmount: "1000", delinquentYears: 2, propertyValueCents: 1_000_000 }) },
    ]);
    const l = await list("?state=TN", org);
    expect(byOwner(l, "Text Row")).toMatchObject({ propertyAddress: "Lot 3, TN", county: "Shelby", taxOwedCents: 25_050, yearsDelinquent: 3, risk: "critical" });
    expect(byOwner(l, "Json Row")).toMatchObject({ propertyAddress: "Lot 5, TN", county: "Fayette", taxOwedCents: 100_000, equityPercent: 90, risk: "high" });
  });

  it("the overnight tax-sale match still knows an absentee owner's parcel is already a lead", async () => {
    const { db } = await import("../../server/db");
    const { targetCounties, taxSaleListings } = await import("../../shared/schema");
    const { eq } = await import("drizzle-orm");
    const { matchOrgTaxListings } = await import("../../server/services/dealMachineFeedstock");
    const listing = { organizationId: orgId, county: "Shelby", state: "TN", saleType: "deed", status: "available" };
    await db.insert(targetCounties).values({ organizationId: orgId, name: "Shelby", state: "TN", status: "active" });
    await db.insert(taxSaleListings).values([
      { ...listing, apn: "001-0001" }, // owner in TX; the parcel's state is on its property address
      { ...listing, apn: "001-0003" }, // owner in NJ, no property address; it is on the notes line
      { ...listing, apn: "777-0001" }, // not a lead
    ]);
    try {
      const m = await matchOrgTaxListings(orgId);
      expect(m.ok && m.matches.map((x) => x.apn)).toEqual(["777-0001"]);
    } finally {
      await db.delete(taxSaleListings).where(eq(taxSaleListings.organizationId, orgId));
      await db.delete(targetCounties).where(eq(targetCounties.organizationId, orgId));
    }
  });
});
