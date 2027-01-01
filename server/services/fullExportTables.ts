/**
 * The full export's record tables beyond the ones with their own exporter:
 * rentals, tax certificates, custom fields, campaigns, tasks, emails, lead
 * activity (call notes), offers and offer letters, one CSV each.
 *
 * Every column goes out under its own name, except on tenants (below). A
 * column kept in integer cents is written in dollars without the "Cents", as
 * payments.csv writes money. Every read names the organization.
 */
import { and, asc, eq, getTableColumns, gt, sql } from "drizzle-orm";
import {
  campaigns,
  customFieldDefinitions,
  customFieldValues,
  inboxMessages,
  leadActivities,
  leadEmails,
  leaseAddendums,
  leaseTenants,
  offerLetters,
  offers,
  rentalLeases,
  rentalUnits,
  rentCharges,
  rentPaymentAllocations,
  rentPayments,
  securityDeposits,
  tasks,
  taxCertificates,
  tenants,
} from "@shared/schema";
import type { PgTable } from "drizzle-orm/pg-core";
import { db } from "../db";
import { escapeCSV } from "./importExport";
import { FilePacker, type PackedFile } from "./packedFile";

/** Rows read at a time from the tables that can be very large. Small, because one row can be a long email. */
const PAGE = 200;

/**
 * The most these files may take up together, compressed. The archive is put
 * together in memory and kept in one database row.
 */
const MAX_PACKED_BYTES = 100 * 1024 * 1024;

/** The organization's own id says nothing in its own archive; an operation key is a retry token. */
const INTERNAL = ["organizationId", "operationKey"];

/**
 * Tenants are the one table exported by a list of what goes OUT, so a new
 * sensitive column stays in until someone adds it. Left out on purpose, and
 * named in the archive's README: date of birth, ID digits and screening records.
 */
const TENANT_COLUMNS = [
  "id", "firstName", "lastName", "isEntity", "companyName", "email", "phone", "smsConsent", "smsConsentAt",
  "status", "sourceChannel", "notes", "createdAt", "updatedAt",
] as const satisfies ReadonlyArray<keyof typeof tenants.$inferSelect>;

interface ExportTable {
  /** The entity type a request names, the CSV's file name, and its line in the README. */
  entity: string;
  describe: string;
  columns: string[];
  /** The whole table, or, where that can be very large, the next PAGE rows after an id. */
  read?: (organizationId: number) => Promise<Array<Record<string, unknown>>>;
  readPage?: (organizationId: number, afterId: number) => Promise<Array<Record<string, unknown> & { id: number }>>;
}

const columnsOf = (table: PgTable): string[] => Object.keys(getTableColumns(table)).filter((c) => !INTERNAL.includes(c));

/** An email's HTML is mostly markup and many times its text, so it goes in only where there is no text. */
const htmlWithoutText = (t: typeof leadEmails | typeof inboxMessages) =>
  sql<string | null>`case when btrim(coalesce(${t.bodyText}, '')) = '' then ${t.bodyHtml} end`;

export const FULL_EXPORT_TABLES: readonly ExportTable[] = [
  {
    entity: "tenants",
    describe: "tenants, without date of birth, ID digits or screening records",
    columns: [...TENANT_COLUMNS],
    read: (org) => db.select().from(tenants).where(eq(tenants.organizationId, org)).orderBy(asc(tenants.id)),
  },
  {
    entity: "rental-units",
    describe: "rental units",
    columns: columnsOf(rentalUnits),
    read: (org) => db.select().from(rentalUnits).where(eq(rentalUnits.organizationId, org)).orderBy(asc(rentalUnits.id)),
  },
  {
    entity: "leases",
    describe: "leases and their terms",
    columns: columnsOf(rentalLeases),
    read: (org) => db.select().from(rentalLeases).where(eq(rentalLeases.organizationId, org)).orderBy(asc(rentalLeases.id)),
  },
  {
    entity: "lease-tenants",
    describe: "who is on each lease",
    columns: columnsOf(leaseTenants),
    read: (org) => db.select().from(leaseTenants).where(eq(leaseTenants.organizationId, org)).orderBy(asc(leaseTenants.id)),
  },
  {
    entity: "lease-addendums",
    describe: "lease addendums",
    columns: columnsOf(leaseAddendums),
    read: (org) => db.select().from(leaseAddendums).where(eq(leaseAddendums.organizationId, org)).orderBy(asc(leaseAddendums.id)),
  },
  {
    entity: "rent-charges",
    describe: "rent ledger: what was charged, paid and owed",
    columns: columnsOf(rentCharges),
    read: (org) => db.select().from(rentCharges).where(eq(rentCharges.organizationId, org)).orderBy(asc(rentCharges.dueDate), asc(rentCharges.id)),
  },
  {
    entity: "rent-payments",
    describe: "rent ledger: payments received",
    columns: columnsOf(rentPayments),
    read: (org) => db.select().from(rentPayments).where(eq(rentPayments.organizationId, org)).orderBy(asc(rentPayments.receivedAt), asc(rentPayments.id)),
  },
  {
    entity: "rent-payment-allocations",
    describe: "rent ledger: which charge each payment went to",
    columns: columnsOf(rentPaymentAllocations),
    read: (org) =>
      db.select().from(rentPaymentAllocations).where(eq(rentPaymentAllocations.organizationId, org)).orderBy(asc(rentPaymentAllocations.paymentId), asc(rentPaymentAllocations.sequence)),
  },
  {
    entity: "security-deposits",
    describe: "security deposits held and returned",
    columns: columnsOf(securityDeposits),
    read: (org) => db.select().from(securityDeposits).where(eq(securityDeposits.organizationId, org)).orderBy(asc(securityDeposits.id)),
  },
  {
    entity: "tax-certificates",
    describe: "tax lien certificates and tax deeds",
    columns: columnsOf(taxCertificates),
    read: (org) => db.select().from(taxCertificates).where(eq(taxCertificates.organizationId, org)).orderBy(asc(taxCertificates.saleDate), asc(taxCertificates.id)),
  },
  {
    entity: "custom-fields",
    describe: "the custom fields you defined",
    columns: columnsOf(customFieldDefinitions),
    read: (org) => db.select().from(customFieldDefinitions).where(eq(customFieldDefinitions.organizationId, org)).orderBy(asc(customFieldDefinitions.id)),
  },
  {
    entity: "custom-field-values",
    describe: "what each record holds in them",
    columns: ["entityType", "entityId", "fieldName", "fieldLabel", "value", "updatedAt"],
    // The values table has no organization column: scoped through its definition.
    read: (org) =>
      db
        .select({
          entityType: customFieldDefinitions.entityType,
          entityId: customFieldValues.entityId,
          fieldName: customFieldDefinitions.fieldName,
          fieldLabel: customFieldDefinitions.fieldLabel,
          value: customFieldValues.value,
          updatedAt: customFieldValues.updatedAt,
        })
        .from(customFieldValues)
        .innerJoin(customFieldDefinitions, eq(customFieldDefinitions.id, customFieldValues.definitionId))
        .where(eq(customFieldDefinitions.organizationId, org))
        .orderBy(asc(customFieldValues.id)),
  },
  {
    entity: "campaigns",
    describe: "campaigns, their content and results",
    columns: columnsOf(campaigns),
    read: (org) => db.select().from(campaigns).where(eq(campaigns.organizationId, org)).orderBy(asc(campaigns.id)),
  },
  {
    entity: "tasks",
    describe: "tasks",
    columns: columnsOf(tasks),
    read: (org) => db.select().from(tasks).where(eq(tasks.organizationId, org)).orderBy(asc(tasks.id)),
  },
  {
    entity: "lead-emails",
    describe: "emails on your leads: the replies they sent, and the emails you wrote to them in the app",
    columns: columnsOf(leadEmails),
    readPage: (org, afterId) =>
      db.select({ ...getTableColumns(leadEmails), bodyHtml: htmlWithoutText(leadEmails) }).from(leadEmails).where(and(eq(leadEmails.organizationId, org), gt(leadEmails.id, afterId))).orderBy(asc(leadEmails.id)).limit(PAGE),
  },
  {
    entity: "inbox-messages",
    describe: "emails received in your Inbox",
    columns: columnsOf(inboxMessages),
    readPage: (org, afterId) =>
      db.select({ ...getTableColumns(inboxMessages), bodyHtml: htmlWithoutText(inboxMessages) }).from(inboxMessages).where(and(eq(inboxMessages.organizationId, org), gt(inboxMessages.id, afterId))).orderBy(asc(inboxMessages.id)).limit(PAGE),
  },
  {
    entity: "lead-activities",
    describe: "what happened on each lead: call notes, texts, emails and changes, with the date",
    columns: columnsOf(leadActivities),
    readPage: (org, afterId) =>
      db.select().from(leadActivities).where(and(eq(leadActivities.organizationId, org), gt(leadActivities.id, afterId))).orderBy(asc(leadActivities.id)).limit(PAGE),
  },
  {
    entity: "offers",
    describe: "offers you drafted or sent, with the amounts and the answers",
    columns: columnsOf(offers),
    readPage: (org, afterId) =>
      db.select().from(offers).where(and(eq(offers.organizationId, org), gt(offers.id, afterId))).orderBy(asc(offers.id)).limit(PAGE),
  },
  {
    entity: "offer-letters",
    describe: "offer letters, with their wording",
    columns: columnsOf(offerLetters),
    readPage: (org, afterId) =>
      db.select().from(offerLetters).where(and(eq(offerLetters.organizationId, org), gt(offerLetters.id, afterId))).orderBy(asc(offerLetters.id)).limit(PAGE),
  },
];

const isCents = (column: string): boolean => /[a-z]Cents$/.test(column);

function cell(column: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (isCents(column) && typeof value === "number") return (value / 100).toFixed(2);
  return escapeCSV(typeof value === "object" ? JSON.stringify(value) : value);
}

const line = (table: ExportTable, row: Record<string, unknown>): string => table.columns.map((c) => cell(c, row[c])).join(",");

/** One table as a CSV, compressed as it is read; null once it takes more than `room`. */
async function packTable(table: ExportTable, organizationId: number, room: number): Promise<{ packed: PackedFile; rows: number } | null> {
  const packer = new FilePacker();
  let rows = 0;
  const add = async (page: Array<Record<string, unknown>>) => {
    rows += page.length;
    if (page.length > 0) await packer.add(`\n${page.map((r) => line(table, r)).join("\n")}`);
  };
  try {
    await packer.add(table.columns.map((c) => (isCents(c) ? c.replace(/Cents$/, "") : c)).join(","));
    if (table.read) await add(await table.read(organizationId));
    if (table.readPage) {
      for (let afterId = 0; packer.packedBytes <= room; ) {
        const page = await table.readPage(organizationId, afterId);
        await add(page);
        if (page.length < PAGE) break;
        afterId = page[page.length - 1].id;
      }
    }
    const packed = await packer.finish();
    return packed.deflated.length > room ? null : { packed, rows };
  } finally {
    packer.drop();
  }
}

/**
 * The tables asked for, as files for the archive. One that would take it past
 * `limit` is left out whole, never cut short, and a note with its name takes
 * its place, so the rest of the archive is still built.
 */
export async function packFullExportTables(organizationId: number, wanted: ReadonlySet<string>, limit = MAX_PACKED_BYTES) {
  const files: Array<{ name: string; packed: PackedFile } | { name: string; data: Buffer }> = [];
  const counts: Record<string, number> = {};
  const tooLarge: string[] = [];
  let room = limit;
  for (const table of FULL_EXPORT_TABLES) {
    if (!wanted.has(table.entity)) continue;
    const name = `${table.entity}.csv`;
    const made = await packTable(table, organizationId, room);
    if (!made) {
      tooLarge.push(name);
      files.push({
        name: `${table.entity}-NOT-INCLUDED.txt`,
        data: Buffer.from(`${name} (${table.describe}) would make this archive too large to build, so it isn't here. The other files are complete. Contact support for a copy of it.\n`, "utf8"),
      });
      continue;
    }
    room -= made.packed.deflated.length;
    files.push({ name, packed: made.packed });
    counts[table.entity.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] = made.rows;
  }
  return { files, counts, tooLarge };
}
