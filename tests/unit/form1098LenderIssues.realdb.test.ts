/**
 * Borrower portal hunt 2026-12-21, findings 3 and 6, on a real database and
 * through the real routes: the lender's Form 1098 list, the borrower's tax id,
 * issuing, and the borrower's copy.
 *
 * Before, no screen could record a borrower's tax id, so no form could ever be
 * produced; the portal offered one to every borrower all the same. And the form
 * behind it left out interest paid before an import, called raw land the
 * borrower's home address, and was issued for a year still running.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("form1098LenderIssues");
process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const YEAR = 2025;
const TIN = "412-88-7635";

interface Line {
  noteRef: string; loanId: string; borrowerName: string; status: string; missing: string[]; missingCodes: string[];
  borrowerTaxIdMasked: string | null; box1Cents: number | null; box2Cents: number | null; issuedAt: string | null; changedSinceIssued: boolean;
}

describeReal("Form 1098, from the lender's list to the borrower's copy (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let d: typeof import("drizzle-orm");
  let app: express.Express;
  let orgId = 0;
  let otherOrgId = 0;
  let borrowerId = 0;
  let parcelId = 0;
  let actingOrg = 0;
  let role = "owner";

  const makeOrg = async (tag: string) => {
    const { encrypt } = await import("../../server/services/fieldEncryption");
    const [org] = await db.insert(schema.organizations).values({
      name: `F1098 ${tag} ${suffix}`, slug: `f1098-${tag}-${suffix}`, ownerId: `f1098-${tag}-${suffix}`,
      legalEntityName: "Mesa Land LLC", ein: encrypt("88-1234567"), taxIdType: "EIN", timezone: "America/Chicago",
      taxAddress: { line1: "900 Congress Ave", city: "Austin", state: "TX", zip: "78701" },
    }).returning();
    return org.id;
  };
  const makeBorrower = async (firstName: string) =>
    (await db.insert(schema.leads).values({
      organizationId: orgId, firstName, lastName: "Ruiz", email: `${firstName}-${suffix}@example.test`.toLowerCase(),
      address: "12 Elm St", city: "Bastrop", state: "TX", zip: "78602",
    }).returning())[0].id;
  const makeNote = async (over: Partial<typeof schema.notes.$inferInsert> = {}) =>
    (await db.insert(schema.notes).values({
      organizationId: orgId, borrowerId, propertyId: parcelId, originalPrincipal: "100000.00", currentBalance: "100000.00",
      interestRate: "10", termMonths: 120, monthlyPayment: "1321.51", status: "active", atrExemptionCode: "legacy",
      startDate: new Date("2025-02-01T00:00:00Z"), firstPaymentDate: new Date("2025-03-01T00:00:00Z"),
      nextPaymentDate: new Date("2025-03-01T00:00:00Z"), accessToken: `f1098-${suffix}-${Math.random().toString(36).slice(2)}`,
      createdAt: new Date("2025-02-01T00:00:00Z"), ...over,
    }).returning())[0];
  /** One recorded payment, taken off the balance as the posting rule does. */
  const pay = async (noteId: number, day: string, principal: string, interest: string) => {
    await db.insert(schema.payments).values({
      organizationId: orgId, noteId, amount: (Number(principal) + Number(interest)).toFixed(2), principalAmount: principal,
      interestAmount: interest, paymentDate: new Date(`${day}T18:00:00Z`), dueDate: new Date(`${day}T00:00:00Z`), status: "completed",
    });
    await db.execute(d.sql`UPDATE notes SET current_balance = (current_balance::numeric - ${principal}::numeric)::text::numeric WHERE id = ${noteId}`);
  };

  const list = async (year = YEAR) => {
    const res = await request(app).post(`/api/accounting/1098-batch?taxYear=${year}`);
    return { res, line: (noteId: number) => (res.body.loans as Line[]).find((l) => l.noteRef === `NOTE-${noteId}`)! };
  };
  const issue = (noteRefs: string[], taxYear = YEAR) =>
    request(app).post("/api/accounting/1098-batch/issue").send({ taxYear, noteRefs });
  const signIn = async (note: { accessToken: string | null }, email: string) =>
    (await request(app).post("/api/borrower/verify").send({ accessToken: note.accessToken, email })).body as { sessionToken: string; form1098Years: number[] };
  const copy = (token: string, format = "") =>
    request(app).get(`/api/borrower/statements/generate?type=1098&year=${YEAR}${format}`).set("x-borrower-session", token);

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    orgId = await makeOrg("main");
    otherOrgId = await makeOrg("other");
    actingOrg = orgId;
    borrowerId = await makeBorrower("Ana");
    // Raw land: no street address, as most parcels in this book have none.
    parcelId = (await db.insert(schema.properties).values({
      organizationId: orgId, apn: "703-45-120", county: "Costilla", state: "CO", sizeAcres: "5",
    }).returning())[0].id;

    const { default: accounting } = await import("../../server/routes-accounting");
    const { registerBorrowerRoutes } = await import("../../server/routes-borrower");
    app = express();
    app.use(express.json());
    app.use("/api/accounting", (req, _res, next) => {
      Object.assign(req, { organization: { id: actingOrg }, organizationId: actingOrg, user: { id: "u1" }, permissionContext: { role } });
      next();
    }, accounting);
    registerBorrowerRoutes(app);
  }, 60_000);

  afterAll(async () => {
    if (!orgId) return;
    const { inArray, sql } = d;
    const orgs = [orgId, otherOrgId];
    await db.delete(schema.borrowerSessions).where(inArray(schema.borrowerSessions.organizationId, orgs));
    await db.delete(schema.payments).where(inArray(schema.payments.organizationId, orgs));
    await db.delete(schema.notes).where(inArray(schema.notes.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    // audit_log rows are hash-chained and cannot be deleted, so the org that
    // issued a form stays as an empty shell (as in offerCompliance.realdb).
    for (const id of orgs) {
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${id})`);
    }
  }, 60_000);

  it("names the missing tax id, takes it, stores it sealed, and answers with four digits", async () => {
    const note = await makeNote();
    await pay(note.id, "2025-03-01", "488.18", "833.33");
    await pay(note.id, "2025-12-31", "492.25", "829.26");
    const before = (await list()).line(note.id);
    expect(before).toMatchObject({ status: "missing", missingCodes: ["BORROWER_TIN_MISSING"], borrowerTaxIdMasked: null });

    const bad = await request(app).put("/api/accounting/1098-batch/borrower-tax-id").send({ noteId: note.id, taxId: "000-00-0000", taxIdType: "SSN" });
    expect(bad.status).toBe(422);
    const saved = await request(app).put("/api/accounting/1098-batch/borrower-tax-id").send({ noteId: note.id, taxId: TIN, taxIdType: "SSN" });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ borrowerTaxIdMasked: "•••-••-7635" });

    const [row] = await db.select().from(schema.leads).where(d.eq(schema.leads.id, borrowerId));
    expect(row.taxId).toMatch(/^enc:v1:/);
    const { decrypt } = await import("../../server/services/fieldEncryption");
    expect(decrypt(row.taxId!)).toBe(TIN);
    const trail = await db.select().from(schema.auditLog).where(d.eq(schema.auditLog.organizationId, orgId));
    expect(trail.some((t) => t.entityType === "borrower_tax_identity")).toBe(true);
    expect(JSON.stringify(trail)).not.toMatch(/7635|412-88/);

    const { res, line } = await list();
    const after = line(note.id);
    expect(after).toMatchObject({ status: "ready", borrowerTaxIdMasked: "•••-••-7635", box1Cents: 83_333 + 82_926, box2Cents: 10_000_000, issuedAt: null });
    expect(JSON.stringify(res.body.loans)).not.toContain(TIN);
    // The lender's own copy: a real PDF.
    const pdf = res.body.formPdfs.find((p: { noteRef: string }) => p.noteRef === after.noteRef);
    expect(Buffer.from(pdf.pdfBase64, "base64").subarray(0, 4).toString()).toBe("%PDF");
  });

  it("the borrower can download it only after the lender issues it, and it is that form", async () => {
    const note = await makeNote();
    await pay(note.id, "2025-03-01", "488.18", "833.33");
    const email = `ana-${suffix}@example.test`;
    const first = await signIn(note, email);
    expect(first.form1098Years).toEqual([]);
    const early = await copy(first.sessionToken);
    expect(early.status).toBe(422);
    expect(early.body.message).toContain("hasn't issued a Form 1098 for 2025");

    const issued = await issue([`NOTE-${note.id}`]);
    expect(issued.body).toEqual({ taxYear: YEAR, issued: [`NOTE-${note.id}`], alreadyIssued: [] });
    expect((await issue([`NOTE-${note.id}`])).body.alreadyIssued).toEqual([`NOTE-${note.id}`]);
    expect((await list()).line(note.id)).toMatchObject({ issuedAt: expect.any(String), changedSinceIssued: false });

    const session = await signIn(note, email);
    expect(session.form1098Years).toEqual([YEAR]);
    const form = await copy(session.sessionToken);
    expect(form.status).toBe(200);
    // Box 7 No and Box 8 the parcel: raw land is not the borrower's home.
    expect(form.body).toMatchObject({
      type: "1098", taxYear: YEAR, interestPaid: 833.33, principalBalance: 100_000,
      propertyIsBorrowerAddress: false, propertyDescription: "APN 703-45-120, Costilla County, CO",
    });
    expect(JSON.stringify(form.body)).not.toMatch(/7635|88-1234567/);
    const pdf = await copy(session.sessionToken, "&format=pdf");
    expect(pdf.headers["content-type"]).toContain("application/pdf");

    // The records move: neither the old figures nor the new are the issued form.
    await pay(note.id, "2025-04-01", "492.25", "829.26");
    const moved = await copy(session.sessionToken);
    expect(moved.status).toBe(422);
    expect(moved.body.message).toContain("have changed since they issued");
    expect((await list()).line(note.id)).toMatchObject({ status: "ready", changedSinceIssued: true });
    expect((await issue([`NOTE-${note.id}`])).body.issued).toEqual([`NOTE-${note.id}`]);
    expect((await copy(session.sessionToken)).body.interestPaid).toBe(1_662.59);
  });

  it("a loan imported part-way through the year is refused, and issuing it issues nothing", async () => {
    // $100,000 at 10%, six payments made before the import; one recorded since.
    const imported = await makeNote({ currentBalance: "97009.24", nextPaymentDate: new Date("2025-09-01T00:00:00Z"), createdAt: new Date("2025-08-20T00:00:00Z") });
    await pay(imported.id, "2025-09-01", "513.10", "808.41");
    const whole = await makeNote();
    await pay(whole.id, "2025-03-01", "488.18", "833.33");
    const { line } = await list();
    expect(line(imported.id)).toMatchObject({ status: "missing", missingCodes: ["LEDGER_COVERAGE_INCOMPLETE"], box1Cents: null });
    expect(line(imported.id).missing[0]).toContain("payments made before this loan was entered in Eighty Chains are not recorded here");

    const res = await issue([`NOTE-${whole.id}`, `NOTE-${imported.id}`]);
    expect(res.status).toBe(422);
    expect(res.body.message).toContain(`NOTE-${imported.id}`);
    expect((await list()).line(whole.id).issuedAt).toBeNull();
  });

  it("an imported interest-only loan is refused too: its balance cannot show what is missing", async () => {
    const note = await makeNote({ monthlyPayment: "833.33", nextPaymentDate: new Date("2025-10-01T00:00:00Z"), createdAt: new Date("2025-08-20T00:00:00Z") });
    await pay(note.id, "2025-09-01", "0.00", "833.33");
    expect((await list()).line(note.id)).toMatchObject({ status: "missing", missingCodes: ["LEDGER_COVERAGE_INCOMPLETE"] });
  });

  it("the same loan is whole the next year, because it was here before January 1", async () => {
    // Entered in 2024 already seasoned; its first recorded payment is in 2025.
    const note = await makeNote({
      currentBalance: "50000.00", startDate: new Date("2020-01-01T00:00:00Z"), firstPaymentDate: new Date("2020-02-01T00:00:00Z"),
      nextPaymentDate: new Date("2025-01-15T00:00:00Z"), createdAt: new Date("2024-11-01T00:00:00Z"),
    });
    await pay(note.id, "2025-01-15", "904.84", "416.67");
    await pay(note.id, "2025-02-15", "912.38", "409.13");
    expect((await list()).line(note.id)).toMatchObject({ status: "ready", box1Cents: 82_580, box2Cents: 5_000_000 });
  });

  it("entered later in the year: whole only when it holds every payment the note counts since January 1", async () => {
    const seasoned = { currentBalance: "50000.00", startDate: new Date("2020-01-01T00:00:00Z"), firstPaymentDate: new Date("2020-02-01T00:00:00Z"), createdAt: new Date("2025-03-20T00:00:00Z") };
    // January to March entered by hand after the import; April is next.
    const whole = await makeNote({ ...seasoned, nextPaymentDate: new Date("2025-04-01T00:00:00Z") });
    for (const m of ["01", "02", "03"]) await pay(whole.id, `2025-${m}-01`, "904.84", "416.67");
    // The same loan with a payment dated last year and January to March unrecorded.
    const partial = await makeNote({ ...seasoned, nextPaymentDate: new Date("2025-05-01T00:00:00Z") });
    await pay(partial.id, "2024-12-01", "904.84", "416.67");
    await pay(partial.id, "2025-04-01", "904.84", "716.67");
    const { line } = await list();
    expect(line(whole.id)).toMatchObject({ status: "ready", box1Cents: 125_001, box2Cents: 5_000_000 });
    expect(line(partial.id)).toMatchObject({ status: "missing", missingCodes: ["LEDGER_COVERAGE_INCOMPLETE"] });
  });

  it("no linked property is missing, never 'same as the borrower's address'", async () => {
    const note = await makeNote({ propertyId: null });
    await pay(note.id, "2025-03-01", "488.18", "833.33");
    expect((await list()).line(note.id)).toMatchObject({ status: "missing", missingCodes: ["PROPERTY_SECURING_MORTGAGE_UNKNOWN"] });
  });

  it("sample loans are not on the list, and a deleted loan that took interest is", async () => {
    const [sampleParcel] = await db.insert(schema.properties).values({ organizationId: orgId, apn: "SAMPLE-1", county: "Costilla", state: "CO", sizeAcres: "5" }).returning();
    const sample = await makeNote({ propertyId: sampleParcel.id });
    await pay(sample.id, "2025-03-01", "488.18", "833.33");
    const deleted = await makeNote({ deletedAt: new Date() });
    await pay(deleted.id, "2025-03-01", "488.18", "833.33");
    const { line } = await list();
    expect(line(sample.id)).toBeUndefined();
    expect(line(deleted.id).status).toBe("ready");
  });

  it("no form for a year that has not ended", async () => {
    const running = new Date().getFullYear();
    const { res } = await list(running);
    expect(res.status).toBe(422);
    expect(res.body.message).toContain(`${running} has not ended yet`);
    expect((await issue(["NOTE-1"], running)).status).toBe(422);
  });

  it("another organization cannot record on, list or issue this one's loans; a member cannot at all", async () => {
    const note = await makeNote();
    await pay(note.id, "2025-03-01", "488.18", "833.33");
    actingOrg = otherOrgId;
    try {
      expect((await request(app).put("/api/accounting/1098-batch/borrower-tax-id").send({ noteId: note.id, taxId: "412-88-0001", taxIdType: "SSN" })).status).toBe(404);
      expect((await list()).res.body.loans).toEqual([]);
      expect((await issue([`NOTE-${note.id}`])).status).toBe(422);
    } finally {
      actingOrg = orgId;
    }
    role = "member";
    try {
      expect((await list()).res.status).toBe(403);
      expect((await issue([`NOTE-${note.id}`])).status).toBe(403);
      expect((await request(app).put("/api/accounting/1098-batch/borrower-tax-id").send({ noteId: note.id, taxId: TIN, taxIdType: "SSN" })).status).toBe(403);
    } finally {
      role = "owner";
    }
  });

  it("a tax id sent through a lead edit is sealed too, and erasure clears it", async () => {
    const { storage } = await import("../../server/storage");
    const leadId = await makeBorrower("Bea");
    await storage.updateLead(leadId, { taxId: TIN, taxIdType: "SSN" }, orgId);
    const read = async () => (await db.select().from(schema.leads).where(d.eq(schema.leads.id, leadId)))[0];
    expect((await read()).taxId).toMatch(/^enc:v1:/);

    const { eraseDsarSubject } = await import("../../server/services/gdprService");
    await eraseDsarSubject({ kind: "lead", organizationId: orgId, leadId, email: "", isBorrower: false, noteIds: [] });
    expect(await read()).toMatchObject({ firstName: "[Deleted]", taxId: null, taxIdType: null });
  });
});
