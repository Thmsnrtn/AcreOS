/**
 * The Settings / Data import lead importer reads a header it does not know by
 * its words, and names every column it did not import (2026-12-21).
 *
 * importLeads knew only exact header names. A county list headed "Owner Name,
 * Mailing Address, Parcel ID" failed every row on "First name is required", and
 * a list with the names right but "Mailing City" or "Cell Phone" came in
 * without them and without a word. The Smart CSV sheet already read those
 * headers; this is the same mapper (shared/leads/csvImportMapping.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("leadImportReadsUnknownHeaders.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const COUNTY = [
  "Owner Name,Mailing Address,Mailing City,Mailing State,Mailing Zip,Address,City,State,Parcel ID,County,Cell Phone,Phone 2,Phone 2 DNC,Acres,Legal Description,Zoning,Blank",
  '"SMITH FAMILY TRUST",1 Elm St,Sacramento,CA,95814,40 Ranch Rd,Marfa,TX,114-20-007,Presidio,,5125550100,,12.5,LOT 4 BLK 2,AG,',
  '"JONES, MARY",2 Oak St,Reno,NV,89501,,,TX,114-20-008,Presidio,5125550111,5125550122,Y,,LOT 5 BLK 2,,',
].join("\n");

describe.runIf(realDbAvailable)("importLeads and headers it does not know", () => {
  const tag = `uh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let svc: typeof import("../../server/services/importExport");
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;

  const stored = () => db.select().from(s.leads).where(orm.eq(s.leads.organizationId, orgId)).orderBy(s.leads.id);
  const run = (csv: string, options = {}) => svc.importLeads(svc.parseCSV(csv), orgId, options);

  beforeAll(async () => {
    svc = await import("../../server/services/importExport");
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
  }, 120_000);
  beforeEach(async () => { await db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId)); });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId)).catch(() => undefined);
      await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("imports a county list, and names the columns that went nowhere", async () => {
    const out = await run(COUNTY);
    expect(out).toMatchObject({ successCount: 2, errorCount: 0, ignoredColumns: ["Legal Description", "Zoning"] });
    const [trust, mary] = await stored();
    // Mail goes to the owner; the bare address beside it is the property's.
    expect(trust).toMatchObject({
      firstName: "", lastName: "SMITH FAMILY TRUST",
      address: "1 Elm St", city: "Sacramento", state: "CA", zip: "95814",
      propertyAddress: "40 Ranch Rd, Marfa, TX",
      apn: "114-20-007", county: "Presidio", phone: "5125550100", acreage: "12.5", doNotContact: false,
    });
    // The first phone wins, and one flagged number is a do-not-contact flag.
    expect(mary).toMatchObject({ firstName: "MARY", lastName: "JONES", phone: "5125550111", doNotContact: true });
  });

  it("the preview agrees with the import", () => {
    const preview = svc.previewImport(svc.parseCSV(COUNTY), "leads");
    expect(preview).toMatchObject({ validRows: 2, invalidRows: 0, ignoredColumns: ["Legal Description", "Zoning"] });
  });

  it("the same list again adds nothing, with or without parcel numbers", async () => {
    await run(COUNTY);
    expect(await run(COUNTY)).toMatchObject({ successCount: 0, duplicatesSkipped: 1, suppressedSkipped: 1 });
    const contacts = "Owner Name,Mailing Address\nBROWN PATRICIA,9 Pine St\n";
    expect(await run(contacts)).toMatchObject({ successCount: 1 });
    expect(await run(contacts)).toMatchObject({ successCount: 0, duplicatesSkipped: 1 });
  });

  it("a parcel stored under its own state before is still the same parcel", async () => {
    await db.insert(s.leads).values({ organizationId: orgId, firstName: "A", lastName: tag, apn: "114-20-007", county: "Presidio", state: "TX" } as never);
    expect(await run(COUNTY)).toMatchObject({ successCount: 1, duplicatesSkipped: 1 });
  });

  it("'Owner' is the owner's name only when the file names nobody else", async () => {
    await run("Owner,Parcel ID,County,State\nSMITH FAMILY TRUST,1-1,Presidio,TX\n");
    expect((await stored())[0]).toMatchObject({ lastName: "SMITH FAMILY TRUST" });
    // A CRM export's "Owner" is the team member who has the lead.
    await run("First Name,Last Name,Owner\nCal,Contact,rep@example.com\n");
    expect((await stored())[1]).toMatchObject({ firstName: "Cal", lastName: "Contact", assignedTo: null });
  });

  it("the known headers and the caller's own map keep the last word", async () => {
    const out = await run("First Name,Last Name,Email,Owner Email,Memo\nCal,Contact,cal@example.com,other@example.com,call first\n", { fieldMap: { memo: "notes" } });
    expect(out.ignoredColumns).toEqual([]);
    expect((await stored())[0]).toMatchObject({ firstName: "Cal", email: "cal@example.com", notes: "call first" });
  });

  it("our own export comes back in with nothing lost to the new reading", async () => {
    await run("First Name,Last Name,Email,Address,City,State\nCal,Contact,cal@example.com,1 Elm St,Marfa,TX\n");
    const csv = await svc.exportLeadsToCSV(orgId);
    await db.delete(s.leads).where(orm.eq(s.leads.organizationId, orgId));
    expect(await run(csv)).toMatchObject({ successCount: 1, errorCount: 0 });
    expect((await stored())[0]).toMatchObject({ firstName: "Cal", address: "1 Elm St", city: "Marfa", state: "TX", propertyAddress: null });
  });
});
