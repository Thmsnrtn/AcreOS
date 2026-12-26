/**
 * The per-stay P&L read — ONE implementation shared by
 * GET /api/reservations/:id/pnl (routes-rent-ledger.ts, the Bookings tab's
 * per-stay P&L) and the Pax `get_str_stay_pnl` tool
 * (server/ai/strStayPnlTools.ts), so the figure a customer sees on the
 * Bookings tab and the figure Pax quotes cannot drift.
 *
 * Moved here unchanged from the route. It loads the reservation (org-scoped)
 * and the property's recorded expense rows, allocates the OPERATING ones to
 * the stay's nights (shared/rental/stayPnl.ts, which reuses noi.ts's
 * isOperating rule) and hands both to the pure engine. REFUSE-NOT-FABRICATE:
 * an unrecorded fee leaves its line unavailable and the net null; no measured
 * operating expense leaves the allocation null. RECORD-ONLY: nothing here
 * writes or moves money.
 */
import { and, eq } from "drizzle-orm";
import { db } from "../../db";
import { propertyExpenses, reservations } from "@shared/schema";
import {
  allocateStayOperatingExpense,
  computeStayPnl,
  stayNightsBetween,
  type StayOperatingExpenseAllocation,
  type StayPnl,
  type StayPnlReservationInput,
} from "@shared/rental/stayPnl";

export interface StayPnlRead {
  reservation: typeof reservations.$inferSelect;
  stayNights: number | null;
  pnl: StayPnl;
  allocation: StayOperatingExpenseAllocation | null;
}

/** null when no stay with that id is recorded in this organization. */
export async function readStayPnl(orgId: number, reservationId: string): Promise<StayPnlRead | null> {
  const [reservation] = await db.select().from(reservations)
    .where(and(eq(reservations.id, reservationId), eq(reservations.organizationId, orgId)));
  if (!reservation) return null;

  // The property's expense rows; the engine filters to OPERATING via noi.ts.
  const expenseRows = await db
    .select({
      category: propertyExpenses.category,
      amountCents: propertyExpenses.amountCents,
      isOperating: propertyExpenses.isOperating,
      incurredOn: propertyExpenses.incurredOn,
    })
    .from(propertyExpenses)
    .where(and(
      eq(propertyExpenses.organizationId, orgId),
      eq(propertyExpenses.propertyId, reservation.propertyId),
    ));

  // A stay whose nights cannot be derived carries NO operating-expense share:
  // the allocation is refused (null) — and the net with it — rather than
  // computed over a substituted 0 nights, which would read as a recorded $0
  // of overhead and overstate the stay's margin. The writers refuse a
  // check-out on or before the check-in, so this guards a row no screen makes.
  const stayNights = stayNightsBetween(String(reservation.checkIn), String(reservation.checkOut));
  const allocation = stayNights == null
    ? null
    : allocateStayOperatingExpense({
      expenseRows: expenseRows.map((r) => ({
        category: r.category,
        amountCents: Number(r.amountCents),
        isOperating: r.isOperating,
        incurredOn: String(r.incurredOn),
      })),
      stayNights,
    });

  const pnlReservation: StayPnlReservationInput = {
    grossBookingCents: reservation.grossBookingCents ?? null,
    channelFeeCents: reservation.channelFeeCents ?? null,
    cleaningFeeCents: reservation.cleaningFeeCents ?? null,
    taxesCents: reservation.taxesCents ?? null,
  };
  const pnl = computeStayPnl({
    reservation: pnlReservation,
    allocatedOperatingExpenseCents: allocation?.allocatedOperatingExpenseCents ?? null,
  });

  return { reservation, stayNights, pnl, allocation };
}
