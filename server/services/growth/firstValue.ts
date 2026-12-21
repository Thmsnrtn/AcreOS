/**
 * Has this org made its first object yet? The "done" reads behind Today's
 * first-value CTAs for the tax, buy-and-hold and wholesale audiences (the note
 * and land audiences read GET /api/notes/acquired and firstOffer.ts).
 *
 * Each read is the SAME population the surface the CTA opens lists, so the CTA
 * retires the moment that surface stops being empty:
 *
 *   certificate      tax_certificates — the rows the redemption clock lists
 *                    (GET /api/tax-certificates), any status: a redeemed or
 *                    cancelled certificate was still added to the clock.
 *   lease            rental_leases — the rows /leases lists (GET /api/leases),
 *                    any status: a draft lease is a lease set up.
 *   underwritten     deals with an offer amount above zero — the number the
 *   deal             create-deal dialog (/deals?action=new) and the deal page
 *                    record. A deal with no offer number has not been priced.
 *
 * Real rows only: every read is scoped to the org, sample-book rows are
 * excluded (sampleFilters.ts — the SAMPLE- APN on the certificate, the sample
 * parcel under a lease or deal), and soft-deleted deals are excluded.
 * tax_certificates and rental_leases carry no deletedAt: a certificate's
 * DELETE route removes the row, and a lease is never deleted (it moves through
 * statuses), so there is no soft-deleted population to exclude.
 */
import { and, eq, gt } from "drizzle-orm";
import { db } from "../../db";
import { deals, rentalLeases, taxCertificates } from "@shared/schema";
import { realDeal, realLease, realTaxCertificate } from "../onboarding/sampleFilters";
import { activeOrgRole } from "../../middleware/roleGuard";
import { REDEMPTION_CLOCK_ROLES } from "../tax/certificateClock";
import type { FirstValueStatus } from "@shared/growth/firstValue";
import { liveDeal } from "../../storage/liveBook";

async function orgHasCertificate(organizationId: number): Promise<boolean> {
  const rows = await db
    .select({ id: taxCertificates.id })
    .from(taxCertificates)
    .where(and(eq(taxCertificates.organizationId, organizationId), realTaxCertificate()))
    .limit(1);
  return rows.length > 0;
}

async function orgHasLease(organizationId: number): Promise<boolean> {
  const rows = await db
    .select({ id: rentalLeases.id })
    .from(rentalLeases)
    .where(and(eq(rentalLeases.organizationId, organizationId), realLease()))
    .limit(1);
  return rows.length > 0;
}

async function orgHasUnderwrittenDeal(organizationId: number): Promise<boolean> {
  const rows = await db
    .select({ id: deals.id })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, organizationId),
        // NULL > 0 is not true: an unpriced deal does not count.
        gt(deals.offerAmount, "0"),
        liveDeal(),
        realDeal(),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Can this caller open the redemption clock? Mirrors the clock routes' requireRole. */
async function mayUseRedemptionClock(organizationId: number, userId: string): Promise<boolean> {
  const role = await activeOrgRole(organizationId, userId);
  return role !== null && REDEMPTION_CLOCK_ROLES.includes(role);
}

export async function firstValueStatusForOrg(organizationId: number, userId: string): Promise<FirstValueStatus> {
  const [clockAllowed, hasCertificate, hasLease, hasUnderwrittenDeal] = await Promise.all([
    mayUseRedemptionClock(organizationId, userId),
    orgHasCertificate(organizationId),
    orgHasLease(organizationId),
    orgHasUnderwrittenDeal(organizationId),
  ]);
  return { hasCertificate: clockAllowed ? hasCertificate : null, hasLease, hasUnderwrittenDeal };
}
