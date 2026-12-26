/**
 * Pax short-term-rental (STR) read tools — STR-DEF-3.
 *
 * Three reads, no writes, nothing sent, no money moved:
 *   get_str_stays                 — the nightly stays recorded on one property
 *   get_str_performance           — occupancy / ADR / RevPAR over a window
 *   get_str_underwriting_decision — the latest recorded STR underwriting call
 *
 * The one STR record (record_str_stay) lives in its own module,
 * server/ai/strRecordTools.ts, so this module stays read-only. It borrows the
 * property and date checks below, which is why they are exported.
 *
 * They go through the SAME tables and engines the screens use: the
 * `reservations` ledger the Bookings tab lists, the shared metrics read
 * (server/services/rental/strMetricsRead.ts — the one implementation behind
 * GET /api/properties/:id/str-metrics) over the pure engine in
 * shared/rental/strMetrics.ts, and the `decision_snapshots` written by
 * POST /api/short-term-rental/underwrite. STORED VALUES ONLY: every figure is
 * one the operator recorded or one the engine computed over what they
 * recorded. There is no market or suggested nightly rate anywhere (the
 * residential-comps hard-stop), no channel sync, and nothing is defaulted.
 *
 * The organization always comes from the session (`orgId`), never from a
 * model-supplied argument; a property outside the account is refused as
 * "not in this account" exactly as a missing one is.
 *
 * No guest PII: a stay's guest name and notes are NOT shaped here. The stay
 * reads are pause-safe and have an ungated support twin, so they carry
 * dates, nights, channel, status and the recorded amounts — never a name.
 *
 * Honesty about the book: a stay with no recorded gross amount still counts
 * its nights but adds no room revenue, so ADR and room revenue read low by
 * those stays. The performance read counts them and says so.
 */
import { and, desc, eq } from "drizzle-orm";
import { decisionSnapshots, properties, reservations } from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import { RESERVATION_STATUSES } from "@shared/constants/rental";
import { STR_ACQUISITION_ENGINE_ID } from "@shared/calculators/strAcquisition";
import { readStrMetrics } from "../services/rental/strMetricsRead";

export type StrToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const STAY_LIST_CAP = 100;

const STR_BOOK_NOT_COVERED =
  "It covers only the nightly stays and units entered or imported into THIS account — " +
  "it does not include bookings that live only on Airbnb, VRBO or another channel, " +
  "properties managed in another system, or any other account's stays. " +
  "Eighty Chains has no live channel sync and suggests no market rate.";

function coverage(what: string): string {
  return `Coverage: ${what} ${STR_BOOK_NOT_COVERED}`;
}

export const badProperty = (): StrToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not a property number",
    why: "Stays and underwriting decisions are recorded against a property in this account, by its number",
    unlock: "Ask me for your properties and use the number shown there",
  },
});

export const noProperty = (): StrToolOutcome => ({
  ok: false,
  refusal: {
    what: "No property with that number is in this account",
    why: "It may have been removed, or the number came from another list",
    unlock: "Ask me for your properties and pick the one you mean",
  },
});

export function parsePropertyId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function propertyInOrg(orgId: number, propertyId: number): Promise<boolean> {
  const { db } = await import("../db");
  const [row] = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)))
    .limit(1);
  return !!row;
}

/** A real calendar date, YYYY-MM-DD — `2026-02-31` is refused, not rolled over. */
export function validIsoDate(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw ? null : raw;
}

// ── get_str_stays ──────────────────────────────────────────────────────────

export async function paxGetStrStays(
  orgId: number,
  args: { property_id?: unknown; status?: unknown },
): Promise<StrToolOutcome> {
  const propertyId = parsePropertyId(args.property_id);
  if (propertyId == null) return badProperty();

  let status: (typeof RESERVATION_STATUSES)[number] | null = null;
  if (args.status != null && args.status !== "") {
    if (!(RESERVATION_STATUSES as readonly unknown[]).includes(args.status)) {
      return {
        ok: false,
        refusal: {
          what: "That is not a stay status",
          why: `A stay is ${RESERVATION_STATUSES.join(", ")}`,
          unlock: "Ask again with one of those statuses, or leave the status out to see every stay",
        },
      };
    }
    status = args.status as (typeof RESERVATION_STATUSES)[number];
  }

  if (!(await propertyInOrg(orgId, propertyId))) return noProperty();

  const { db } = await import("../db");
  const rows = await db
    .select({
      id: reservations.id,
      unitId: reservations.unitId,
      channel: reservations.channel,
      checkIn: reservations.checkIn,
      checkOut: reservations.checkOut,
      nights: reservations.nights,
      status: reservations.status,
      grossBookingCents: reservations.grossBookingCents,
      channelFeeCents: reservations.channelFeeCents,
      cleaningFeeCents: reservations.cleaningFeeCents,
      taxesCents: reservations.taxesCents,
      payoutCents: reservations.payoutCents,
    })
    .from(reservations)
    .where(and(
      eq(reservations.organizationId, orgId),
      eq(reservations.propertyId, propertyId),
      ...(status ? [eq(reservations.status, status)] : []),
    ))
    .orderBy(desc(reservations.checkIn));

  const stays = rows.slice(0, STAY_LIST_CAP).map((r) => ({
    stayId: r.id,
    unitId: r.unitId ?? null,
    channel: r.channel ?? null,
    checkIn: String(r.checkIn).slice(0, 10),
    checkOut: String(r.checkOut).slice(0, 10),
    nights: r.nights ?? null,
    status: r.status,
    // null = not recorded, never $0.
    grossBookingCents: r.grossBookingCents ?? null,
    channelFeeCents: r.channelFeeCents ?? null,
    cleaningFeeCents: r.cleaningFeeCents ?? null,
    taxesCents: r.taxesCents ?? null,
    payoutCents: r.payoutCents ?? null,
  }));

  return {
    ok: true,
    data: {
      coverage: coverage(
        "this answer lists the nightly stays recorded on this one property, newest check-in first. " +
          "An amount shown as null was not recorded — it is not zero. Guest names are not included.",
      ),
      propertyId,
      statusFilter: status,
      totalStays: rows.length,
      returned: stays.length,
      truncated: rows.length > stays.length,
      stays,
      ...(rows.length === 0
        ? {
            statement:
              (status ? `No ${status.replace("_", " ")} stays are` : "No stays are") +
              " recorded on this property in this account. Say exactly that — it does not mean the property has had no guests, only that none were recorded here. Never suggest creating a lease per booking; stays are recorded on the Bookings tab of Rentals.",
          }
        : {}),
    },
  };
}

// ── get_str_performance ────────────────────────────────────────────────────

export async function paxGetStrPerformance(
  orgId: number,
  args: { property_id?: unknown; window_start?: unknown; window_end?: unknown },
): Promise<StrToolOutcome> {
  const propertyId = parsePropertyId(args.property_id);
  if (propertyId == null) return badProperty();

  const start = validIsoDate(args.window_start);
  const end = validIsoDate(args.window_end);
  if (!start || !end) {
    return {
      ok: false,
      refusal: {
        what: "That window is not a pair of dates",
        why: "Occupancy, ADR and RevPAR are measured over a window with a real start date and end date (YYYY-MM-DD)",
        unlock: "Tell me the first and last day to measure — the end date is not counted as a night",
      },
    };
  }
  if (end <= start) {
    return {
      ok: false,
      refusal: {
        what: "The window ends before it starts",
        why: "The end date must be after the start date; the end date itself is not counted as a night",
        unlock: "Give me a window of at least one night",
      },
    };
  }

  if (!(await propertyInOrg(orgId, propertyId))) return noProperty();

  const read = await readStrMetrics(orgId, propertyId, start, end);
  const m = read.metrics;

  const caveats: string[] = [];
  if (read.reservationCount === 0) {
    caveats.push("No stays are recorded on this property in this account, so there is nothing to measure — say that, and do not estimate.");
  }
  if (read.activeUnitCount === 0) {
    caveats.push("This property has no rentable unit on record, so occupancy and RevPAR cannot be computed (they are null) — say that; the unit is added on the Units tab of Rentals.");
  }
  if (m.adrCents === null && read.reservationCount > 0) {
    caveats.push("No non-cancelled nights are booked in this window, so ADR is null — it is not zero.");
  }
  if (read.windowStaysWithoutGross > 0) {
    caveats.push(
      `${read.windowStaysWithoutGross} stay(s) in this window have no gross amount recorded: their nights are counted, but they add no room revenue, so ADR, RevPAR and room revenue read LOW by those stays. Say so whenever you quote them.`,
    );
  }

  return {
    ok: true,
    data: {
      coverage: coverage(
        "this answer measures this one property over the window you gave, from the stays recorded here and the rentable units on record, using the same calculation as the Bookings tab. " +
          "Cancelled stays are excluded. Room revenue is the recorded gross booking less the pass-through cleaning fee and taxes.",
      ),
      propertyId,
      window: read.window,
      activeUnitCount: read.activeUnitCount,
      availableUnitNights: read.availableUnitNights,
      stayCountOnProperty: read.reservationCount,
      stayCountInWindowWithoutGross: read.windowStaysWithoutGross,
      bookedNights: m.bookedNights,
      occupancyBps: m.occupancyBps,
      occupancyPercent: m.occupancyBps == null ? null : Math.round(m.occupancyBps) / 100,
      adrCents: m.adrCents,
      revparCents: m.revparCents,
      roomRevenueCents: m.roomRevenueCents,
      ...(caveats.length > 0 ? { caveats } : {}),
    },
  };
}

// ── get_str_underwriting_decision ──────────────────────────────────────────

export async function paxGetStrUnderwritingDecision(
  orgId: number,
  args: { property_id?: unknown },
): Promise<StrToolOutcome> {
  const propertyId = parsePropertyId(args.property_id);
  if (propertyId == null) return badProperty();

  const { db } = await import("../db");
  const rows = await db
    .select()
    .from(decisionSnapshots)
    .where(
      and(
        eq(decisionSnapshots.organizationId, orgId),
        eq(decisionSnapshots.subjectType, "property"),
        eq(decisionSnapshots.subjectId, propertyId),
        eq(decisionSnapshots.strategyPackId, "short_term_rental"),
      ),
    )
    .orderBy(desc(decisionSnapshots.decidedAt))
    .limit(1);
  const row = rows[0];

  if (!row) {
    return {
      ok: true,
      data: {
        coverage: coverage(
          "this answer reads THIS account's recorded short-term-rental underwriting decisions only.",
        ),
        propertyId,
        decision: null,
        statement:
          "No short-term-rental underwriting decision is recorded for this property in this account. " +
          "Say exactly that — do not reconstruct one from the property's numbers or from its booking history.",
      },
    };
  }

  const scenario =
    (row.scenarios ?? []).find((s) => s.engineId === STR_ACQUISITION_ENGINE_ID) ?? (row.scenarios ?? [])[0] ?? null;
  return {
    ok: true,
    data: {
      coverage: coverage(
        "this answer reads THIS account's recorded short-term-rental underwriting decisions only — the decision as frozen when it was made, " +
          "on the average daily rate, occupancy, fees and expenses the operator entered by hand (not measured, not a market rate). " +
          "The metrics listed are exactly the ones the engine produced; it does not produce a profit figure, so never state one.",
      ),
      propertyId,
      decision: {
        id: row.id,
        kind: row.kind,
        choice: row.choice,
        rationale: row.rationale,
        decidedAt: row.decidedAt,
        reviewDueAt: row.reviewDueAt ?? null,
        scenario: scenario
          ? {
              engineId: scenario.engineId,
              engineVersion: scenario.engineVersion,
              label: scenario.label,
              predicted: scenario.predicted,
            }
          : null,
      },
    },
  };
}

/** Plain-words converter for the executors. */
export function strOutcomeToResult(o: StrToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
