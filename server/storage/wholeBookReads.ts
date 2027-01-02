/**
 * Every row of an org's book, for exports and book-wide figures (DEFECT-0170).
 *
 * The export, backup-zip and data-portability paths read getLeads /
 * getProperties / getDeals / getNotes — the whole-org reads capped at
 * LIST_READ_CAP (5000), newest first. Past 5000 rows a customer's
 * "export everything" silently omitted their OLDEST records, the backup's
 * counts reported the truncated numbers as totals, and a date-filtered
 * export of old rows came back empty. An export that drops data is worse
 * than one that refuses, so this reads the whole set in keyset pages with
 * the SAME predicates as the capped getters, and REFUSES past a hard
 * ceiling rather than truncating.
 */
import { and, asc, eq, gt, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, notes, payments, properties } from "@shared/schema";
import { ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { realDeal, realNote, realPayment, realProperty } from "../services/onboarding/sampleFilters";
import { SAMPLE_APN_PREFIX } from "../services/onboarding/sampleMarkers";
import { liveNote } from "./liveNotes";

/**
 * `realOnly`: leave out the "Try with sample data" book (DEFECT-0137's
 * lineage — sample properties, and the deals/notes/payments hanging off
 * them). Exports keep everything the customer holds; a figure that claims
 * what the customer EARNED must not count a fixture (quality directive
 * 2026-09-29).
 */
export interface WholeBookOpts {
  realOnly?: boolean;
}

/** The page size readAllPages expects: a shorter page means the end. */
export const WHOLE_BOOK_PAGE = 1000;
const PAGE = WHOLE_BOOK_PAGE;
/** Far above any real book; a larger one is refused, never cut short. */
const EXPORT_ROW_CEILING = 250_000;

class ExportTooLargeError extends Error {
  /** 413: surfaced as-is by the error handler instead of a generic 500. */
  readonly statusCode = 413;
  constructor(kind: string) {
    super(`This ${kind} export exceeds ${EXPORT_ROW_CEILING.toLocaleString()} rows — contact support for a bulk export; nothing was truncated.`);
    this.name = "ExportTooLargeError";
  }
}

/**
 * Page any id-keyed read to the end, refusing past the ceiling. Exported
 * for exports that read tables beyond the five below (data portability).
 */
export async function readAllPages<T extends { id: number }>(
  kind: string,
  page: (afterId: number) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  let afterId = 0;
  for (;;) {
    const rows = await page(afterId);
    out.push(...rows);
    if (out.length > EXPORT_ROW_CEILING) throw new ExportTooLargeError(kind);
    if (rows.length < PAGE) return out;
    afterId = rows[rows.length - 1].id;
  }
}

export function readAllLeads(orgId: number) {
  return readAllPages("leads", (afterId) =>
    db.select().from(leads)
      .where(and(eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`, gt(leads.id, afterId)) as SQL)
      .orderBy(asc(leads.id))
      .limit(PAGE),
  );
}

export function readAllProperties(orgId: number, opts: WholeBookOpts = {}) {
  return readAllPages("properties", (afterId) =>
    db.select().from(properties)
      .where(and(eq(properties.organizationId, orgId), sql`${properties.status} != 'deleted'`, gt(properties.id, afterId), opts.realOnly ? realProperty() : undefined) as SQL)
      .orderBy(asc(properties.id))
      .limit(PAGE),
  );
}

export function readAllDeals(orgId: number, opts: WholeBookOpts = {}) {
  return readAllPages("deals", (afterId) =>
    db.select().from(deals)
      .where(
        and(
          eq(deals.organizationId, orgId),
          notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]),
          gt(deals.id, afterId),
          opts.realOnly ? realDeal() : undefined,
        ) as SQL,
      )
      .orderBy(asc(deals.id))
      .limit(PAGE),
  );
}

export function readAllNotes(orgId: number, opts: WholeBookOpts = {}) {
  return readAllPages("notes", (afterId) =>
    db.select().from(notes)
      .where(and(eq(notes.organizationId, orgId), gt(notes.id, afterId), opts.realOnly ? realNote() : undefined, liveNote()) as SQL)
      .orderBy(asc(notes.id))
      .limit(PAGE),
  );
}

/**
 * Who each note is with and what secures it, by note id: what a person reading
 * the exported file needs that the note row holds only as numbers. Sample notes
 * are told by their parcel, as `realNote()` tells them.
 */
export async function readNoteParties(orgId: number) {
  const rows = await readAllPages("notes", (afterId) =>
    db.select({ id: notes.id, apn: properties.apn, address: properties.address, borrowerFirstName: leads.firstName, borrowerLastName: leads.lastName })
      .from(notes)
      .leftJoin(leads, and(eq(leads.id, notes.borrowerId), eq(leads.organizationId, orgId), sql`${leads.deletedAt} IS NULL`))
      .leftJoin(properties, and(eq(properties.id, notes.propertyId), eq(properties.organizationId, orgId)))
      .where(and(eq(notes.organizationId, orgId), gt(notes.id, afterId), liveNote()) as SQL)
      .orderBy(asc(notes.id))
      .limit(PAGE),
  );
  return new Map(rows.map((r) => [r.id, { ...r, sample: r.apn?.startsWith(SAMPLE_APN_PREFIX) ?? false }]));
}

/**
 * Every payment on the org's book. getPayments(orgId) stops SILENTLY at
 * 5000 (newest first), so a servicer's lifetime "collected" and its
 * 12-month cash-flow chart were cut short with no signal.
 */
export function readAllPayments(orgId: number, opts: WholeBookOpts = {}) {
  return readAllPages("payments", (afterId) =>
    db.select().from(payments)
      .where(and(eq(payments.organizationId, orgId), gt(payments.id, afterId), opts.realOnly ? realPayment() : undefined) as SQL)
      .orderBy(asc(payments.id))
      .limit(PAGE),
  );
}

/**
 * One note's whole payment ledger, newest first (payment date, then id), in
 * the order getPayments(orgId, noteId) returns. That read stops SILENTLY at
 * 2000 rows and drops the OLDEST postings, so a dated statement of an early
 * period, the borrower's and servicer's note views and `/api/payments?noteId=`
 * would each answer from a cut ledger (DEFECT-0171). Refuses past the
 * ceiling, never truncates.
 */
export async function readNotePayments(orgId: number, noteId: number) {
  const rows = await readAllPages("payments", (afterId) =>
    db.select().from(payments)
      .where(and(eq(payments.organizationId, orgId), eq(payments.noteId, noteId), gt(payments.id, afterId)) as SQL)
      .orderBy(asc(payments.id))
      .limit(PAGE),
  );
  return rows.sort((a, b) => b.paymentDate.getTime() - a.paymentDate.getTime() || b.id - a.id);
}

/**
 * Every (non-deleted) property whose seller is one of these leads — the
 * lead→property relation, read whole rather than found in the newest 5000
 * properties (DEFECT-0171).
 */
export async function readPropertiesBySellerIds(orgId: number, sellerIds: number[]) {
  const ids = [...new Set(sellerIds)];
  if (ids.length === 0) return [];
  const out = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(
      ...(await readAllPages("properties", (afterId) =>
        db.select().from(properties)
          .where(
            and(
              eq(properties.organizationId, orgId),
              sql`${properties.status} != 'deleted'`,
              inArray(properties.sellerId, chunk),
              gt(properties.id, afterId),
            ) as SQL,
          )
          .orderBy(asc(properties.id))
          .limit(PAGE),
      )),
    );
  }
  return out;
}
