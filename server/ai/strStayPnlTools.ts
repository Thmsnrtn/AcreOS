/**
 * Pax short-term-rental per-stay P&L read — short_term_rental bar item (c),
 * the "per-stay P&L" read the scorecard names in the STR Pax gap.
 *
 *   get_str_stay_pnl — one recorded stay's P&L: gross booking, channel fee,
 *                      cleaning fee, taxes, the stay's share of the property's
 *                      recorded operating expenses, and the net.
 *
 * It goes through the SAME read as the Bookings tab's per-stay P&L
 * (server/services/rental/stayPnlRead.ts, the one implementation behind
 * GET /api/reservations/:id/pnl), so the figure Pax quotes and the figure on
 * the screen cannot drift. Read-only: nothing is written, sent or moved.
 *
 * STORED VALUES ONLY. An amount the operator did not record is null, never 0,
 * and the net is then null too: the engine refuses a net computed over an
 * unknown. No measured operating expense means no allocation, not a guessed
 * ratio. There is no market rate anywhere.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument; another account's stay is refused exactly as a
 * missing one is. No guest PII: the guest's name and notes are never shaped.
 */
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import type { StayPnlLineKey } from "@shared/rental/stayPnl";
import { readStayPnl } from "../services/rental/stayPnlRead";

export type StayPnlToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

/** Stay ids are the uuids get_str_stays returns as `stayId`. */
const STAY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COVERAGE =
  "Coverage: this answer reads one stay recorded in THIS account and the operating expenses recorded on its property, " +
  "using the same calculation as the per-stay P&L on the Bookings tab. " +
  "It does not include bookings that live only on Airbnb, VRBO or another channel, or any other account's stays. " +
  "An amount shown as null was not recorded — it is not zero. Guest names are not included.";

export async function paxGetStrStayPnl(
  orgId: number,
  args: { stay_id?: unknown },
): Promise<StayPnlToolOutcome> {
  const raw = typeof args.stay_id === "string" ? args.stay_id.trim() : "";
  if (!STAY_ID.test(raw)) {
    return {
      ok: false,
      refusal: {
        what: "That is not a stay id",
        why: "A stay's P&L is read by the stay's id, the stayId that the list of a property's stays shows",
        unlock: "Ask me for the property's stays and use the stayId shown there",
      },
    };
  }

  const read = await readStayPnl(orgId, raw);
  if (!read) {
    return {
      ok: false,
      refusal: {
        what: "No stay with that id is recorded in this account",
        why: "It may have been recorded in another account, or the id was copied wrong",
        unlock: "Ask me for the property's stays and pick the one you mean",
      },
    };
  }

  const { reservation, stayNights, pnl, allocation } = read;
  const caveats: string[] = [];
  const missingFees: StayPnlLineKey[] = pnl.unavailableComponents.filter((k) => k !== "allocated_operating_expense");
  if (missingFees.length > 0) {
    const labels = pnl.lines.filter((l) => missingFees.includes(l.key)).map((l) => l.label.toLowerCase());
    caveats.push(
      `Not recorded on this stay: ${labels.join(", ")}. The net is null because of it — say that, and do not ` +
        "compute a net by treating the missing amount as zero.",
    );
  }
  if (pnl.allocatedOperatingExpenseCents === null) {
    caveats.push(
      stayNights === null
        ? "The stay's nights cannot be worked out from its dates, so it carries no share of operating expense and the net is null."
        : "No operating expense is recorded on this property, so the stay's share of operating expense is unavailable and the net is null. " +
          "Say that; do not estimate an overhead ratio.",
    );
  }
  if (reservation.status === "cancelled") {
    caveats.push("This stay is marked cancelled; its P&L is shown as recorded, and it is left out of occupancy and ADR.");
  }

  return {
    ok: true,
    data: {
      coverage: COVERAGE,
      stayId: reservation.id,
      propertyId: reservation.propertyId,
      status: reservation.status,
      channel: reservation.channel ?? null,
      checkIn: String(reservation.checkIn).slice(0, 10),
      checkOut: String(reservation.checkOut).slice(0, 10),
      stayNights,
      grossBookingCents: pnl.grossBookingCents,
      channelFeeCents: pnl.channelFeeCents,
      cleaningFeeCents: pnl.cleaningFeeCents,
      taxesCents: pnl.taxesCents,
      allocatedOperatingExpenseCents: pnl.allocatedOperatingExpenseCents,
      netCents: pnl.netCents,
      unavailableComponents: pnl.unavailableComponents,
      lines: pnl.lines,
      allocation: allocation
        ? {
            operatingSumCents: allocation.operatingSumCents,
            operatingRowCount: allocation.operatingRowCount,
            windowNights: allocation.windowNights,
            stayNights: allocation.stayNights,
          }
        : null,
      ...(caveats.length > 0 ? { caveats } : {}),
    },
  };
}

/** Plain-words converter for the executors. */
export function stayPnlOutcomeToResult(o: StayPnlToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
