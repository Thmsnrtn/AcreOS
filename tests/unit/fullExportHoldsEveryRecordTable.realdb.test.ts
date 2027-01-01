/**
 * "Export everything" holds the rentals, tax certificates, custom fields,
 * campaigns and tasks, for this organization only (2026-12-21).
 *
 * The Settings copy promised everything an organization holds; the archive had
 * none of these. Builds the real ZIP on a real database holding two
 * organizations' rows, and opens it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("fullExportHoldsEveryRecordTable.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `fx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const MINE = `mine-${tag}`;
const THEIRS = `theirs-${tag}`;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let orgs: number[] = [];
let zip: JSZip;

/** One row in every exported table, each carrying `mark` in a text column. */
async function seed(organizationId: number, mark: string) {
  const one = async (table: unknown, values: Record<string, unknown>) =>
    ((await db.insert(table as never).values(values as never).returning()) as Array<{ id: never }>)[0].id;
  const o = { organizationId };
  const propertyId = await one(s.properties, { ...o, apn: mark, county: "Travis", state: "TX", sizeAcres: "1" });
  const leadId = await one(s.leads, { ...o, firstName: "Ada", lastName: mark, email: `ada@${mark}.test` });
  const tenantId = await one(s.tenants, {
    ...o, firstName: "Tess", lastName: mark, dateOfBirth: "1980-02-03", governmentIdLast4: "9876", screeningCreditScore: 612, screeningHasPriorEviction: true, screeningIncomeMonthlyCents: 432100,
  });
  await one(s.rentalUnits, { ...o, propertyId, label: mark, marketRentCents: 125050 });
  const leaseId = await one(s.rentalLeases, { ...o, propertyId, startDate: "2026-01-01", monthlyRentCents: 120050, state: "TX", notes: `${mark}, two\nlines` });
  await one(s.leaseTenants, { ...o, leaseId, tenantId });
  await one(s.leaseAddendums, { ...o, leaseId, kind: "pets", title: mark });
  const rentChargeId = await one(s.rentCharges, { ...o, leaseId, chargedForMonth: "2026-02-01", dueDate: "2026-02-01", amountCents: 120050, balanceCents: 5, notes: mark });
  const paymentId = await one(s.rentPayments, { ...o, leaseId, amountCents: 120045, receivedAt: "2026-02-02", notes: mark, operationKey: `op-${mark}` });
  await one(s.rentPaymentAllocations, {
    ...o, paymentId, rentChargeId, leaseId, sequence: 1, appliedToRentCents: 120045, appliedToLateFeeCents: 0, appliedCents: 120045, balanceBeforeCents: 120050, balanceAfterCents: 5, orderRule: mark,
  });
  await one(s.securityDeposits, { ...o, leaseId, tenantId, heldCents: 100000, dispositionLetterMarkdown: mark });
  await one(s.taxCertificates, { ...o, state: "FL", county: "Polk", apn: mark, saleType: "tax_lien", saleDate: "2026-05-01", purchaseAmountCents: 98765, redemptionDeadline: "2028-05-01" });
  const definitionId = await one(s.customFieldDefinitions, { ...o, entityType: "lead", fieldName: mark, fieldLabel: `=${mark}`, fieldType: "text" });
  await one(s.customFieldValues, { definitionId, entityId: 1, value: mark });
  await one(s.campaigns, { ...o, name: mark, type: "email", targetCriteria: { state: "TX" } });
  await one(s.tasks, { ...o, title: mark, createdBy: "u" });
  await one(s.leadEmails, { ...o, leadId, direction: "inbound", fromEmail: `ada@${mark}.test`, toEmail: "reply@example.test", subject: "Re: your land", bodyText: `Yes, "call me"\nafter five, ${mark}` });
  await one(s.inboxMessages, { ...o, leadId, senderEmail: `ada@${mark}.test`, recipientEmail: "reply@example.test", bodyText: mark });
  await one(s.leadActivities, { ...o, leadId, type: "note_added", description: `Called: wants 9k, ${mark}`, metadata: { outcome: "answered" } });
  await one(s.offers, { ...o, leadId, propertyId, status: "sent", cashOffer: "9000", termsOffer: "11000", interestRate: "9.875", sellerNotes: mark });
  await one(s.offerLetters, { ...o, leadId, propertyId, offerAmount: "9000", letterContent: `Dear Ada,\n${mark}` });
}

describe.runIf(realDbAvailable)("the full export", () => {
  let tables: typeof import("../../server/services/fullExportTables");
  const text = (name: string) => zip.file(name)!.async("string");
  const parsed = async (name: string) => (await import("../../server/services/importExport")).parseCSV(await text(name));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    tables = await import("../../server/services/fullExportTables");
    const { runExportJob } = await import("../../server/services/migrationJobs");
    for (const mark of [MINE, THEIRS]) {
      const [org] = await db.insert(s.organizations).values({ name: mark, slug: mark, ownerId: mark } as never).returning();
      orgs.push(org.id);
      await seed(org.id, mark);
    }
    const [job] = await db.insert(s.exportJobs)
      .values({ organizationId: orgs[0], userId: MINE, kind: "everything", status: "running", params: { includeAttachments: false } } as never).returning();
    await runExportJob(job);
    const [done] = await db.select().from(s.exportJobs).where(orm.eq(s.exportJobs.id, job.id));
    expect(done.status, done.errorMessage ?? "").toBe("completed");
    zip = await JSZip.loadAsync(done.archiveBytes!);
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgs.length) {
      const defs = db.select({ id: s.customFieldDefinitions.id }).from(s.customFieldDefinitions).where(orm.inArray(s.customFieldDefinitions.organizationId, orgs));
      await db.delete(s.customFieldValues).where(orm.inArray(s.customFieldValues.definitionId, defs)).catch(() => undefined);
      for (const t of [
        s.exportJobs, s.offerLetters, s.offers, s.leadActivities, s.inboxMessages, s.leadEmails, s.rentPaymentAllocations, s.rentPayments, s.rentCharges, s.securityDeposits, s.leaseAddendums, s.leaseTenants, s.rentalLeases, s.rentalUnits, s.tenants,
        s.taxCertificates, s.customFieldDefinitions, s.campaigns, s.tasks, s.activityLog, s.leads, s.properties,
      ]) await db.delete(t).where(orm.inArray(t.organizationId, orgs)).catch(() => undefined);
      await db.delete(s.organizations).where(orm.inArray(s.organizations.id, orgs)).catch(() => undefined);
    }
    await pool.end();
  });

  it("holds one CSV per table, with this organization's row and nobody else's", async () => {
    expect(tables.FULL_EXPORT_TABLES.map((t) => t.entity)).toEqual([
      "tenants", "rental-units", "leases", "lease-tenants", "lease-addendums", "rent-charges", "rent-payments", "rent-payment-allocations",
      "security-deposits", "tax-certificates", "custom-fields", "custom-field-values", "campaigns", "tasks",
      "lead-emails", "inbox-messages", "lead-activities", "offers", "offer-letters",
    ]);
    const counts = JSON.parse(await text("schema.json")).counts;
    for (const { entity } of tables.FULL_EXPORT_TABLES) {
      const rows = await parsed(`${entity}.csv`);
      expect(rows, entity).toHaveLength(1);
      const csv = await text(`${entity}.csv`);
      expect(csv, entity).not.toContain(THEIRS);
      if (entity !== "lease-tenants") expect(csv, entity).toContain(MINE);
      expect(counts[entity.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())], entity).toBe(1);
    }
  });

  // 2027-01-01: "email/SMS history" held the texts alone, and nothing said so.
  it("holds the emails, call notes, offers and offer letters as they were written", async () => {
    expect((await parsed("lead-emails.csv"))[0]).toMatchObject({ direction: "inbound", subject: "Re: your land", bodyText: `Yes, "call me"\nafter five, ${MINE}` });
    expect((await parsed("lead-activities.csv"))[0]).toMatchObject({ type: "note_added", description: `Called: wants 9k, ${MINE}`, metadata: '{"outcome":"answered"}' });
    expect((await parsed("offers.csv"))[0]).toMatchObject({ status: "sent", cashOffer: "9000", termsOffer: "11000", interestRate: "9.875" });
    expect((await parsed("offer-letters.csv"))[0]).toMatchObject({ offerAmount: "9000", letterContent: `Dear Ada,\n${MINE}` });
  });

  // 2027-01-01: these tables are read a page at a time and compressed as they
  // are read, so this opens the packed file instead of counting the rows read.
  it("reads them to the end, whichever side of a page that falls, and only this organization's", async () => {
    const { buildZipArchive } = await import("../../server/services/migrationJobs");
    const activities = async (org: number) => {
      const { files, counts, tooLarge } = await tables.packFullExportTables(org, new Set(["lead-activities"]));
      expect(tooLarge).toEqual([]);
      const csv = await (await JSZip.loadAsync(await buildZipArchive(files), { checkCRC32: true })).file("lead-activities.csv")!.async("string");
      return { counts, rows: (await import("../../server/services/importExport")).parseCSV(csv) };
    };
    const [org] = await db.insert(s.organizations).values({ name: `many-${tag}`, slug: `many-${tag}`, ownerId: `many-${tag}` } as never).returning();
    orgs.push(org.id);
    const [lead] = await db.insert(s.leads).values({ organizationId: org.id, firstName: "Bo", lastName: "Many" } as never).returning();
    const note = (i: number) => ({ organizationId: org.id, leadId: lead.id, type: "note_added", description: `n${i} é` });
    await db.insert(s.leadActivities).values(Array.from({ length: 400 }, (_, i) => note(i)));
    for (const total of [400, 1005]) {
      if (total > 400) await db.insert(s.leadActivities).values(Array.from({ length: total - 400 }, (_, i) => note(400 + i)));
      const { rows, counts } = await activities(org.id);
      expect(rows.map((r) => r.description)).toEqual(Array.from({ length: total }, (_, i) => `n${i} é`));
      expect(counts).toEqual({ leadActivities: total });
    }
  });

  // A large inbox was read into memory whole, HTML and all.
  it("an email's HTML goes in only where it has no text", async () => {
    const [org] = await db.insert(s.organizations).values({ name: `html-${tag}`, slug: `html-${tag}`, ownerId: `html-${tag}` } as never).returning();
    orgs.push(org.id);
    const mail = { organizationId: org.id, senderEmail: "a@x.test", recipientEmail: "b@x.test" };
    await db.insert(s.inboxMessages).values([
      { ...mail, bodyText: "hello", bodyHtml: "<p>hello</p>" }, { ...mail, bodyText: " ", bodyHtml: "<p>only here</p>" }, { ...mail, bodyHtml: "<p>nor here</p>" },
    ]);
    const table = tables.FULL_EXPORT_TABLES.find((t) => t.entity === "inbox-messages")!;
    expect((await table.readPage!(org.id, 0)).map((m) => m.bodyHtml)).toEqual([null, "<p>only here</p>", "<p>nor here</p>"]);
  });

  it("a file too large to build is left out whole, with a note in its place, and the rest is complete", async () => {
    const [org] = await db.insert(s.organizations).values({ name: `big-${tag}`, slug: `big-${tag}`, ownerId: `big-${tag}` } as never).returning();
    orgs.push(org.id);
    const { randomBytes } = await import("node:crypto");
    const mail = () => ({ organizationId: org.id, senderEmail: "a@x.test", recipientEmail: "b@x.test", bodyText: randomBytes(600).toString("base64") });
    await db.insert(s.inboxMessages).values(Array.from({ length: 450 }, mail)); // over two pages that hardly compress
    await db.insert(s.tasks).values({ organizationId: org.id, title: "Call Ada", createdBy: "u" } as never);
    const inbox = tables.FULL_EXPORT_TABLES.find((t) => t.entity === "inbox-messages")!;
    const read = vi.spyOn(inbox as { readPage: NonNullable<typeof inbox.readPage> }, "readPage");
    const all = new Set(tables.FULL_EXPORT_TABLES.map((t) => t.entity));
    const { files, counts, tooLarge } = await tables.packFullExportTables(org.id, all, 60_000);
    expect(tooLarge).toEqual(["inbox-messages.csv"]);
    expect(read.mock.calls.length, "it stops reading once it is over").toBe(1);
    read.mockRestore();
    const names = files.map((f) => f.name);
    expect(names).toContain("inbox-messages-NOT-INCLUDED.txt");
    expect(names).not.toContain("inbox-messages.csv");
    expect(names).toContain("offer-letters.csv"); // after it in the list
    expect(counts).toMatchObject({ tasks: 1, offerLetters: 0 });
    expect(counts).not.toHaveProperty("inboxMessages");
    // The room is shared: what one file takes, the next can't have.
    const sizes = new Map(files.flatMap((f) => ("packed" in f ? [[f.name, f.packed.deflated.length] as const] : [])));
    const two = new Set(["campaigns", "tasks"]);
    const room = sizes.get("campaigns.csv")! + sizes.get("tasks.csv")!;
    expect((await tables.packFullExportTables(org.id, two, room)).tooLarge).toEqual([]);
    expect((await tables.packFullExportTables(org.id, two, room - 1)).tooLarge).toEqual(["tasks.csv"]);
  });

  it("the README says what the archive leaves out, and that emails are not in the texts file", async () => {
    const readme = await text("README.md");
    expect(readme).toMatch(/communications\.csv`\s+— texts and imported messages/);
    for (const left of ["conversations with Pax", "sequence email that went to each person", "call transcripts", "postal mail history", "rehab budgets", "buyers"]) {
      expect(readme.replace(/\s+/g, " "), left).toContain(left);
    }
    expect(readme.replace(/\s+/g, " ")).toContain("A lead you deleted isn't in `leads.csv`. Their texts, emails, call notes, offers and offer letters are still in those files.");
    expect(JSON.parse(await text("schema.json")).notIncluded).toEqual([]);
  });

  it("writes money in dollars and never runs a formula", async () => {
    expect((await parsed("rent-charges.csv"))[0]).toMatchObject({ amount: "1200.50", balance: "0.05" });
    expect((await parsed("tax-certificates.csv"))[0]).toMatchObject({ purchaseAmount: "987.65" });
    expect(await text("custom-fields.csv")).not.toMatch(/(^|,)"?=/m);
  });

  it("leaves out identity numbers, screening records and internal keys, and says so", async () => {
    const [tenant] = await parsed("tenants.csv");
    for (const c of ["dateOfBirth", "governmentIdLast4", "screeningCreditScore", "screeningHasPriorEviction", "screeningHasCriminalRecord", "screeningIncomeMonthly", "screeningCriteriaMet", "organizationId"]) expect(Object.keys(tenant), c).not.toContain(c);
    // Every cell but the ones that are random here: an id or a timestamp can hold
    // "612" or "4321" by chance, which failed CI with nothing leaked (2026-12-24).
    const random = ["id", "lastName", "createdAt", "updatedAt"];
    const cells = Object.entries(tenant).filter(([column]) => !random.includes(column));
    expect(cells.length).toBe(Object.keys(tenant).length - random.length);
    expect(cells.map(([, value]) => value).join("\n")).not.toMatch(/1980-02-03|9876|612|4321/);
    expect(await text("rent-payments.csv")).not.toContain(`op-${MINE}`);
    expect(await text("README.md")).toMatch(/Not in this archive: tenants' dates of birth, ID digits and\s+screening records/);
  });

  it("the README names every file in the archive", async () => {
    const readme = await text("README.md");
    for (const name of Object.keys(zip.files).filter((n) => n !== "README.md")) expect(readme, name).toContain(`\`${name}\``);
  });

  it("still re-imports: the archive's leads and properties go into another organization as they are", async () => {
    const { importLeads, importProperties } = await import("../../server/services/importExport");
    expect(await importLeads(await parsed("leads.csv"), orgs[1])).toMatchObject({ successCount: 1, errorCount: 0 });
    expect(await importProperties(await parsed("properties.csv"), orgs[1])).toMatchObject({ successCount: 1, errorCount: 0 });
  });
});
