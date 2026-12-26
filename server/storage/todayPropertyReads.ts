/**
 * Today's property reads, over the WHOLE property book (DEFECT-0171).
 *
 * Today loaded getProperties(), the 5000-row capped list, NEWEST first, and
 * used it three ways:
 * - the "Review listing" suggestions: the two listed properties untouched
 *   longest. Past 5000 properties the oldest were never seen, and the oldest
 *   are exactly the listings sitting longest, so the card named fresher ones;
 * - the brief's "Since the {address} deal" prefix: the property of the org's
 *   FIRST close, which is usually an old property, so past 5000 the prefix
 *   silently disappeared;
 * - whether the org has any property at all.
 *
 * Each is now one org-scoped query with the capped list's own row predicate
 * (not soft-deleted: status != 'deleted'). Today no longer loads a property
 * book per request.
 */
import { and, asc, desc, eq, isNotNull, ne, type SQL } from "drizzle-orm";
import { db } from "../db";
import { acquiredNotes, properties, rentalLeases, taxCertificates, type Property } from "@shared/schema";

/** The capped list's row predicate: this org's properties, soft-deleted excluded. */
function liveInOrg(orgId: number): SQL {
  return and(eq(properties.organizationId, orgId), ne(properties.status, "deleted")) as SQL;
}

/**
 * The `limit` listed properties untouched longest (oldest `updatedAt`
 * first). Ties break the way the capped list's newest-first order made the
 * stable JS sort break them: newer `createdAt` first, then higher id.
 */
export async function staleListedProperties(orgId: number, limit: number): Promise<Property[]> {
  return db
    .select()
    .from(properties)
    .where(and(liveInOrg(orgId), eq(properties.status, "listed"), isNotNull(properties.updatedAt)) as SQL)
    .orderBy(asc(properties.updatedAt), desc(properties.createdAt), desc(properties.id))
    .limit(limit);
}

/** One live property of this org by id (the capped list's predicate), or undefined. */
export async function livePropertyById(orgId: number, id: number): Promise<Property | undefined> {
  const [row] = await db
    .select()
    .from(properties)
    .where(and(liveInOrg(orgId), eq(properties.id, id)) as SQL)
    .limit(1);
  return row;
}

/** Whether the org has at least one live property. */
export async function orgHasLiveProperty(orgId: number): Promise<boolean> {
  const rows = await db.select({ id: properties.id }).from(properties).where(liveInOrg(orgId)).limit(1);
  return rows.length > 0;
}

/**
 * Whether the org holds a note it bought, a tax certificate or a lease. Such a
 * book needs no lead, property or deal, so Today must not take its owner for a
 * new customer. None of the three tables has a deleted state.
 */
export async function orgHoldsNotesCertificatesOrLeases(orgId: number): Promise<boolean> {
  const found = await Promise.all([
    db.select({ id: acquiredNotes.id }).from(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId)).limit(1),
    db.select({ id: taxCertificates.id }).from(taxCertificates).where(eq(taxCertificates.organizationId, orgId)).limit(1),
    db.select({ id: rentalLeases.id }).from(rentalLeases).where(eq(rentalLeases.organizationId, orgId)).limit(1),
  ]);
  return found.some((rows) => rows.length > 0);
}
