/**
 * The sample book, read WHOLE (DEFECT-0171).
 *
 * The onboarding sample seeder found its own rows by filtering the capped
 * lists — getLeads / getProperties / getDeals / getNotes, the NEWEST 5000 of
 * each. Sample rows are created at onboarding, so they are the OLDEST rows an
 * org has: past the cap they are exactly the ones the list drops. Then
 *  - "clear sample data" found none of them and left them in the book;
 *  - "load sample data" saw no sample rows and seeded a second full set;
 *  - the resume path matched fixtures against the capped list and duplicated
 *    the rows it could not see.
 *
 * Each read returns what the seeder's filter over the capped list returned,
 * without the cap: the same row predicate as the capped getter, and the
 * seeder's own markers (passed in, so this module does not import the seeder).
 */
import { and, eq, inArray, isNull, like, notInArray } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, notes, properties, type Deal, type Note } from "@shared/schema";
import { ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";

/** The org's live leads carrying the seeder's source marker. */
export async function sampleLeadsInBook(orgId: number, leadSource: string): Promise<Array<{ id: number; email: string | null }>> {
  return db
    .select({ id: leads.id, email: leads.email })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), eq(leads.source, leadSource)));
}

/** The org's properties (not marked deleted) whose APN carries the seeder's prefix. */
export async function samplePropertiesInBook(orgId: number, apnPrefix: string): Promise<Array<{ id: number; apn: string }>> {
  return db
    .select({ id: properties.id, apn: properties.apn })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), notInArray(properties.status, ["deleted"]), like(properties.apn, `${apnPrefix}%`)));
}

/** The org's listed deals (administrative statuses excluded, as getDeals does) on these parcels. */
export async function dealsOnParcels(orgId: number, propertyIds: number[]): Promise<Deal[]> {
  if (propertyIds.length === 0) return [];
  return db
    .select()
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, orgId),
        notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]),
        inArray(deals.propertyId, propertyIds),
      ),
    );
}

/** The org's notes on these parcels. */
export async function notesOnParcels(orgId: number, propertyIds: number[]): Promise<Note[]> {
  if (propertyIds.length === 0) return [];
  return db
    .select()
    .from(notes)
    .where(and(eq(notes.organizationId, orgId), inArray(notes.propertyId, propertyIds)));
}

/** Which of these deal ids are still listed (administrative statuses excluded, as getDeals does). */
export async function listedDealIds(orgId: number, dealIds: number[]): Promise<Set<number>> {
  if (dealIds.length === 0) return new Set();
  const rows = await db
    .select({ id: deals.id })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, orgId),
        notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES]),
        inArray(deals.id, dealIds),
      ),
    );
  return new Set(rows.map((r) => r.id));
}
