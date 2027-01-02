/**
 * The notes file from Finance says whose loan is whose (2027-01-02).
 *
 * It named the borrower and the property only by internal number, and mixed in
 * the sample notes Finance leaves out of its totals with nothing marking them.
 * Real database; the file is read back through the real importer too, because
 * one that names borrowers can be imported and must not double the book.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("notesExportNamesTheLoan.realdb.test.ts");

const H = vi.hoisted(() => ({ orgId: 0, userId: "" }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: H.userId }; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Record<string, unknown>, _res: unknown, next: () => void) => { req.organization = { id: H.orgId }; req.organizationId = H.orgId; next(); },
}));
vi.mock("../../server/utils/permissions", async (original) => ({
  ...(await original<typeof import("../../server/utils/permissions")>()),
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const tag = `nexp-${randomUUID().slice(0, 8)}`;
const ahead = (days: number) => new Date(Date.now() + days * 86_400_000);

describe.runIf(realDbAvailable)("the notes file from Finance", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  const orgs: number[] = [];
  let svc: typeof import("../../server/services/importExport");
  let db: typeof import("../../server/db")["db"];
  let s: typeof import("@shared/schema");
  let ids: Record<"real" | "twin" | "sample" | "bare", number>;

  const rows = async (org = orgs[0]) => svc.parseCSV(await svc.exportNotesToCSV(org));
  const count = async (org: number) => {
    const { eq } = await import("drizzle-orm");
    return (await db.select({ id: s.notes.id }).from(s.notes).where(eq(s.notes.organizationId, org))).length;
  };

  beforeAll(async () => {
    svc = await import("../../server/services/importExport");
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    for (const side of ["from", "to", "other"]) {
      const [org] = await db.insert(s.organizations).values({ name: `${tag}-${side}`, slug: `${tag}-${side}`, ownerId: `${tag}-${side}` } as never).returning();
      orgs.push(org.id);
    }
    [H.orgId, H.userId] = [orgs[0], `${tag}-from`];
    const [dana, sam] = await db.insert(s.leads).values([
      { organizationId: orgs[0], firstName: "Dana", lastName: "Ruiz, Jr", type: "buyer", status: "active" },
      { organizationId: orgs[0], firstName: "Sam", lastName: "Sample", type: "buyer", status: "active", source: "sample_data" },
    ] as never).returning();
    const [lot, demo] = await db.insert(s.properties).values([
      { organizationId: orgs[0], apn: "014-220-07", county: "Mohave", state: "AZ", sizeAcres: "5", address: "12 Mesa Rd" },
      { organizationId: orgs[0], apn: "SAMPLE-1", county: "Mohave", state: "AZ", sizeAcres: "5" },
    ] as never).returning();
    const note = { organizationId: orgs[0], originalPrincipal: "20000", currentBalance: "18250.75", interestRate: "9.875", termMonths: 120, monthlyPayment: "253.35", startDate: ahead(-10), firstPaymentDate: ahead(40), nextPaymentDate: ahead(40), status: "active", atrExemptionCode: "legacy" };
    const made = await db.insert(s.notes).values([
      { ...note, borrowerId: dana.id, propertyId: lot.id },
      { ...note, borrowerId: dana.id, propertyId: lot.id }, // a second loan on the very same terms
      { ...note, borrowerId: sam.id, propertyId: demo.id },
      note,
    ] as never).returning();
    ids = { real: made[0].id, twin: made[1].id, sample: made[2].id, bare: made[3].id };
  });

  afterAll(async () => {
    const { inArray } = await import("drizzle-orm");
    const { pool } = await import("../../server/db");
    if (orgs.length) {
      await deleteOrgRows(db, orgs);
      await db.delete(s.organizations).where(inArray(s.organizations.id, orgs)).catch(() => undefined);
    }
    await pool.end();
  });

  it("names the borrower and the property, and marks the sample loans", async () => {
    const byId = new Map((await rows()).map((r) => [Number(r.ID), r]));
    expect(byId.size).toBe(4); // a sample loan is marked, not dropped
    expect(byId.get(ids.real)).toMatchObject({ Sample: "No", "Borrower First Name": "Dana", "Borrower Last Name": "Ruiz, Jr", "Property APN": "014-220-07", "Property Address": "12 Mesa Rd", "Current Balance": "18250.75" });
    expect(byId.get(ids.sample)).toMatchObject({ Sample: "Yes", "Borrower First Name": "Sam", "Property APN": "SAMPLE-1" });
    expect(byId.get(ids.bare)).toMatchObject({ Sample: "No", "Borrower First Name": "", "Borrower Last Name": "", "Property APN": "", "Property Address": "" });
  });

  it("adds nothing when imported back into the account it came from", async () => {
    const before = await count(orgs[0]);
    const r = await svc.importNotesFromCSV(await rows(), orgs[0]);
    expect({ added: r.successCount, skipped: r.duplicatesSkipped, refused: r.errorCount }).toEqual({ added: 0, skipped: 4, refused: 0 });
    expect(await count(orgs[0])).toBe(before);
  });

  it("imports into another account with the names, both loans on the same terms, and no sample", async () => {
    const r = await svc.importNotesFromCSV(await rows(), orgs[1]);
    expect({ added: r.successCount, skipped: r.duplicatesSkipped }).toEqual({ added: 2, skipped: 0 });
    expect(r.errors.map((e) => e.error).sort()).toEqual([
      "Borrower name is required; add a Borrower Name column, or First Name and Last Name columns",
      "This is a sample loan, so it was not imported",
    ]);
    const landed = await rows(orgs[1]);
    expect(landed.map((l) => [l["Borrower First Name"], l["Borrower Last Name"], l["Interest Rate"]])).toEqual([["Dana", "Ruiz, Jr", "9.875"], ["Dana", "Ruiz, Jr", "9.875"]]);
  });

  // 2027-01-02: only the ID told a loan already here, and another account has other IDs.
  it("adds nothing when the same file is imported into that account again, and says which rows", async () => {
    const before = await count(orgs[1]);
    const r = await svc.importNotesFromCSV(await rows(), orgs[1]);
    expect({ added: r.successCount, skipped: r.duplicatesSkipped }).toEqual({ added: 0, skipped: 2 });
    expect(r.skipReasons).toEqual([{ reason: "A loan to this borrower for the same amount and start date is already in your notes", count: 2, rows: expect.any(Array) }]);
    expect(await count(orgs[1])).toBe(before);
  });

  it("a second loan typed above the exported one is added: the loan here answers for the row with its ID", async () => {
    const [mine] = (await rows()).filter((r) => Number(r.ID) === ids.real);
    const { ID: _none, ...typed } = mine;
    const terms = { "Original Principal": "41000" };
    const one = await svc.importNotesFromCSV([{ ...typed, ...terms }], orgs[1]);
    expect(one.successCount).toBe(1);
    const [kept] = (await rows(orgs[1])).filter((r) => Number(r["Original Principal"]) === 41000);
    const r = await svc.importNotesFromCSV([{ ...typed, ...terms }, kept], orgs[1]);
    expect({ added: r.successCount, skipped: r.skipReasons?.[0].rows }).toEqual({ added: 1, skipped: [3] });
  });

  it("reads the ID and Sample columns whatever the case of their headers", async () => {
    const lower = (await rows()).map(({ ID, Sample, ...rest }) => ({ ...rest, id: ID, sample: Sample }));
    const back = await svc.importNotesFromCSV(lower, orgs[0]);
    expect({ added: back.successCount, skipped: back.duplicatesSkipped }).toEqual({ added: 0, skipped: 4 });
    const sample = await svc.importNotesFromCSV(lower.filter((r) => r.sample === "Yes"), orgs[1]);
    expect(sample.errors.map((e) => e.error)).toEqual(["This is a sample loan, so it was not imported"]);
  });

  it("another system's loan that happens to share a number here is still imported", async () => {
    const [row] = (await rows()).filter((r) => Number(r.ID) === ids.real);
    const other = [{ ...row, "Original Principal": "20000.01" }, { ...row, "Start Date": ahead(-11).toISOString().slice(0, 10) }];
    const before = await count(orgs[0]);
    const r = await svc.importNotesFromCSV(other, orgs[0]);
    expect({ added: r.successCount, skipped: r.duplicatesSkipped, why: r.errors.map((e) => e.error) }).toEqual({ added: 2, skipped: 0, why: [] });
    expect(await count(orgs[0])).toBe(before + 2);
  });

  it("a loan deleted here can come back from the file", async () => {
    const { eq } = await import("drizzle-orm");
    const file = (await rows()).filter((r) => Number(r.ID) === ids.twin);
    await db.update(s.notes).set({ deletedAt: new Date() }).where(eq(s.notes.id, ids.twin));
    const r = await svc.importNotesFromCSV(file, orgs[0]);
    expect({ added: r.successCount, skipped: r.duplicatesSkipped }).toEqual({ added: 1, skipped: 0 });
    // 2027-01-02: it came back again, one more copy, each time the file was imported.
    const again = await svc.importNotesFromCSV(file, orgs[0]);
    expect({ added: again.successCount, skipped: again.duplicatesSkipped }).toEqual({ added: 0, skipped: 1 });
  });

  it("never names a person or a property of another account", async () => {
    const [lead] = await db.insert(s.leads).values({ organizationId: orgs[2], firstName: "Not", lastName: "Ours", type: "buyer", status: "active" } as never).returning();
    const [lot] = await db.insert(s.properties).values({ organizationId: orgs[2], apn: "999-NOT-OURS", county: "Mohave", state: "AZ", sizeAcres: "5" } as never).returning();
    // A row that points across accounts, however it came to be.
    await db.insert(s.notes).values({ organizationId: orgs[0], borrowerId: lead.id, propertyId: lot.id, originalPrincipal: "77", currentBalance: "77", interestRate: "0", termMonths: 1, monthlyPayment: "77", startDate: ahead(-1), firstPaymentDate: ahead(40), nextPaymentDate: ahead(40), status: "active", atrExemptionCode: "legacy" } as never);
    const text = await svc.exportNotesToCSV(orgs[0]);
    expect(text).toContain("77.00");
    expect(text).not.toMatch(/Ours|NOT-OURS/);
  });

  it("the Finance button records who took the names before it sends the file", async () => {
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    const { eq } = await import("drizzle-orm");
    const app = express();
    registerFinanceRoutes(app);
    const res = await request(app).get("/api/notes/export");
    expect(res.status).toBe(200);
    expect(res.text).toContain('Dana,"Ruiz, Jr",014-220-07,12 Mesa Rd');
    const taken = await db.select().from(s.purposeLedger).where(eq(s.purposeLedger.organizationId, orgs[0]));
    expect(taken.map((t) => [t.actorUserId, t.surface, t.purposeCode, t.metadata])).toEqual([[H.userId, "lead_contact_read", "account_review", { action: "notes_export" }]]);
  });
});
