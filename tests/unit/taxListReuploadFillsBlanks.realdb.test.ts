/**
 * A tax list uploaded again fills what is blank on the leads already here and
 * changes nothing else (founder decision 2026-12-28). Real route, real database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/utils/permissions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/services/leadEvents", () => ({ emitLeadCreated: vi.fn(), emitLeadUpdated: vi.fn(), safeEmitLeadEvent: vi.fn() }));

useRealDb("taxListReuploadFillsBlanks.realdb.test.ts");

const FIRST = { parcel_id: "044 012.03", county: "Shelby", state: "TN", owner_name: "SMITH JOHN" };
const AGAIN = {
  ...FIRST, property_address: "Lot 7 CR 210, TN", acreage: "12.5", taxes_owed: "5000", years_delinquent: "4", assessed_value: "80000",
  mailing_address: "44 Oak St", mailing_city: "Dallas", mailing_state: "TX", mailing_zip: "75201",
};

describe.runIf(realDbAvailable)("uploading a tax list again", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrg = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = Number(req.headers["x-test-org"]);
      Object.assign(req, { organization: { id, name: "Tax", settings: {} }, organizationId: id, user: { id: "tax-user" } });
      next();
    });
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    const tag = `tax-again-${process.pid}-${Date.now()}`;
    [orgId, otherOrg] = (await db.insert(s.organizations).values(["a", "b"].map((k) => ({
      name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}`, subscriptionTier: "pro",
    }))).returning({ id: s.organizations.id })).map((o) => o.id);
  });
  beforeEach(async () => {
    await db.delete(s.activityEvents).where(orm.inArray(s.activityEvents.organizationId, [orgId, otherOrg]));
    await db.delete(s.leads).where(orm.inArray(s.leads.organizationId, [orgId, otherOrg]));
  });
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId, otherOrg]);
  });

  const upload = async (...rows: Array<Record<string, string>>) => {
    const res = await request(app).post("/api/leads/import/tax-delinquent").set("x-test-org", String(orgId)).send({ mappedData: rows, columnMapping: {} });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const stored = () => db.select().from(s.leads).where(orm.eq(s.leads.organizationId, orgId)).orderBy(s.leads.id);
  const change = (set: Partial<typeof s.leads.$inferInsert>) => db.update(s.leads).set(set).where(orm.eq(s.leads.organizationId, orgId));
  const lines = () => db.select().from(s.activityEvents).where(orm.eq(s.activityEvents.organizationId, orgId));

  it("fills the blanks, says so on the lead, and a third upload finds nothing left to fill", async () => {
    await upload(FIRST);
    expect(await upload(AGAIN)).toMatchObject({ successCount: 0, duplicatesSkipped: 1, blanksFilled: 1 });
    const [lead, ...rest] = await stored();
    expect(rest).toEqual([]);
    expect(lead).toMatchObject({
      address: "44 Oak St", city: "Dallas", state: "TX", zip: "75201", propertyAddress: "Lot 7 CR 210, TN",
      acreage: "12.5", taxDelinquentAmount: "5000.00", taxDelinquentYears: 4, assessedValue: "80000.00",
    });
    expect((await lines()).map((l) => l.description)).toEqual([
      "A tax list uploaded again filled in what was blank: property address, acreage, assessed value, taxes owed, years delinquent, mailing address. Nothing already entered was changed.",
    ]);
    expect(await upload(AGAIN)).toMatchObject({ duplicatesSkipped: 1, blanksFilled: 0 });
  });

  it("changes nothing a person entered", async () => {
    await upload(FIRST);
    const mine = { firstName: "John", lastName: "Smith", address: "9 New Rd", city: "Tulsa", state: "OK", zip: "74101", acreage: "13", taxDelinquentAmount: "1.00", taxDelinquent: false, notes: "Called him\nProperty State: TN" };
    await change(mine);
    await upload(AGAIN);
    expect((await stored())[0]).toMatchObject({ ...mine, taxDelinquentYears: 4 });
  });

  it("completes the same mailing address, and never mixes two", async () => {
    await upload(FIRST);
    await change({ address: "44 OAK ST", city: null, state: null, zip: "75201-1234", propertyAddress: "Lot 7 CR 210, TN" });
    await upload(AGAIN);
    expect((await stored())[0]).toMatchObject({ address: "44 OAK ST", city: "Dallas", state: "TX", zip: "75201-1234" });
    await change({ address: "9 New Rd", city: null, state: null, zip: null });
    await upload(AGAIN);
    expect((await stored())[0]).toMatchObject({ address: "9 New Rd", city: null, state: null, zip: null });
  });

  it("a new owner's address is not put on the old owner's lead; the parcel's own facts are filled", async () => {
    await upload(FIRST);
    await upload({ ...AGAIN, owner_name: "PARK LEE" });
    expect((await stored())[0]).toMatchObject({ firstName: "", lastName: "SMITH JOHN", address: null, city: null, zip: null, state: "TN", acreage: "12.5" });
  });

  it("an owner the first list did not name gets the name and the address", async () => {
    await upload({ ...FIRST, owner_name: "" });
    await upload(AGAIN);
    expect((await stored())[0]).toMatchObject({ firstName: "", lastName: "SMITH JOHN", address: "44 Oak St" });
  });

  it("the parcel stays in its own state when the owner turns out to live in another", async () => {
    await upload(FIRST);
    const { property_address: _none, ...noProperty } = AGAIN;
    await upload(noProperty);
    expect((await stored())[0]).toMatchObject({ state: "TX", propertyAddress: null });
    expect((await stored())[0].notes).toContain("Property State: TN");
    // Still the same parcel to the next upload.
    expect(await upload(AGAIN)).toMatchObject({ successCount: 0, duplicatesSkipped: 1, blanksFilled: 1 });
  });

  it("an address with no state in the list is left out, not completed with the parcel's", async () => {
    await upload(FIRST);
    await upload({ ...AGAIN, mailing_state: "" });
    expect((await stored())[0]).toMatchObject({ address: null, city: null, state: "TN", acreage: "12.5" });
  });

  it.each([["opted out", { doNotContact: true }], ["deleted after opting out", { doNotContact: true, deletedAt: new Date() }]])("a lead that was %s is left alone", async (_what, set) => {
    await upload(FIRST);
    await change(set);
    expect(await upload(AGAIN)).toMatchObject({ successCount: 0, blanksFilled: 0 });
    expect((await stored())[0]).toMatchObject({ acreage: null, address: null });
  });

  it("an owner who asked never to be contacted gets no address from the list", async () => {
    await upload(FIRST);
    await db.insert(s.leads).values({ organizationId: orgId, firstName: "Quiet", lastName: "One", address: "44 Oak St", city: "Dallas", state: "TX", zip: "75201", doNotContact: true });
    expect(await upload(AGAIN)).toMatchObject({ blanksFilled: 0 });
    expect((await stored())[0].address).toBeNull();
  });

  it("fills nothing when the parcel is not surely the same one, or is on two leads", async () => {
    await upload(FIRST);
    expect(await upload({ ...AGAIN, county: "" })).toMatchObject({ duplicatesSkipped: 1, blanksFilled: 0 });
    const [{ id: _id, ...copy }] = await stored();
    await db.insert(s.leads).values(copy);
    expect(await upload(AGAIN)).toMatchObject({ duplicatesSkipped: 1, blanksFilled: 0 });
  });

  it("a parcel listed twice in one file is filled from its first line, as the import itself does", async () => {
    await upload(FIRST);
    expect(await upload(AGAIN, { ...AGAIN, mailing_address: "900 Second Row Rd", mailing_city: "Tulsa", mailing_state: "OK", mailing_zip: "74101" })).toMatchObject({ duplicatesSkipped: 2, blanksFilled: 1 });
    expect((await stored())[0]).toMatchObject({ address: "44 Oak St", city: "Dallas", state: "TX" });
  });

  it("a lead with no note of its parcel's state gets one when the owner turns out to live elsewhere", async () => {
    await upload(FIRST);
    await change({ notes: null });
    const { property_address: _none, ...noProperty } = AGAIN;
    await upload(noProperty);
    expect((await stored())[0]).toMatchObject({ state: "TX", notes: "Property State: TN" });
  });

  it("an edit made while the list uploads is kept", async () => {
    await upload(FIRST);
    const [{ id }] = await stored();
    const { fillBlankLeadFields } = await import("../../server/services/leads/fillBlanks");
    let filling: Promise<number> = Promise.resolve(0);
    await db.transaction(async (tx) => {
      await tx.update(s.leads).set({ acreage: "13" }).where(orm.eq(s.leads.id, id));
      filling = fillBlankLeadFields(orgId, new Map([[id, { firstName: "", lastName: "SMITH JOHN", acreage: "12.5", taxDelinquentYears: 4 }]]));
      // Long enough for the fill to have read the lead, if it did not wait for this edit.
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(await filling).toBe(1);
    expect((await stored())[0]).toMatchObject({ acreage: "13", taxDelinquentYears: 4 });
  });

  it("another organization's lead on the same parcel is not touched", async () => {
    await db.insert(s.leads).values({ organizationId: otherOrg, firstName: "JOHN", lastName: "SMITH", apn: FIRST.parcel_id, county: "Shelby", state: "TN" });
    expect(await upload(AGAIN)).toMatchObject({ successCount: 1, blanksFilled: 0 });
    const [theirs] = await db.select().from(s.leads).where(orm.eq(s.leads.organizationId, otherOrg));
    expect(theirs).toMatchObject({ address: null, acreage: null });
  });
});
