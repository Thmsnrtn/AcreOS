/**
 * Buy-and-hold vertical BH-5 — rent-roll uploader on /parcels/:id.
 *
 * Imelda §8.2 (what I'd build first, item 2): "When I'm evaluating a
 * 6-plex, I get a rent roll PDF or CSV from the seller. Drop it in.
 * AcreOS parses it, shows me current tenants by unit, current rent,
 * lease end dates, and computes a rough NOI. […] this is the moment a
 * landlord-buyer says 'oh, this thing gets it.'"
 *
 *   POST /api/parcels/:id/rent-roll/preview   — preview NOI without writing
 *   POST /api/parcels/:id/rent-roll/import    — create units+tenants+leases+charges
 *
 * The importer persists EVERY row it is given, vacant or not. A rent roll's
 * vacant lines are the building's empty units, and they are precisely the rows
 * /api/rent-roll/occupancy needs in order to report a vacancy at all; dropping
 * them (as this file did until units existed) meant a half-empty building
 * imported as 100% occupied.
 *
 * Input shape (CSV-parsed client-side, posted as JSON):
 *   {
 *     state: "TX",
 *     monthlyOpExpenseEstimateCents?: number,
 *     vacancyRate?: number,
 *     unitKind?: "unit" | "pad" | "suite",   // default for rows that omit it
 *     currentMonthRent?: "owed" | "already_paid",   // default "owed"
 *     units: [
 *       { unit: "1A", tenantFirst: "Maria", tenantLast: "Lopez",
 *         email?, phone?, rentCents: 140000, leaseEnd: "2026-08-31",
 *         kind?: "unit" | "pad" | "suite" },
 *       ...
 *     ]
 *   }
 *
 * RE-IMPORT SEMANTICS — see the block comment above the tenancy guard in the
 * import handler. The short version: units and tenancies are idempotent
 * (re-uploading the same roll adds neither), PEOPLE are not de-duplicated
 * because there is no natural key for a human, and every row that produces
 * nothing is COUNTED and returned with a reason. The endpoint never reports a
 * success whose numbers do not add up to the payload it was handed.
 */

import type { Express, Response } from "express";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "./db";
import {
  tenants,
  rentalLeases,
  leaseTenants,
  rentalUnits,
  rentCharges,
  properties,
  RENTAL_UNIT_KINDS,
} from "@shared/schema";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors } from "./utils/errors";
import { logger } from "./utils/logger";
import { normalizeUnitLabel } from "./routes-rentals";
import { zoneTodayIso } from "./utils/orgToday";
import { routeParam } from "./utils/routeParams";
import { addDaysIso, isCalendarDate } from "@shared/dates/calendar";
import { leadPaintRuleUnknown, propertyNeedsLeadPaintDisclosure } from "@shared/rental/leadPaint";
import { IMPORTED_LEASE_NOTE, planRentCharges, propertySaleOf, withheldBySale, type PlannedRentCharge } from "@shared/rental/rentSchedule";
import { RENT_ROLL_LABEL_MAX, RENT_ROLL_MAX_ROWS } from "@shared/rental/unitInventory";
import { clock } from "./utils/clock";

/**
 * A lease date is a real calendar day (YYYY-MM-DD) or absent. A blank cell
 * from a pasted roll is absent, not a date. Before this, the field was a bare
 * `z.string()`: "2027-02-30" or "next year" reached the `date` column insert
 * and came back as a 500 naming nothing. The caller is now told which field
 * on which row to fix (422).
 */
const leaseDate = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date written YYYY-MM-DD")
    .refine(isCalendarDate, "is not a real calendar date")
    .optional(),
);

const unitSchema = z.object({
  // `.trim()` is load-bearing, not tidiness. Migration 0219 backfilled
  // `rental_units.label` as TRIM(unit_label); a raw " 3B" here is a DIFFERENT
  // label from the backfilled "3B", so `rental_units_org_property_label_uk`
  // waves it through and the building ends up with two 3Bs — both of which sit
  // in the occupancy denominator. Every write site trims through
  // `normalizeUnitLabel` (server/routes-rentals.ts).
  unit: z.string().trim().min(1).max(RENT_ROLL_LABEL_MAX),
  tenantFirst: z.string().optional(),
  tenantLast: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  rentCents: z.coerce.number().int().nonnegative(),
  securityDepositCents: z.coerce.number().int().nonnegative().optional(),
  leaseStart: leaseDate,
  leaseEnd: leaseDate,
  isVacant: z.boolean().default(false),
  // unit | pad | suite. A mobile-home park's rentable slot is a PAD (the
  // tenant owns the home and rents the ground); a strip centre's is a SUITE.
  // Nothing is inferred from a blank — an omitted kind falls back to the
  // roll-level `unitKind`, and that defaults to 'unit'. Guessing 'pad' from,
  // say, the property's structure_type would put a fact in the record that
  // nobody asserted.
  kind: z.enum(RENTAL_UNIT_KINDS).optional(),
}).superRefine((u, ctx) => {
  // A lease that ends before it starts was stored ACTIVE, with a rent charge,
  // when both dates were stated. Only an explicit pair is judged here: a row
  // with an end date and no start is judged at import instead: a past end lands
  // the lease `ended` (leaseHasEnded), a future one starts it today.
  if (u.leaseStart && u.leaseEnd && u.leaseEnd < u.leaseStart) {
    ctx.addIssue({
      code: "custom",
      path: ["leaseEnd"],
      message: `ends (${u.leaseEnd}) before the lease starts (${u.leaseStart})`,
    });
  }
});

const rentRollSchema = z.object({
  state: z.string().length(2),
  monthlyOpExpenseEstimateCents: z.coerce.number().int().nonnegative().optional(),
  vacancyRate: z.coerce.number().min(0).max(1).optional(),  // 0.05 = 5%
  /** Applies to every row that does not carry its own `kind`. */
  unitKind: z.enum(RENTAL_UNIT_KINDS).default("unit"),
  /**
   * Whether the tenants still owe this month. A building changes hands mid-month
   * after the seller collected it, and every tenant was then called late the next
   * morning. `already_paid` keeps the month on each ledger as a voided charge, so
   * nothing is owed, no job posts it, and one tenant's can be charged again.
   */
  currentMonthRent: z.enum(["owed", "already_paid"]).default("owed"),
  units: z.array(unitSchema).min(1).max(RENT_ROLL_MAX_ROWS),
});

/**
 * The current month's charge for a lease whose start the roll STATES, decided
 * by the platform's own planner (`planRentCharges` in
 * shared/rental/rentSchedule.ts) — the same logic the scheduled generator
 * posts by. The generator does not generate partial first or final periods:
 * proration is a lease term AcreOS does not hold, and inventing a convention
 * would overcharge somebody. Founder ruling 2026-12-08: no-partial-periods
 * stands, and the import aligns to it. So a stated lease that starts after
 * the 1st of this month, ends before this month's last day, starts in a
 * later month, or has already ended is seeded NOTHING for this month; the
 * operator charges a part month at the agreed amount from the lease's ledger,
 * as the generator's own skipped-period surface tells them.
 *
 * The planner is asked about the current period only: the previous month is
 * passed as the ledger's first month, which scopes its no-back-fill rule to
 * the current period. The current period's own verdict — full, partial, not
 * yet started, already over — is the same either way.
 */
function planCurrentMonthCharge(args: {
  startDate: string;
  endDate: string | null;
  monthlyRentCents: number;
  today: string;
  currentMonth: string;
  previousMonth: string;
}): { charge: PlannedRentCharge | null; skip: "future" | "partial" | "ended" | null } {
  const plan = planRentCharges({
    lease: {
      startDate: args.startDate,
      endDate: args.endDate,
      rentDueDayOfMonth: 1,
      monthlyRentCents: args.monthlyRentCents,
    },
    existingMonths: [args.previousMonth],
    throughDate: args.today,
  });
  const charge = plan.create.find((c) => c.chargedForMonth === args.currentMonth) ?? null;
  if (charge) return { charge, skip: null };
  if (plan.skipped.some((s) => s.chargedForMonth === args.currentMonth)) {
    return { charge: null, skip: "partial" };
  }
  if (args.startDate.slice(0, 7) > args.currentMonth.slice(0, 7)) {
    return { charge: null, skip: "future" };
  }
  return { charge: null, skip: "ended" };
}

/**
 * Has this lease already ended, as of `today`? Founder rulings batch
 * 2026-12-17B item 9: lease status is DERIVED FROM THE ROW'S DATES at import.
 * Every imported lease used to land `active` whatever its dates said, so a
 * lease that ended in 2024 counted in occupancy's occupied numerator (which
 * reads only `status = 'active'`) and its tenant read as a current one.
 *
 * A lease whose stated end is BEFORE today has ended. A lease ending today is
 * still in force today, so it stays active (its final period is partial, and
 * the charge planner says so). No stated end is an open lease. Dates are
 * ISO `YYYY-MM-DD` strings, already validated as real days by the schema, so
 * string order is date order.
 */
export function leaseHasEnded(endDate: string | null | undefined, today: string): boolean {
  return !!endDate && endDate < today;
}

/** What the ledger says about a month the seller had already collected. */
const PAID_BEFORE_IMPORT = "Already paid when this rent roll was imported.";

/** Why a payload row produced no tenancy. Returned to the caller, never swallowed. */
type SkippedRowReason = "unit_unresolved" | "no_tenant_identity";

interface SkippedRow {
  unit: string;
  reason: SkippedRowReason;
  message: string;
}

/**
 * A row that does not come in whole, and why: the import and the preview both
 * name it. `row` counts the rows as sent, from 1, which is how the screen that
 * sent them counts its lines.
 */
interface RowLeftOut {
  row: number;
  unit: string;
  reason: keyof typeof WHY_LEFT_OUT;
  message: string;
}

const WHY_LEFT_OUT = {
  unit_has_lease: "the unit already has a lease, so this row is left alone.",
  lease_recorded: "this ended lease is already recorded, so this row is left alone.",
  property_sold: "the property is marked sold, so the lease is added but this month's rent isn't charged.",
  no_tenant_identity: "there is no tenant name, so the unit is saved with no lease.",
  unit_unresolved: "the unit couldn't be saved or found, so nothing on this row is added. Import the row again.",
} as const;

const leftOut = (index: number, unit: string, reason: RowLeftOut["reason"]): RowLeftOut =>
  ({ row: index + 1, unit, reason, message: WHY_LEFT_OUT[reason] });

type RentRollUnit = z.infer<typeof unitSchema>;

/**
 * A row with no stated start is a sitting tenancy the roll gives no schedule
 * for, and is recorded as starting today. An ENDED lease cannot start today
 * (that is after it ended), and RangeMeridian will not invent a start the roll
 * does not give: the only date the roll states, its end, is recorded, and the
 * lease notes say so.
 */
function importedTerm(u: RentRollUnit, today: string): { ended: boolean; startDate: string } {
  const ended = leaseHasEnded(u.leaseEnd, today);
  return { ended, startDate: u.leaseStart ?? (ended ? u.leaseEnd! : today) };
}

/**
 * The current month's charge for an imported row, before any sale is looked at.
 * A row that STATES its lease dates is judged by the platform's own planner
 * (planCurrentMonthCharge). A row with NO stated start is a lease already
 * running, so its current month is a full period. An ended lease owes none.
 */
function importedMonthCharge(u: RentRollUnit, today: string): ReturnType<typeof planCurrentMonthCharge> {
  const { ended, startDate } = importedTerm(u, today);
  const currentMonth = `${today.slice(0, 7)}-01`;
  if (ended) return { charge: null, skip: "ended" };
  if (!u.leaseStart) {
    return {
      charge: { chargedForMonth: currentMonth, dueDate: currentMonth, amountCents: u.rentCents, hapPortionCents: null, tenantPortionCents: null },
      skip: null,
    };
  }
  return planCurrentMonthCharge({
    startDate,
    endDate: u.leaseEnd ?? null,
    monthlyRentCents: u.rentCents,
    today,
    currentMonth,
    previousMonth: `${addDaysIso(currentMonth, -1).slice(0, 7)}-01`,
  });
}

/** Which rows an import would not bring in whole, as things stand now. Reads only. */
async function rowsToBeLeftOut(args: {
  organizationId: number;
  propertyId: number;
  units: readonly RentRollUnit[];
  today: string;
  sale: ReturnType<typeof propertySaleOf>;
}): Promise<RowLeftOut[]> {
  const leases = await db
    .select({ label: rentalUnits.label, status: rentalLeases.status, startDate: rentalLeases.startDate, endDate: rentalLeases.endDate })
    .from(rentalLeases)
    .innerJoin(rentalUnits, eq(rentalUnits.id, rentalLeases.unitId))
    .where(and(
      eq(rentalLeases.organizationId, args.organizationId),
      eq(rentalUnits.organizationId, args.organizationId),
      eq(rentalUnits.propertyId, args.propertyId),
      inArray(rentalLeases.status, ["active", "ended"]),
    ));
  const held = new Set(leases.filter((l) => l.status === "active").map((l) => l.label));
  const over = new Set(leases.filter((l) => l.status === "ended").map((l) => `${l.startDate} ${l.endDate} ${l.label}`));
  return args.units.flatMap((u, i) => {
    if (u.isVacant) return [];
    const label = normalizeUnitLabel(u.unit);
    if (!u.tenantFirst && !u.tenantLast) return [leftOut(i, label, "no_tenant_identity")];
    if (held.has(label)) return [leftOut(i, label, "unit_has_lease")];
    const { ended, startDate } = importedTerm(u, args.today);
    const term = `${startDate} ${u.leaseEnd} ${label}`;
    if (ended && over.has(term)) return [leftOut(i, label, "lease_recorded")];
    // What this row adds is there for the rows after it, as in the import.
    if (ended) over.add(term);
    else held.add(label);
    const { charge } = importedMonthCharge(u, args.today);
    return charge && withheldBySale(charge.chargedForMonth, args.sale) ? [leftOut(i, label, "property_sold")] : [];
  });
}

/**
 * What the lead-paint gate would have said about the leases just imported.
 * A lease entered by hand cannot become active on a property that needs the
 * disclosure until it is confirmed (routes-rentals.ts). An import records
 * tenancies that are already running, so it is not blocked, but it says which
 * leases have no confirmation, or that the rule could not be checked because
 * no year built is recorded. Null: nothing is outstanding.
 */
function importedLeadPaint(
  prop: Pick<typeof properties.$inferSelect, "yearBuilt" | "requiresLeadPaintDisclosure">,
  leases: Array<{ leaseId: string; unit: string }>,
): { status: "needed" | "unchecked"; leases: Array<{ leaseId: string; unit: string }> } | null {
  if (leases.length === 0) return null;
  if (propertyNeedsLeadPaintDisclosure(prop)) return { status: "needed", leases };
  return leadPaintRuleUnknown(prop) ? { status: "unchecked", leases } : null;
}

interface NoiSnapshot {
  unitCount: number;
  occupiedCount: number;
  vacantCount: number;
  grossPotentialRentMonthlyCents: number;
  collectedRentMonthlyCents: number;
  vacancyAdjMonthlyCents: number;
  opExpenseMonthlyCents: number;
  /**
   * WHERE `opExpenseMonthlyCents` CAME FROM, and it is not decoration.
   *
   * `"operator_supplied"` means the uploader gave the figure. `"rule_of_thumb"`
   * means nobody did and the server used 40% of collected rent — a real
   * underwriting convention, and still a number this product invented. NOI and
   * `capRateAtAskingPct` are both DERIVED from it, so without this field a
   * caller reading "cap rate 7.2%" cannot tell whether the expenses behind it
   * were counted or assumed.
   *
   * The constitution's rule is that no invented number may be presented as real,
   * and this module's siblings already show the shape of the answer:
   * `camReconciliation` refuses a fabricated pro-rata share and says why,
   * `computeDepositDeadline` returns `{ known: false, unknownReason }`, and
   * `nextPaymentVerdict` returns the REASON for every blank. Disclosure rather
   * than refusal is right here — the rule of thumb IS how the first pass at a
   * park is underwritten — but disclosure has to actually reach the caller.
   */
  opExpenseBasis: "operator_supplied" | "rule_of_thumb";
  /** The fraction of collected rent assumed, when the basis is the rule of thumb. */
  opExpenseAssumedPctOfCollected: number | null;
  noiMonthlyCents: number;
  noiAnnualCents: number;
  capRateAtAskingPct: number | null;
}

/** The convention, named once so the response and the disclosure cannot disagree. */
const OPEX_RULE_OF_THUMB_PCT = 0.4;

export function computeNoi(parsed: z.infer<typeof rentRollSchema>, askingPriceCents: number | null): NoiSnapshot {
  const occupied = parsed.units.filter((u) => !u.isVacant);
  const grossPotential = parsed.units.reduce((s, u) => s + u.rentCents, 0);
  const collected = occupied.reduce((s, u) => s + u.rentCents, 0);
  const vacancyAdj = parsed.vacancyRate !== undefined
    ? Math.round(grossPotential * parsed.vacancyRate)
    : grossPotential - collected;
  // The operator's figure if there is one; otherwise the convention, and the
  // basis is reported alongside so the two can never be mistaken for each other.
  const operatorOpex = parsed.monthlyOpExpenseEstimateCents;
  const opex = operatorOpex ?? Math.round(collected * OPEX_RULE_OF_THUMB_PCT);
  // MF-DEF-1 cure — ONE basis, vacancy subtracted ONCE. NOI is computed on
  // the gross-potential (EGI) basis in both cases:
  //   NOI = grossPotential − vacancyAdj − opex
  // With no explicit vacancyRate, vacancyAdj IS grossPotential − collected,
  // so this reduces exactly to collected − opex (the walked hand-check:
  // 585000 − 234000 = 351000). The previous form, collected − vacancyAdj −
  // opex, removed the vacant units' rent twice — once by starting from
  // collected (which already excludes them) and again as the adjustment —
  // understating the walked roll's NOI by the full $3,000.00 adjustment.
  // With an explicit vacancyRate, vacancyAdj = round(grossPotential × rate)
  // is the assumed vacancy loss, subtracted once from gross potential; the
  // opEx rule of thumb stays 40% of actual collected rent, as labelled.
  const noiMonthly = grossPotential - vacancyAdj - opex;
  const noiAnnual = noiMonthly * 12;
  const capRate = askingPriceCents && askingPriceCents > 0
    ? noiAnnual / askingPriceCents
    : null;
  return {
    unitCount: parsed.units.length,
    occupiedCount: occupied.length,
    vacantCount: parsed.units.length - occupied.length,
    grossPotentialRentMonthlyCents: grossPotential,
    collectedRentMonthlyCents: collected,
    vacancyAdjMonthlyCents: vacancyAdj,
    opExpenseMonthlyCents: opex,
    opExpenseBasis: operatorOpex !== undefined ? "operator_supplied" : "rule_of_thumb",
    opExpenseAssumedPctOfCollected:
      operatorOpex !== undefined ? null : OPEX_RULE_OF_THUMB_PCT,
    noiMonthlyCents: noiMonthly,
    noiAnnualCents: noiAnnual,
    capRateAtAskingPct: capRate !== null ? Math.round(capRate * 10000) / 100 : null,  // pct, 2dp
  };
}

export function registerRentRollImportRoutes(app: Express): void {
  app.post("/api/parcels/:id/rent-roll/preview", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = parseInt(routeParam(req.params.id), 10);
      const parsed = rentRollSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [prop] = await db.select({
        id: properties.id, listPrice: properties.listPrice, marketValue: properties.marketValue,
        status: properties.status, soldDate: properties.soldDate,
      }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!prop) return Errors.notFound(res, "Parcel");

      const askingCents = prop.listPrice
        ? Math.round(parseFloat(prop.listPrice) * 100)
        : prop.marketValue
          ? Math.round(parseFloat(prop.marketValue) * 100)
          : null;

      const noi = computeNoi(parsed.data, askingCents);
      const rowsLeftOut = await rowsToBeLeftOut({
        organizationId: orgId,
        propertyId: propId,
        units: parsed.data.units,
        today: zoneTodayIso(req.organization?.timezone),
        sale: propertySaleOf(prop, req.organization?.timezone),
      });
      return res.json({ noi, units: parsed.data.units, rowsLeftOut });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.post("/api/parcels/:id/rent-roll/import", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const propId = parseInt(routeParam(req.params.id), 10);
      const parsed = rentRollSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [prop] = await db.select().from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!prop) return Errors.notFound(res, "Parcel");

      const sale = propertySaleOf(prop, req.organization?.timezone);
      const summary = await db.transaction(async (tx) => {
        let createdUnits = 0;
        let existingUnits = 0;
        let createdTenants = 0;
        let createdLeases = 0;
        let existingLeases = 0;
        let createdCharges = 0;
        let monthAlreadyPaidLeases = 0;
        let futureStartLeases = 0;
        let partialPeriodLeases = 0;
        let endedLeases = 0;
        let soldPropertyLeases = 0;
        let vacantRows = 0;
        const skippedRows: SkippedRow[] = [];
        const rowsLeftOut: RowLeftOut[] = [];
        const activeLeasesCreated: Array<{ leaseId: string; unit: string }> = [];

        for (const [index, u] of parsed.data.units.entries()) {
          // ONE normalisation, shared with the lease/unit writers. See
          // `normalizeUnitLabel` in server/routes-rentals.ts.
          const label = normalizeUnitLabel(u.unit);
          // The importer no longer silently drops rows. It used to open this
          // loop with `if (u.isVacant) continue;`, so a vacant unit left NO
          // record anywhere — the seller hands over the building's complete
          // unit list and we threw away exactly the rows that make occupancy
          // real. Every row now becomes a `rental_units` row; only the
          // lease/tenant/charge writes below are conditional on occupancy.
          //
          // status is 'active' for every imported row: vacant means "rentable
          // and empty", NOT 'offline'. Only an operator can tell us a unit is
          // out of service, and inferring it from a blank tenant name would
          // quietly erase the vacancy from the denominator again.
          const insertedUnits = await tx.insert(rentalUnits).values({
            organizationId: orgId,
            propertyId: propId,
            label,
            // Set on CREATE only — a conflict below leaves the operator's own
            // kind alone rather than resetting a park's pads to 'unit'.
            kind: u.kind ?? parsed.data.unitKind,
            status: "active",
            // Asking rent, ONLY from vacant rows. On an occupied row
            // `rentCents` is what the sitting tenant pays — in-place rent is
            // not market rent, and copying it here would invent an asking
            // price nobody quoted (and corrupt loss-to-lease). Occupied units
            // keep a null market rent until an operator sets one.
            marketRentCents: u.isVacant && u.rentCents > 0 ? u.rentCents : null,
            notes: "Imported from seller's rent roll at acquisition.",
            // Idempotent on re-import: the (org, property, label) unique index
            // absorbs the second run, so a re-upload neither duplicates a unit
            // nor clobbers operator edits to beds/baths/market rent/status.
            // Same pattern as the rentCharges insert below.
          }).onConflictDoNothing().returning({ id: rentalUnits.id });

          let unitId: string;
          if (insertedUnits.length > 0) {
            unitId = insertedUnits[0].id;
            createdUnits++;
          } else {
            // Conflict — the unit already exists. Read its id so the lease
            // still joins to the operator's row rather than orphaning.
            const [existing] = await tx.select({ id: rentalUnits.id })
              .from(rentalUnits)
              .where(and(
                eq(rentalUnits.organizationId, orgId),
                eq(rentalUnits.propertyId, propId),
                eq(rentalUnits.label, label),
              ));
            if (!existing) {
              // Only reachable if the conflict came from something other than
              // the (org, property, label) index. This used to `continue` on a
              // logger.warn alone: for an OCCUPIED row that dropped the tenant,
              // the lease AND the charge, while every returned counter stayed
              // silent — the API reported success over numbers that did not add
              // up to the payload. Count it and hand it back with a reason.
              logger.warn("[BH-5] rent roll: unit insert conflicted but no matching unit found", {
                orgId, propId, label,
              });
              rowsLeftOut.push(leftOut(index, label, "unit_unresolved"));
              skippedRows.push({
                unit: label,
                reason: "unit_unresolved",
                message:
                  "The unit row could not be created or found, so no tenant, lease or rent charge was written for this line. " +
                  "Nothing about it was imported — re-upload this row once the conflict is resolved.",
              });
              continue;
            }
            unitId = existing.id;
            existingUnits++;
          }

          if (u.isVacant) {
            // Not a skip: the unit persisted above, which is the whole point of
            // carrying vacant lines. There is simply no tenancy to write.
            vacantRows++;
            continue;
          }

          if (!u.tenantFirst && !u.tenantLast) {
            // An occupied line with nobody on it. The unit is saved, but the
            // tenancy is NOT — say so rather than let the caller assume their
            // occupied row became a lease.
            rowsLeftOut.push(leftOut(index, label, "no_tenant_identity"));
            skippedRows.push({
              unit: label,
              reason: "no_tenant_identity",
              message:
                "Row is marked occupied but carries no tenant first or last name, so no tenant or lease was created. " +
                "The unit itself was saved and will show as vacant until a lease is added.",
            });
            continue;
          }

          // ── RE-IMPORT: what is idempotent here, and what deliberately is not.
          //
          // The unit insert has always been conflict-guarded. Nothing below it
          // was, so a second upload of the same roll created a second ACTIVE
          // lease on every unit (two active tenancies on one unit — which the
          // occupancy LATERAL then has to de-duplicate to stay under 100%) plus
          // a duplicate tenant per row. The endpoint called itself idempotent
          // while doing that.
          //
          // DECISION: guard the TENANCY, not the person.
          //
          //   * A unit that already carries an active lease is left completely
          //     alone — no tenant, no lease, no charge — and counted as
          //     `existingLeases`. A rent roll is a snapshot of who is sitting
          //     in the building; re-uploading the same snapshot asserts the same
          //     tenancy, not a second one. This is the case that was corrupting
          //     data, and it is now a no-op.
          //
          //   * PEOPLE are still never de-duplicated, and that is deliberate.
          //     There is no natural key for a human: matching on name would
          //     merge two different Maria Lopezes into one tenant record, and
          //     matching on email would miss the majority of rent rolls, which
          //     carry no email at all. Merging the wrong two people is a far
          //     worse failure than a duplicate row, so we refuse to guess. The
          //     path that reaches an insert is now the genuinely new-tenancy
          //     path: a unit with no active lease.
          //
          //   * A re-import onto a unit whose lease has ENDED therefore does
          //     create a new tenant + lease. That is correct — a new tenancy in
          //     the same unit is a new tenancy — and the summary reports it.
          const today = zoneTodayIso(req.organization?.timezone);
          const { ended, startDate } = importedTerm(u, today);

          const [activeLease] = await tx.select({ id: rentalLeases.id })
            .from(rentalLeases)
            .where(and(
              eq(rentalLeases.organizationId, orgId),
              eq(rentalLeases.unitId, unitId),
              eq(rentalLeases.status, "active"),
            ));
          if (activeLease) {
            rowsLeftOut.push(leftOut(index, label, "unit_has_lease"));
            existingLeases++;
            continue;
          }
          // The same guard for an ENDED tenancy. An ended lease never holds
          // the unit, so the active-lease check above cannot see it, and a
          // re-upload of the same roll would add a second identical ended
          // lease and a second former tenant every time. An ended lease on
          // this unit with the same start and end IS the same tenancy.
          if (ended) {
            const [sameEnded] = await tx.select({ id: rentalLeases.id })
              .from(rentalLeases)
              .where(and(
                eq(rentalLeases.organizationId, orgId),
                eq(rentalLeases.unitId, unitId),
                eq(rentalLeases.status, "ended"),
                eq(rentalLeases.startDate, startDate),
                eq(rentalLeases.endDate, u.leaseEnd!),
              ));
            if (sameEnded) {
              rowsLeftOut.push(leftOut(index, label, "lease_recorded"));
              existingLeases++;
              continue;
            }
          }

          const [tenant] = await tx.insert(tenants).values({
            organizationId: orgId,
            // Honest: names are nullable (Wave 2 entity-tenant migration), so a
            // missing name part is stored as null — never a fabricated "(unknown)".
            firstName: u.tenantFirst ?? null,
            lastName: u.tenantLast ?? null,
            email: u.email || null,
            phone: u.phone ?? null,
            // The person on an ended lease is a former tenant, not a current one.
            status: ended ? "former" : "active",
            sourceChannel: "rent_roll_import",
          }).returning();
          createdTenants++;

          const [lease] = await tx.insert(rentalLeases).values({
            organizationId: orgId,
            propertyId: propId,
            unitId,
            // unitLabel stays alongside unitId — it is the denormalised display
            // copy 20+ readers still use. Writers set BOTH (shared/schema/rental.ts).
            unitLabel: label,
            // Derived from the dates (leaseHasEnded). Only an ACTIVE lease
            // makes its unit occupied, so an ended lease leaves it vacant.
            status: ended ? "ended" : "active",
            liabilityModel: "joint_and_several",
            startDate,
            endDate: u.leaseEnd ?? null,
            monthlyRentCents: u.rentCents,
            rentDueDayOfMonth: 1,
            securityDepositCents: u.securityDepositCents ?? 0,
            petDepositCents: 0,
            isSection8: false,
            state: parsed.data.state.toUpperCase(),
            notes: ended && !u.leaseStart
              ? `${IMPORTED_LEASE_NOTE} The roll states no start date for this ended lease; its end date is recorded as its start.`
              : IMPORTED_LEASE_NOTE,
          }).returning();
          createdLeases++;
          if (!ended) activeLeasesCreated.push({ leaseId: lease.id, unit: label });

          await tx.insert(leaseTenants).values({
            organizationId: orgId,
            leaseId: lease.id,
            tenantId: tenant.id,
            rentSharePct: "1",
            isPrimary: true,
          });

          // Seed the current-month rent charge so the ledger isn't empty —
          // but only a month the lease actually owes in full
          // (importedMonthCharge). Each kind of month that is seeded nothing is
          // counted in the summary, so the caller can see why the charge count
          // is lower than the lease count.
          const planned = importedMonthCharge(u, today);
          let seed = planned.charge;
          if (planned.skip === "future") futureStartLeases++;
          else if (planned.skip === "partial") partialPeriodLeases++;
          else if (planned.skip === "ended") endedLeases++;
          if (seed && withheldBySale(seed.chargedForMonth, sale)) {
            // The property is marked sold: no new rent, here as in the daily job.
            seed = null;
            rowsLeftOut.push(leftOut(index, label, "property_sold"));
            soldPropertyLeases++;
          }
          if (seed) {
            const alreadyPaid = parsed.data.currentMonthRent === "already_paid";
            await tx.insert(rentCharges).values({
              organizationId: orgId,
              leaseId: lease.id,
              chargedForMonth: seed.chargedForMonth,
              dueDate: seed.dueDate,
              amountCents: alreadyPaid ? 0 : seed.amountCents,
              paidCents: 0,
              balanceCents: alreadyPaid ? 0 : seed.amountCents,
              ...(alreadyPaid && {
                voidedAt: clock.now(),
                voidedBy: userId,
                voidReason: PAID_BEFORE_IMPORT,
                voidedAmountCents: seed.amountCents,
                voidedLateFeeCents: 0,
              }),
            }).onConflictDoNothing();
            if (alreadyPaid) monthAlreadyPaidLeases++;
            else createdCharges++;
          }
        }

        return {
          createdUnits,
          existingUnits,
          createdTenants,
          createdLeases,
          existingLeases,
          createdCharges,
          monthAlreadyPaidLeases,
          futureStartLeases,
          partialPeriodLeases,
          endedLeases,
          soldPropertyLeases,
          vacantRows,
          skippedRowCount: skippedRows.length,
          skippedRows,
          rowsLeftOut,
          leadPaint: importedLeadPaint(prop, activeLeasesCreated),
        };
      });

      const askingCents = prop.listPrice
        ? Math.round(parseFloat(prop.listPrice) * 100)
        : prop.marketValue
          ? Math.round(parseFloat(prop.marketValue) * 100)
          : null;
      const noi = computeNoi(parsed.data, askingCents);

      logger.info("[BH-5] rent roll imported", {
        orgId, userId, propId,
        rowsSubmitted: parsed.data.units.length,
        createdUnits: summary.createdUnits,
        existingUnits: summary.existingUnits,
        createdTenants: summary.createdTenants,
        createdLeases: summary.createdLeases,
        existingLeases: summary.existingLeases,
        createdCharges: summary.createdCharges,
        monthAlreadyPaidLeases: summary.monthAlreadyPaidLeases,
        futureStartLeases: summary.futureStartLeases,
        partialPeriodLeases: summary.partialPeriodLeases,
        endedLeases: summary.endedLeases,
        soldPropertyLeases: summary.soldPropertyLeases,
        vacantRows: summary.vacantRows,
        skippedRowCount: summary.skippedRowCount,
        leadPaint: summary.leadPaint?.status ?? null,
      });
      // `rowsSubmitted` is returned so the caller can check the arithmetic
      // itself: units created + already-present + skipped must equal it.
      return res.status(201).json({
        ...summary,
        rowsSubmitted: parsed.data.units.length,
        noi,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });
}
