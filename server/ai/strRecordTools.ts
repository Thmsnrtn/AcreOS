/**
 * Pax short-term-rental (STR) record — record_str_stay (ledger item
 * short_term_rental(c), the record change).
 *
 * Kept apart from server/ai/strTools.ts so the read family there stays
 * read-only (tests/unit/paxStrTools.test.ts pins that). This module writes
 * exactly one table, `reservations`, and nothing else: no send, no charge, no
 * channel sync, no guest contact. The executor in server/ai/tools.ts writes
 * the "What Pax did" receipt.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { rentalUnits, reservations } from "@shared/schema";
import { RESERVATION_CHANNELS, RESERVATION_STATUSES } from "@shared/constants/rental";
import { windowNights } from "@shared/rental/strMetrics";
import {
  badProperty,
  noProperty,
  parsePropertyId,
  propertyInOrg,
  validIsoDate,
  type StrToolOutcome,
} from "./strTools";

// ── record_str_stay ────────────────────────────────────────────────────────
//
// The Pax twin of POST /api/properties/:propertyId/reservations: the same
// table, the same checks (property in this org, unit in this org AND on this
// property, check-out after check-in, nights by the shared windowNights, the
// unique-index conflict refused), the same "booked" default. Two deliberate
// differences, both stricter:
//   - no guest name and no notes. The stay reads never shape guest PII, so the
//     writer does not take it either; the operator adds a name on the Bookings
//     tab if they want one.
//   - the same-stay guard ignores the guest name. The route keys on
//     (dates, channel, guest); a nameless Pax record would slip past a stay the
//     operator already recorded WITH a name and be counted twice. So any
//     non-cancelled stay on this property with the same dates, channel and unit
//     refuses, whoever the guest was.
// Every amount is RECORDED off the operator's own channel payout; an amount
// not given stays null, never a fabricated 0. Nothing is collected or synced.

const STR_CENTS_MAX = 100_000_000_000;
const STR_AMOUNT_FIELDS = [
  ["gross_booking_cents", "grossBookingCents"],
  ["channel_fee_cents", "channelFeeCents"],
  ["cleaning_fee_cents", "cleaningFeeCents"],
  ["taxes_cents", "taxesCents"],
  ["payout_cents", "payoutCents"],
] as const;

type StrAmountKey = (typeof STR_AMOUNT_FIELDS)[number][1];

export type StrRecordOutcome = StrToolOutcome & {
  receipt?: { before: unknown; after: unknown; description: string };
};

const NOTHING_RECORDED = "Nothing was recorded on the Bookings ledger";

function stayRefusal(why: string, unlock: string): StrRecordOutcome {
  return { ok: false, refusal: { what: NOTHING_RECORDED, why, unlock } };
}

export async function paxRecordStrStay(
  orgId: number,
  args: Record<string, unknown>,
): Promise<StrRecordOutcome> {
  const propertyId = parsePropertyId(args.property_id);
  if (propertyId == null) return badProperty();

  const checkIn = validIsoDate(args.check_in);
  const checkOut = validIsoDate(args.check_out);
  if (!checkIn || !checkOut) {
    return stayRefusal(
      "A stay needs a real check-in and check-out date, each written YYYY-MM-DD",
      "Ask again with both dates, for example 2026-03-06 and 2026-03-09",
    );
  }
  const nights = windowNights(checkIn, checkOut);
  if (checkOut <= checkIn || nights == null) {
    return stayRefusal(
      "The check-out date must be after the check-in date",
      "Check the two dates and ask again",
    );
  }

  let channel: (typeof RESERVATION_CHANNELS)[number] | null = null;
  if (args.channel != null && args.channel !== "") {
    if (!(RESERVATION_CHANNELS as readonly unknown[]).includes(args.channel)) {
      return stayRefusal(
        `A stay's channel is one of ${RESERVATION_CHANNELS.join(", ")}`,
        "Ask again with one of those channels, or leave the channel out",
      );
    }
    channel = args.channel as (typeof RESERVATION_CHANNELS)[number];
  }

  let status: (typeof RESERVATION_STATUSES)[number] = "booked";
  if (args.status != null && args.status !== "") {
    if (!(RESERVATION_STATUSES as readonly unknown[]).includes(args.status)) {
      return stayRefusal(
        `A stay is ${RESERVATION_STATUSES.join(", ")}`,
        "Ask again with one of those statuses, or leave it out to record the stay as booked",
      );
    }
    status = args.status as (typeof RESERVATION_STATUSES)[number];
  }

  const amounts = {} as Record<StrAmountKey, number | null>;
  for (const [argName, key] of STR_AMOUNT_FIELDS) {
    const raw = args[argName];
    if (raw == null || raw === "") {
      amounts[key] = null;
      continue;
    }
    const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > STR_CENTS_MAX) {
      return stayRefusal(
        `The ${argName.replace(/_cents$/, "").replace(/_/g, " ")} must be a whole number of cents, zero or more`,
        "Ask again with the amount in cents, or leave it out if it was not on the payout",
      );
    }
    amounts[key] = n;
  }

  let unitId: string | null = null;
  if (args.unit_id != null && args.unit_id !== "") {
    if (typeof args.unit_id !== "string" || args.unit_id.length > 64) {
      return stayRefusal(
        "That is not a unit id",
        "Leave the unit out, or use a unit id shown for this property",
      );
    }
    unitId = args.unit_id;
  }

  if (!(await propertyInOrg(orgId, propertyId))) return noProperty();

  const { db } = await import("../db");
  if (unitId) {
    const [unit] = await db
      .select({ id: rentalUnits.id })
      .from(rentalUnits)
      .where(and(
        eq(rentalUnits.id, unitId),
        eq(rentalUnits.organizationId, orgId),
        eq(rentalUnits.propertyId, propertyId),
      ))
      .limit(1);
    if (!unit) {
      return stayRefusal(
        "No unit with that id is on this property in this account",
        "Leave the unit out, or name a unit on this property",
      );
    }
  }

  const [sameStay] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(and(
      eq(reservations.organizationId, orgId),
      eq(reservations.propertyId, propertyId),
      eq(reservations.checkIn, checkIn),
      eq(reservations.checkOut, checkOut),
      channel == null ? isNull(reservations.channel) : eq(reservations.channel, channel),
      unitId == null ? isNull(reservations.unitId) : eq(reservations.unitId, unitId),
      inArray(reservations.status, RESERVATION_STATUSES.filter((s) => s !== "cancelled")),
    ))
    .limit(1);
  if (sameStay) {
    return stayRefusal(
      "A stay with these dates, channel and unit is already recorded on this property",
      "If it is the same stay there is nothing to add; to correct it, cancel it on the Bookings tab and record it again",
    );
  }

  const [saved] = await db
    .insert(reservations)
    .values({
      organizationId: orgId,
      propertyId,
      unitId,
      guestName: null,
      channel,
      checkIn,
      checkOut,
      nights,
      ...amounts,
      status,
      notes: null,
    })
    .onConflictDoNothing()
    .returning({ id: reservations.id });
  if (!saved) {
    return stayRefusal(
      "A stay for this unit, check-in date and channel is already recorded",
      "If it is the same stay there is nothing to add; to correct it, cancel it on the Bookings tab and record it again",
    );
  }

  const after = { propertyId, stayId: saved.id, unitId, channel, checkIn, checkOut, nights, status, ...amounts };
  return {
    ok: true,
    data: {
      message:
        `Recorded a ${nights}-night stay on the property's Bookings ledger as ${status.replace("_", " ")}. ` +
        "This records a stay the operator already took. Eighty Chains collected nothing, synced no channel and " +
        "contacted no guest. No guest name was recorded; it can be added on the Bookings tab. " +
        "An amount shown as null was not recorded, it is not zero.",
      ...after,
    },
    receipt: {
      before: { propertyId, stayId: null },
      after,
      description: `Recorded a ${nights}-night stay (${checkIn} to ${checkOut}) on property ${propertyId} as ${status} (record only — nothing collected)`,
    },
  };
}
