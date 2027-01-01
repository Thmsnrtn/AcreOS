/**
 * The full export's record tables beyond the ones with their own exporter:
 * rentals, tax certificates, custom fields, campaigns, tasks, emails, lead
 * activity (call notes), offers and offer letters, one CSV each.
 *
 * Every column goes out under its own name, except on tenants (below). A
 * column kept in integer cents is written in dollars without the "Cents", as
 * payments.csv writes money. Every read names the organization.
 */
import { and, asc, eq, getTableColumns, gt } from "drizzle-orm";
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
import { readAllPages, WHOLE_BOOK_PAGE } from "../storage/wholeBookReads";
import { escapeCSV } from "./importExport";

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
  read: (organizationId: number) => Promise<Array<Record<string, unknown>>>;
}

const columnsOf = (table: PgTable): string[] => Object.keys(getTableColumns(table)).filter((c) => !INTERNAL.includes(c));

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
    read: (org) =>
      readAllPages("lead emails", (afterId) =>
        db.select().from(leadEmails).where(and(eq(leadEmails.organizationId, org), gt(leadEmails.id, afterId))).orderBy(asc(leadEmails.id)).limit(WHOLE_BOOK_PAGE)),
  },
  {
    entity: "inbox-messages",
    describe: "emails received in your Inbox",
    columns: columnsOf(inboxMessages),
    read: (org) =>
      readAllPages("inbox messages", (afterId) =>
        db.select().from(inboxMessages).where(and(eq(inboxMessages.organizationId, org), gt(inboxMessages.id, afterId))).orderBy(asc(inboxMessages.id)).limit(WHOLE_BOOK_PAGE)),
  },
  {
    entity: "lead-activities",
    describe: "what happened on each lead: call notes, texts, emails and changes, with the date",
    columns: columnsOf(leadActivities),
    read: (org) =>
      readAllPages("lead activities", (afterId) =>
        db.select().from(leadActivities).where(and(eq(leadActivities.organizationId, org), gt(leadActivities.id, afterId))).orderBy(asc(leadActivities.id)).limit(WHOLE_BOOK_PAGE)),
  },
  {
    entity: "offers",
    describe: "offers you drafted or sent, with the amounts and the answers",
    columns: columnsOf(offers),
    read: (org) =>
      readAllPages("offers", (afterId) =>
        db.select().from(offers).where(and(eq(offers.organizationId, org), gt(offers.id, afterId))).orderBy(asc(offers.id)).limit(WHOLE_BOOK_PAGE)),
  },
  {
    entity: "offer-letters",
    describe: "offer letters, with their wording",
    columns: columnsOf(offerLetters),
    read: (org) =>
      readAllPages("offer letters", (afterId) =>
        db.select().from(offerLetters).where(and(eq(offerLetters.organizationId, org), gt(offerLetters.id, afterId))).orderBy(asc(offerLetters.id)).limit(WHOLE_BOOK_PAGE)),
  },
];

const isCents = (column: string): boolean => /[a-z]Cents$/.test(column);

function cell(column: string, value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  if (isCents(column) && typeof value === "number") return (value / 100).toFixed(2);
  return escapeCSV(typeof value === "object" ? JSON.stringify(value) : value);
}

export async function fullExportTableCsv(table: ExportTable, organizationId: number): Promise<{ csv: string; rows: number }> {
  const rows = await table.read(organizationId);
  const header = table.columns.map((c) => (isCents(c) ? c.replace(/Cents$/, "") : c)).join(",");
  return { csv: [header, ...rows.map((r) => table.columns.map((c) => cell(c, r[c])).join(","))].join("\n"), rows: rows.length };
}
