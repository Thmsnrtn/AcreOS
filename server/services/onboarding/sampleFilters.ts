/**
 * "Not the sample book" predicates (DEFECT-0137).
 *
 * "Try with sample data" seeds leads, properties, deals and notes that are
 * marked (onboarding/sampleSeeder.ts): leads carry source "sample_data" (the
 * older enhancements seeder used "sample"), properties an APN starting
 * "SAMPLE-", and deals and notes hang off those properties. Anything that
 * measures what the CUSTOMER did — the getting-started checklist, milestone
 * celebrations — must exclude them, or one click reads as a customer's first
 * lead, first deal and first closed deal.
 */
import { sql, type SQL } from "drizzle-orm";
import { deals, leads, noteOriginationRecords, notes, offers, payments, properties, rentalLeases, rentPayments, scenarios, taxCertificates } from "@shared/schema";
// From the leaf, never from sampleSeeder: the seeder is in an import cycle
// with this file (via storage), and a top-level read across that cycle
// once built `LIKE 'undefined%'` (sampleMarkers.ts).
import { SAMPLE_APN_LIKE, SAMPLE_LEAD_SOURCE, SAMPLE_SEEDER_RECORDED_BY } from "./sampleMarkers";

export const realLead = (): SQL =>
  sql`coalesce(${leads.source}, '') NOT IN (${SAMPLE_LEAD_SOURCE}, 'sample')`;

export const realProperty = (): SQL =>
  sql`coalesce(${properties.apn}, '') NOT LIKE ${SAMPLE_APN_LIKE}`;

export const realDeal = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${deals.propertyId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/** An offer on neither a sample parcel nor a sample lead. */
export const realOffer = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${offers.propertyId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE}) AND NOT EXISTS (SELECT 1 FROM ${leads} WHERE ${leads.id} = ${offers.leadId} AND coalesce(${leads.source}, '') IN (${SAMPLE_LEAD_SOURCE}, 'sample'))`;

export const realNote = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${notes.propertyId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/** A payment on a real note (sample payments hang off sample notes). */
export const realPayment = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${notes} JOIN ${properties} ON ${properties.id} = ${notes.propertyId} WHERE ${notes.id} = ${payments.noteId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/**
 * An origination record a real activation wrote. A sample note's records carry
 * the seeder's `recorded_by`; they cannot be recognised through the parcel once
 * the clear path has deleted the note (`note_id` goes NULL), so the marker on
 * the record itself is the only thing left to read. Used by the seller-finance
 * counter's deleted-note population — without it, seeding and clearing sample
 * data would count toward the customer's own origination thresholds.
 */
export const realActivationRecord = (): SQL =>
  sql`${noteOriginationRecords.recordedBy} <> ${SAMPLE_SEEDER_RECORDED_BY}`;

/**
 * The rental sample rows (buy-and-hold: lease, rent charges, rent payments)
 * hang off a sample parcel exactly as deals and notes do — through the lease's
 * `property_id`. A lease on a `SAMPLE-` parcel is a demonstration lease: the
 * nightly rent cycle and the lease-expiry scan must not generate charges for it,
 * publish "rent is late" for it, or count its payments as earned revenue.
 */
export const realLease = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${rentalLeases.propertyId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/** A rent payment on a real lease (sample payments hang off sample leases). */
export const realRentPayment = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${rentalLeases} JOIN ${properties} ON ${properties.id} = ${rentalLeases.propertyId} WHERE ${rentalLeases.id} = ${rentPayments.leaseId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/**
 * The tax persona's sample rows (certificates, sale lots, quiet-title cases)
 * carry the same marker as sample parcels: an APN starting "SAMPLE-". The only
 * production reader that ACTS on certificates is the nightly redemption-clock
 * job, and it must exclude them, or the demo workspace raises real deadline
 * alerts about a certificate nobody bought. (Lots and cases are only listed on
 * their own screens; nothing counts them, so no predicate exists for them —
 * add one with its first counting caller, not before.)
 */
export const realTaxCertificate = (): SQL =>
  sql`coalesce(${taxCertificates.apn}, '') NOT LIKE ${SAMPLE_APN_LIKE}`;

/**
 * The org's sample-parcel ids — the JS-side companion of `realDeal` /
 * `realNote`, for a surface that has already read the whole book for other
 * reasons (Today's task cards must keep showing a demo workspace's items) and
 * filters only its MONEY figures (DEFECT-0229). Same rule: a deal or note on a
 * `SAMPLE-` parcel is sample lineage.
 */
export async function samplePropertyIds(orgId: number): Promise<Set<number>> {
  const { db } = await import("../../db");
  const rows = await db
    .select({ id: properties.id })
    .from(properties)
    .where(sql`${properties.organizationId} = ${orgId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE}`);
  return new Set(rows.map((r) => r.id));
}

/**
 * True when a deal or note hangs off one of `sampleParcels` — the JS form of
 * `realNote` / `realDeal`'s NOT EXISTS, negated. A row with no parcel is real.
 */
export function onSampleParcel(row: { propertyId?: number | null }, sampleParcels: ReadonlySet<number>): boolean {
  return row.propertyId != null && sampleParcels.has(row.propertyId);
}

/**
 * The rows, each with `isSample` set by the canonical rule above — for a LIST
 * that keeps the "Try with sample data" rows and labels them (founder ruling
 * 2026-12-20, item 6: samples stay in lists "where they are labeled"). One
 * read of the org's sample parcels, however many rows.
 */
export async function withSampleFlag<T extends { propertyId?: number | null }>(
  orgId: number,
  rows: T[],
): Promise<Array<T & { isSample: boolean }>> {
  const sampleParcels = await samplePropertyIds(orgId);
  return rows.map((r) => ({ ...r, isSample: onSampleParcel(r, sampleParcels) }));
}

/** A lease on a real (non-sample) property — sample leases hang off `SAMPLE-` parcels. */
export const realRentalLease = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${rentalLeases.propertyId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;

/** A scenario whose subject is not a sample property (property-subject scenarios only). */
export const realPropertyScenario = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${scenarios.subjectId} AND ${properties.apn} LIKE ${SAMPLE_APN_LIKE})`;
