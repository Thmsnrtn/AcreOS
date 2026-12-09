/**
 * The STR performance read — ONE implementation shared by
 * GET /api/properties/:propertyId/str-metrics (routes-rent-ledger.ts) and the
 * Pax `get_str_performance` tool (server/ai/strTools.ts), so the number a
 * customer sees on the Bookings tab and the number Pax quotes cannot drift.
 *
 * Reads STORED values only: the property's active rental units (the occupancy
 * denominator) and its recorded reservations, fed to the pure engine in
 * shared/rental/strMetrics.ts. When the denominator is not derivable the
 * engine refuses occupancy and RevPAR (null); nothing here invents one.
 * Org-scoped on every query.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db";
import { rentalUnits, reservations } from "@shared/schema";
import {
  computeStrMetrics,
  windowNights,
  type StrMetrics,
  type StrReservationInput,
} from "@shared/rental/strMetrics";

export interface StrMetricsRead {
  metrics: StrMetrics;
  window: { start: string; end: string; nights: number | null };
  activeUnitCount: number;
  availableUnitNights: number | null;
  /** Every stay recorded on the property, any status, any date. */
  reservationCount: number;
  /**
   * Non-cancelled stays that overlap the window but have no gross amount
   * recorded. The engine counts their nights and treats the missing amount as
   * zero room revenue, so ADR and room revenue read LOW by exactly these
   * stays — a caller quoting them must say so.
   */
  windowStaysWithoutGross: number;
}

export async function readStrMetrics(
  orgId: number,
  propertyId: number,
  windowStart: string,
  windowEnd: string,
): Promise<StrMetricsRead> {
  const [{ unitCount }] = await db
    .select({ unitCount: sql<number>`count(*)::int` })
    .from(rentalUnits)
    .where(and(
      eq(rentalUnits.organizationId, orgId),
      eq(rentalUnits.propertyId, propertyId),
      eq(rentalUnits.status, "active"),
    ));

  const wn = windowNights(windowStart, windowEnd);
  // Refuse the denominator honestly: no units on record, or an empty window.
  const availableUnitNights = unitCount > 0 && wn != null ? unitCount * wn : null;

  const rows = await db
    .select({
      checkIn: reservations.checkIn,
      checkOut: reservations.checkOut,
      status: reservations.status,
      grossBookingCents: reservations.grossBookingCents,
      cleaningFeeCents: reservations.cleaningFeeCents,
      taxesCents: reservations.taxesCents,
    })
    .from(reservations)
    .where(and(
      eq(reservations.organizationId, orgId),
      eq(reservations.propertyId, propertyId),
    ));

  const engineRows: StrReservationInput[] = rows.map((r) => ({
    checkIn: String(r.checkIn),
    checkOut: String(r.checkOut),
    status: r.status,
    grossBookingCents: r.grossBookingCents ?? null,
    cleaningFeeCents: r.cleaningFeeCents ?? null,
    taxesCents: r.taxesCents ?? null,
  }));

  const metrics = computeStrMetrics({
    reservations: engineRows,
    windowStart,
    windowEnd,
    availableUnitNights,
  });

  const windowStaysWithoutGross = engineRows.filter(
    (r) =>
      r.status !== "cancelled" &&
      r.grossBookingCents == null &&
      r.checkIn < windowEnd &&
      r.checkOut > windowStart,
  ).length;

  return {
    metrics,
    window: { start: windowStart, end: windowEnd, nights: wn },
    activeUnitCount: unitCount,
    availableUnitNights,
    reservationCount: rows.length,
    windowStaysWithoutGross,
  };
}
