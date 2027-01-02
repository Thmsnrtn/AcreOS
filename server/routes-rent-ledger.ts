/**
 * Buy-and-hold vertical BH-3 — rent ledger + state-aware late-fee engine.
 *
 * Imelda §2.4-§2.5:
 *   "Anyone shipping landlord rent collection has to ship a state-rule
 *    engine, not just a templated email."
 *   "If Maria in Unit 3B owes \$1,400 and pays \$700 on the 5th and \$700
 *    on the 18th, my system needs to know that the first \$700 doesn't
 *    satisfy the rent and doesn't stop the late-fee clock unless I say so.
 *    In Texas, accepting partial rent after filing a notice to vacate can
 *    void the notice and force me to start over."
 *
 *   GET   /api/rent-charges/scheduled-preview   — what the schedule WOULD post
 *   POST  /api/rent-charges/generate-scheduled  — post it (operator-confirmed)
 *   GET   /api/leases/:id/ledger                — full ledger (charges + payments)
 *   POST  /api/leases/:id/payments              — record payment (multi-charge)
 *   POST  /api/leases/:id/rent-checkout         — card checkout on the landlord's
 *                                                 OWN Stripe account (P3-3)
 *   POST  /api/leases/:id/rent-checkout/verify  — post a completed checkout
 *   POST  /api/rent-charges/:id/void            — void a charge posted in error
 *   POST  /api/rent-charges/:id/charge-again    — charge a voided month again
 *   POST  /api/leases/:id/part-month-rent       — charge a part month as agreed
 *   POST  /api/rent-charges/:id/waive-late-fee  — waive the late fee on one
 *   GET   /api/rent-charges/:id/late-fee-proposal — propose, never charge
 *   GET   /api/rent/late-fee-proposals          — org-wide proposals
 *   POST  /api/rent-charges/:id/apply-late-fee  — charge a CONFIRMED proposal
 *   POST  /api/rent-charges/:id/legal-posture   — flip to notice_served / etc
 *   GET   /api/late-fee-rules                   — list seeded rules
 *   GET   /api/rent/aging                       — org-wide aging buckets
 *   GET   /api/rent-ledger/summary              — money received since <date>
 *   GET   /api/leases/:id/security-deposit      — deposit + statutory clock
 *   POST  /api/leases/:id/security-deposit      — add an amount left off the lease
 *   PATCH /api/leases/:id/security-deposit      — correct an amount typed wrong
 *   POST  /api/leases/:id/security-deposit/clock          — (re)start the clock
 *   POST  /api/leases/:id/security-deposit/disposition-letter — itemised letter
 *
 * Every line above is a route registered in this file's body. If a route is
 * ever removed, remove its line in the same edit: a header that advertises
 * endpoints which do not exist is the dishonesty this codebase keeps deleting.
 *
 * MONEY POSTURE — this file is first a LEDGER. The record-payment route
 * touches no payment processor and moves no funds; its rent_payment rows
 * record money the landlord received on their own rails. The one exception
 * is P3-3 (Tom's decision, 2026-11-16): the rent-checkout routes create a
 * card checkout that is a DIRECT charge on the landlord's OWN connected
 * Stripe account — scoped through prepareCustomerMoneyCall, which refuses
 * any platform-take key — so RangeMeridian still never holds rent, takes no cut,
 * and is never merchant of record (founder ruling "be the rail, not the
 * provider", 2026-07-29, unchanged). An org with no connected processor is
 * refused with a reason; there is no platform fallback. Copy must stay
 * honest about the split: "record what you received" for hand-received
 * money, "collected by <landlord>" for the checkout rail.
 */

import type { Express, Request, Response } from "express";
import { appOrigin } from "./utils/appOrigin";
import { z } from "zod";
import { formatCents } from "@shared/finance/cents";
import { and, eq, ne, asc, desc, sql, gt, gte, lte, inArray, isNull, isNotNull } from "drizzle-orm";
import { db } from "./db";
import {
  rentalLeases,
  rentalUnits,
  rentCharges,
  rentPayments,
  rentPaymentAllocations,
  lateFeeRules,
  securityDeposits,
  leaseTenants,
  tenants,
  properties,
  organizations,
  camExpensePools,
  camReconciliations,
  commercialSalesReports,
  leaseRentSchedule,
  propertyExpenses,
  meterReads,
  utilityBills,
  reservations,
  maintenanceTickets,
  RESERVATION_CHANNELS,
  RESERVATION_STATUSES,
} from "@shared/schema";
import type { LateFeeRule, RentalLease, RentalUnitStatus } from "@shared/schema";
import { windowNights } from "@shared/rental/strMetrics";
import { readStrMetrics } from "./services/rental/strMetricsRead";
import {
  computeStayPnl,
  allocateStayOperatingExpense,
  stayNightsBetween,
  type StayPnlReservationInput,
} from "@shared/rental/stayPnl";
import {
  parseLateFeeRuleRow,
  proposeLateFee,
  netOfLateFeesAlreadyCharged,
  noFeeOnTenantPart,
  proposeOnTenantPart,
  type LateFeeProposal,
  type LateFeeRuleData,
  type TenantPart,
} from "@shared/rental/lateFeeProposal";
import {
  lockRentLedger,
  recordRentPayment,
  PartialPaymentUnderNoticeError,
  type RentLedgerTx,
} from "./services/rental/paymentPosting";
import { voidRentPayment, RentPaymentVoidRefused, MONEY_BACK_ASKED_RULE, MONEY_BACK_RULE, MONEY_KEPT_RULE, isMoneyBack, isVoidReversal, voidOperationKey } from "./services/rental/paymentVoid";
import { askStripeWhatWentBack, bookRentMoneyBack } from "./services/rental/rentMoneyBack";
import { requireAdminOrAbove } from "./utils/permissions";
import {
  previewScheduledCharges,
  generateScheduledCharges,
} from "./services/rental/rentChargeGenerator";
import { postRentCheckoutPayment } from "./services/rental/rentCollection";
import {
  resolveOrgCardProcessor,
  buildRentCardCheckoutParams,
} from "./services/customerMoneyRouting";
import { readOwnCheckoutSession } from "./services/connectedAccountReads";
import { startDepositClock, resolveMoveOutDate } from "./services/rental/depositClock";
import { leaseLabels, leasesOnProperty, leasesOnSoldProperty, leasesPastEnd } from "./services/rental/leaseDirectory";
import { currentLeaseRents, leaseRentForMonths } from "./services/rental/leaseRent";
import { CHARGE_CORRECTION_REFUSALS, ChargeCorrectionRefused, chargeVoidedMonthAgain, voidRentCharge, waiveRentLateFee } from "./services/rental/chargeCorrections";
import { ledgerPartMonths, PartMonthRefused, postPartMonthRent } from "./services/rental/partMonthCharge";
import { correctDepositAmount, recordDepositAmount } from "./services/rental/depositAmount";
import { recordDepositReturn } from "./services/rental/depositReturn";
import { STATEMENT_DELIVERY_METHODS } from "@shared/rental/depositReturn";
import { chargeOwedOn } from "./services/rental/chargeOwedOn";
import { orgToday, zoneToday, zoneTodayIso } from "./utils/orgToday";
import {
  buildDispositionLetter,
  DispositionLetterBlockedError,
} from "./services/rental/depositDisposition";
import { computeDepositDeadline, depositDeadlineCountdown } from "@shared/regulatory/depositReturnRules";
import { tenantDisplayName } from "@shared/rental/tenantName";
import {
  PROPERTY_EXPENSE_CATEGORIES,
  type PropertyExpenseCategory,
} from "@shared/rental/propertyExpense";
import {
  computeCamReconciliation,
  renderCamStatementMarkdown,
  monthsInPeriod,
  resolveCamEstimatedBilled,
  findCamDoubleRecovery,
  camPoolActual,
  looksLikeOccupancy,
  occupancyQuestion,
} from "@shared/rental/camReconciliation";
import { camBilledOnSomeLeasesOnly, camLeaseForPeriod, camTenancy } from "@shared/rental/camTenancy";
import { computePercentageRent } from "@shared/rental/percentageRent";
import { sumEffectiveBaseRentOverPeriod } from "@shared/rental/rentEscalation";
import {
  computeLotRentSplit,
  type LotRentLeaseInput,
} from "@shared/rental/lotRentSplit";
import {
  computeUtilityBillback,
  isRateReadable,
  pairPeriodReads,
  renderUtilityBillbackStatement,
  renderPadStatement,
  type UtilityKind,
  type SubmeterPadInput,
  type RubsPadInput,
} from "@shared/rental/utilityBillback";
import { computeCommercialLateFee } from "@shared/rental/commercialLateFee";
import { computePerSqftMetrics } from "@shared/rental/perSqft";
import { POST_PART_MONTH_HOW } from "@shared/rental/rentSchedule";
import type Stripe from "stripe";
import { PAYMENT_UNCONFIRMED } from "@shared/notes/borrowerPortalView";
import type { AuthenticatedRequest } from "./types/request";
import { getOrganization, getOrganizationId, getUserId } from "./types/request";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { Errors, sendError } from "./utils/errors";
import { storage } from "./storage";
import { refusedOr } from "./utils/refusedOr";
import { openRentCheckout, RentCheckoutRefused, rentToCollect, withdrawRentCheckout } from "./services/rental/rentCheckoutLink";
import { hasHousingAuthorityPart, loadTenantParts, tenantShareOf } from "./services/rental/tenantShare";
import { recordSalesReport, removeSalesReport, SalesReportRefused } from "./services/rental/salesReports";
import { RecordInUse, removeMeterRead, removeRentStep } from "./services/rental/recordRemoval";
import { listed, overlappingReports, periodName, type SalesPeriod } from "@shared/rental/salesPeriods";
import { landlordOfRentReturn, renderRentReturnPage, rentReturnUrl } from "./services/rental/rentReturnPage";
import { logger } from "./utils/logger";

// Audit Wave 1 (buy_and_hold beta→core): the landlord rent-receipt template never
// ran because nothing emitted rent.received. This fires it, SECOND, right after
// the pre-existing payment.received emit — both for one payment, on purpose (the
// generic money lane vs. the landlord receipt lane). Fire-and-forget — see
// services/rentalEvents.ts.
import { emitRentReceived, emitRentPaymentReceived } from "./services/rentalEvents";
// STR Wave A: a reservation's status→"checked_out" transition fires
// reservation.checkout on the PATCH /api/reservations/:id/status seam below.
// Fire-and-forget — see services/strEvents.ts.
import { emitReservationCheckout } from "./services/strEvents";
import { isCalendarDate } from "@shared/dates/calendar";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

// ----------------------------------------------------------------------------
// Validation
// ----------------------------------------------------------------------------

// NOTE — `POST /api/leases/:id/rent-charges/seed` was DELETED here (2026-07-30)
// rather than kept alongside the scheduled generator. It was a second, worse
// charge-creation path: it snapped to "first of next month", generated a fixed
// N months regardless of the lease's own start and end dates (so it would post
// rent for months after the tenancy ended), and had zero callers anywhere in
// the repo. `GET /api/rent-charges/scheduled-preview` +
// `POST /api/rent-charges/generate-scheduled` do the same job from the lease's
// real schedule, idempotently, and refuse to invent a prorated partial period.
// One way rent gets onto the ledger.

const paymentSchema = z.object({
  amountCents: z.coerce.number().int().nonnegative(),
  receivedAt: z.string(),
  method: z.string().optional(),
  referenceNumber: z.string().optional(),
  payorType: z.enum(["tenant", "hap"]).default("tenant"),
  payorTenantId: z.string().uuid().optional(),
  acceptedDespitePartial: z.boolean().default(false),
  notes: z.string().optional(),
});

const postureSchema = z.object({
  legalPosture: z.enum(["ok", "late", "notice_served", "eviction_filed"]),
  notes: z.string().optional(),
});

/**
 * YYYY-MM-DD, validated rather than coerced — a bad date must not become one.
 *
 * THE `.refine` IS WHAT MAKES THAT SENTENCE TRUE. The regex alone is a SHAPE
 * test: `"2026-02-30"` passed it, reached `startDepositClock` as a move-out
 * override, and `new Date("2026-02-30T00:00:00.000Z")` is March 2nd — so the
 * statutory security-deposit return deadline landed two days late, on an
 * obligation that carries penalties for being late. The sentence above described
 * a guarantee the code did not provide.
 */
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date")
  .refine((v) => isCalendarDate(v), "That date does not exist");

const scheduledPreviewSchema = z.object({
  /** Generate periods whose month starts on or before this. Default: today. */
  throughDate: isoDate.optional(),
  leaseId: z.string().uuid().optional(),
});

const generateScheduledSchema = scheduledPreviewSchema.extend({
  /**
   * The first month to post (YYYY-MM-01), picked on the Rent due card. The only
   * way to post months from before the ledger's first one, and for one lease at
   * a time, so a whole account is never back-filled in one call.
   */
  fromMonth: isoDate.regex(/-01$/, "Use the first day of the month.").optional(),
}).refine((b) => !b.fromMonth || b.leaseId, { path: ["leaseId"], message: "Choose one lease to post earlier months for." });

// P3-3 rent collection: create a card checkout for what the lease still owes.
// Amount omitted ⇒ the full derived outstanding across every open charge, or on
// a subsidised lease the tenant's own part of it (services/rental/tenantShare.ts).
const rentCheckoutSchema = z.object({
  amountCents: z.number().int().positive().optional(),
});

const rentCheckoutVerifySchema = z.object({
  sessionId: z.string().min(1),
});

/**
 * A late fee is a PROPOSAL until an operator confirms the exact figure. When
 * `confirmFeeCents` is supplied it must equal the figure the server proposes,
 * so nobody can confirm an amount they were never shown; the caller that omits
 * it is trusted to have shown the proposal itself (the /rent-roll dialog does)
 * and gets the server's capped figure.
 */
const applyLateFeeSchema = z.object({
  confirmFeeCents: z.coerce.number().int().nonnegative().optional(),
});

const depositClockSchema = z.object({
  /** Override the resolved trigger date (e.g. keys came back later). */
  moveOutDate: isoDate.optional(),
});

/** The whole record every time, so sending it again corrects it; all blank removes it. */
const depositReturnSchema = z.object({
  returned: z.object({ on: isoDate, amountCents: z.number().int().positive() }).nullable(),
  statement: z.object({ on: isoDate, method: z.enum(STATEMENT_DELIVERY_METHODS).nullable() }).nullable(),
  kept: z.array(z.object({
    description: z.string().trim().min(1, "Say what this amount was kept for.").max(500),
    amountCents: z.number().int().positive(),
    category: z.string().max(100).optional(),
  })).max(50),
});

const dispositionLetterSchema = z.object({
  /** The date the letter is dated. Default: today. */
  letterDate: isoDate.optional(),
  /** Tenant-supplied forwarding address, when one was recorded. */
  forwardingAddress: z.string().max(500).optional(),
});

// ----------------------------------------------------------------------------
// Commercial → core (Wave 4) — operator data-entry schemas.
// ----------------------------------------------------------------------------
// Every field below is an OPERATOR-SUPPLIED fact. Nothing here computes a cap
// rate, a CAM true-up or a percentage-rent overage — those are the later-stage
// engines. Basis-point fields are bounded [0, 10000] (0–100%). Money is integer
// cents. Dates are validated YYYY-MM-DD (isoDate), never coerced.
const bpField = z.number().int().min(0).max(10000);
const centsField = z.number().int().min(0);

/** The additive commercial-term columns on a lease. All optional; explicit null clears. */
const commercialTermsSchema = z.object({
  rentableSqft: z.number().int().positive().nullable().optional(),
  leaseType: z.enum(["gross", "nnn", "modified_gross"]).nullable().optional(),
  camProRataBps: bpField.nullable().optional(),
  camEstimateMonthlyCents: centsField.nullable().optional(),
  camBaseYearStopCents: centsField.nullable().optional(),
  pctRentBps: bpField.nullable().optional(),
  pctRentBreakpointType: z.enum(["natural", "artificial"]).nullable().optional(),
  pctRentArtificialBreakpointCents: centsField.nullable().optional(),
  pctRentFrequency: z.enum(["monthly", "quarterly", "annual"]).nullable().optional(),
  lateFeeType: z.enum(["flat", "pct_of_overdue", "per_diem", "none"]).nullable().optional(),
  lateFeeFlatCents: centsField.nullable().optional(),
  lateFeePctBps: bpField.nullable().optional(),
  lateFeeGraceDays: z.number().int().min(0).max(365).nullable().optional(),
  lateFeeMaxCents: centsField.nullable().optional(),
  lateFeePerDayCents: centsField.nullable().optional(),
});

/** A CAM recoverable-pool definition (which Schedule-E categories, the gross-up, caps). */
const camPoolSchema = z.object({
  poolKind: z.enum(["cam", "property_tax", "insurance", "all_in"]),
  periodStart: isoDate,
  periodEnd: isoDate,
  // The recoverable set is asserted against the canonical Schedule-E vocabulary —
  // a category outside PROPERTY_EXPENSE_CATEGORIES is a client error, not silently kept.
  recoverableCategories: z
    .array(z.enum([...PROPERTY_EXPENSE_CATEGORIES] as [string, ...string[]]))
    .min(1),
  totalRentableSqft: z.number().int().positive().nullable().optional(),
  adminFeeBps: bpField.nullable().optional(),
  // Added on top of the recorded costs (5 = 5% more), never an occupancy to reach.
  grossUpPct: z.number().min(0).max(100).nullable().optional(),
  /** The landlord was asked about a figure that reads like an occupancy, and meant it. */
  grossUpConfirmed: z.boolean().optional(),
  capNote: z.string().max(2000).nullable().optional(),
  exclusionNote: z.string().max(2000).nullable().optional(),
  status: z.enum(["draft", "reconciling", "reconciled"]).optional(),
});

const camCostsQuery = z.object({
  from: isoDate,
  to: isoDate,
  categories: z.string().transform((c) => c.split(",")).pipe(
    z.array(z.enum([...PROPERTY_EXPENSE_CATEGORIES] as [string, ...string[]])).min(1),
  ),
});

/** A property's recorded expenses over a period, as the CAM engine reads them. */
async function camExpenseRows(organizationId: number, propertyId: number, from: string, to: string) {
  const rows = await db
    .select({
      category: propertyExpenses.category,
      amountCents: propertyExpenses.amountCents,
      isOperating: propertyExpenses.isOperating,
      incurredOn: propertyExpenses.incurredOn,
    })
    .from(propertyExpenses)
    .where(and(
      eq(propertyExpenses.organizationId, organizationId),
      eq(propertyExpenses.propertyId, propertyId),
      gte(propertyExpenses.incurredOn, from),
      lte(propertyExpenses.incurredOn, to),
    ));
  return rows.map((r) => ({ ...r, amountCents: Number(r.amountCents) }));
}

/**
 * Generate a CAM reconciliation (the engine path — the only writer of
 * cam_reconciliations). `estimatedBilledCents` is the landlord's OWN stated total
 * of the CAM estimates billed over the period; it is used only when the ledger
 * carries no CAM charges for the period, and with neither the engine refuses.
 *
 * DELETED (W2-COMMERCIAL, 2026-11-06): the Stage-1 `POST
 * /api/cam-pools/:poolId/reconciliations` writer and its schema. It stored
 * typed-in figures — a pool actual, a share, a "balance due" — with no relation
 * to the expense ledger and no check that the delta was the share minus the
 * billed amount, under the same (pool, lease) row the engine writes. It was a
 * bridge until the engine existed; the engine exists, so it went.
 */
const camGenerateSchema = z.object({
  leaseId: z.string().min(1),
  estimatedBilledCents: centsField.nullable().optional(),
});

/** The tenant's reported gross sales for a period — the percentage-rent input. */
const salesReportSchema = z.object({
  periodStart: isoDate,
  periodEnd: isoDate,
  grossSalesCents: centsField,
  reportedBy: z.string().max(200).nullable().optional(),
  reportSource: z.enum(["tenant_statement", "operator_entered", "amended"]).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

/** One rent-escalation step. The rent for a month is computed FROM the applicable step. */
const rentScheduleStepSchema = z
  .object({
    effectiveMonth: isoDate,
    stepType: z.enum(["fixed_amount", "fixed_pct", "cpi"]),
    amountCents: centsField.nullable().optional(),
    pctBps: bpField.nullable().optional(),
    cpiIndexBase: z.number().positive().nullable().optional(),
    cpiIndexCurrent: z.number().positive().nullable().optional(),
    cpiIndexName: z.string().max(200).nullable().optional(),
    cpiIndexPublishedOn: isoDate.nullable().optional(),
    floorPctBps: bpField.nullable().optional(),
    ceilingPctBps: bpField.nullable().optional(),
  })
  // The discriminating field for each step type must actually be present — a
  // 'fixed_amount' step with no amount, or a 'fixed_pct' with no rate, is not a
  // schedulable step. CPI needs both anchor values to index against.
  .refine((s) => s.stepType !== "fixed_amount" || s.amountCents != null, {
    message: "fixed_amount step requires amountCents",
    path: ["amountCents"],
  })
  .refine((s) => s.stepType !== "fixed_pct" || s.pctBps != null, {
    message: "fixed_pct step requires pctBps",
    path: ["pctBps"],
  })
  .refine(
    (s) => s.stepType !== "cpi" || (s.cpiIndexBase != null && s.cpiIndexCurrent != null),
    { message: "cpi step requires cpiIndexBase and cpiIndexCurrent", path: ["cpiIndexBase"] },
  );

// ----------------------------------------------------------------------------
// Mobile-home core (Stage 2) — operator data-entry + compute-only schemas.
// ----------------------------------------------------------------------------
// Every field is an OPERATOR-SUPPLIED fact. Nothing here fabricates a POH/TOH
// flag, a meter read, a utility rate or an allocation — the split/billback
// engines refuse rather than guess. Money posture (be the rail, not the
// provider): the billback route COMPUTES and FREEZES a proposed statement; it
// posts no rent_charge and moves no money.
const utilityKindEnum = z.enum(["water", "sewer", "trash", "electric", "gas"]);

/** The chattel-title RECORD path — operator-asserted, no registry verification implied. */
const mobileHomeUnitSchema = z.object({
  homeOwnership: z.enum(["park_owned", "tenant_owned"]).nullable().optional(),
  chattelTitleType: z.enum(["dmv_vin", "real_property"]).nullable().optional(),
  chattelVin: z.string().max(64).nullable().optional(),
  chattelTitleStatus: z.string().max(120).nullable().optional(),
  chattelTitleNotes: z.string().max(2000).nullable().optional(),
});

/** A submeter reading for a pad — a recorded meter face, never inferred. */
const meterReadSchema = z.object({
  utilityKind: utilityKindEnum,
  readOn: isoDate,
  reading: z.number().finite().nonnegative(),
  notes: z.string().max(2000).nullable().optional(),
});

/**
 * A utility pass-through billback to compute + freeze. SUBMETER needs a rate and
 * reads the pads' meter_reads; RUBS needs a master bill and a basis (occupants
 * supplied per-pad, sqft from the unit record, equal trivial). Refuse-not-
 * fabricate is enforced by the engine; the route writes nothing on refusal.
 */
const utilityBillbackSchema = z
  .object({
    utilityKind: utilityKindEnum,
    periodStart: isoDate,
    periodEnd: isoDate,
    method: z.enum(["submeter", "rubs", "fixed_share"]),
    // submeter: part of a cent is allowed, because utilities price below one
    ratePerUnitCents: z
      .number()
      .min(0, "Enter a rate of $0 or more.")
      .max(1_000_000, "Enter a rate of $10,000 or less per meter unit.")
      .refine(isRateReadable, "Enter the rate with six decimals of a dollar or fewer, like 0.125.")
      .nullable()
      .optional(),
    // rubs
    masterBillCents: z.number().int().min(0).nullable().optional(),
    basis: z.enum(["equal", "occupants", "sqft"]).nullable().optional(),
    occupantsByUnitId: z.record(z.string(), z.number().int().min(0)).optional(),
    // fixed_share: each pad's recorded share of the bill, in basis points (10000 = 100%)
    fixedShareBpsByUnitId: z.record(z.string(), z.number().int().min(0).max(10_000)).optional(),
  })
  .refine((b) => b.method !== "submeter" || b.ratePerUnitCents != null, {
    message: "submeter billback requires ratePerUnitCents",
    path: ["ratePerUnitCents"],
  })
  .refine((b) => b.method === "submeter" || b.masterBillCents != null, {
    message: "this billback method requires masterBillCents",
    path: ["masterBillCents"],
  })
  .refine((b) => b.method !== "rubs" || b.basis != null, {
    message: "rubs billback requires a basis",
    path: ["basis"],
  });

// ----------------------------------------------------------------------------
// Short-term-rental (STR) — nightly-stay reservations (STR Wave A).
// ----------------------------------------------------------------------------
// RECORD-ONLY. Every money field below is a figure the operator RECORDS off
// their OWN channel payout (or their own CSV export) — never collected here.
// `channel` is a recorded LABEL, not a live OTA sync. There is no
// market/dynamic suggested nightly rate (residential-comps hard-stop + no
// vendor). Cents fields are nullable — an unrecorded amount stays unset, never
// a fabricated 0. The writers no longer take a per-stay "set nightly rate": its
// only reader, the pricing route, was deleted 2026-11-06 (W2-STR; see the STR
// route block below), so the column is left unwritten rather than fed.
const reservationChannelEnum = z.enum(RESERVATION_CHANNELS);
const reservationStatusEnum = z.enum(RESERVATION_STATUSES);
const strCentsField = z.coerce.number().int().min(0).nullable().optional();

/** Record one STR stay by hand (the writer). */
const reservationRecordSchema = z.object({
  unitId: z.string().uuid().nullable().optional(),
  guestName: z.string().max(200).nullable().optional(),
  channel: reservationChannelEnum.nullable().optional(),
  checkIn: isoDate,
  checkOut: isoDate,
  grossBookingCents: strCentsField,
  channelFeeCents: strCentsField,
  cleaningFeeCents: strCentsField,
  taxesCents: strCentsField,
  payoutCents: strCentsField,
  status: reservationStatusEnum.optional(),
  notes: z.string().max(2000).nullable().optional(),
});

/**
 * One row of an operator's OWN Airbnb/VRBO CSV export, parsed CLIENT-SIDE and
 * posted as JSON (the same posture as the rent-roll importer — no vendor API).
 * The assumed CSV columns map to these fields: guest name, check-in, check-out,
 * (optional) listing/unit label, gross/earnings, host/channel fee, cleaning fee,
 * taxes and net payout — all money in integer cents. Unmapped columns are simply
 * absent, and an absent amount stays null (never a fabricated 0).
 */
const reservationImportRowSchema = z.object({
  guestName: z.string().max(200).nullable().optional(),
  /** An operator's listing/unit label; resolved to an EXISTING rental_units row, else left null (no unit is invented). */
  unitLabel: z.string().max(64).nullable().optional(),
  channel: reservationChannelEnum.nullable().optional(),
  checkIn: isoDate,
  checkOut: isoDate,
  grossBookingCents: strCentsField,
  channelFeeCents: strCentsField,
  cleaningFeeCents: strCentsField,
  taxesCents: strCentsField,
  payoutCents: strCentsField,
});

const reservationImportSchema = z.object({
  /** The channel this export came from — applies to any row that omits its own. */
  channel: reservationChannelEnum.default("other"),
  rows: z.array(reservationImportRowSchema).min(1).max(500),
});

const reservationStatusUpdateSchema = z.object({
  status: reservationStatusEnum,
});

/** The STR metrics window — [windowStart, windowEnd), both YYYY-MM-DD. */
const strMetricsQuerySchema = z.object({
  windowStart: isoDate,
  windowEnd: isoDate,
});

/**
 * Turnover generation (STR Wave B) — no external input; deterministic off the
 * property's recorded reservations. `statuses` optionally narrows which stays
 * get a turnover (default: every non-cancelled stay — a cancelled booking earns
 * no checkout, hence no turnover). Empty body is valid.
 */
const turnoverGenerateSchema = z.object({
  statuses: z.array(reservationStatusEnum).nonempty().optional(),
});

// ----------------------------------------------------------------------------
// Workflow payment events (Wave B — "wire the engine") live in
// services/rentalEvents.ts — the landlord lifecycle's ONE emit seam — since
// P3-3 gave the ledger a second posting path (rent checkout on the landlord's
// own Stripe account, services/rental/rentCollection.ts) and both paths must
// emit the identical `payment.received` from one implementation. This file
// imports `emitRentPaymentReceived` from there and re-exports the family
// below for its existing importers.
// ----------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days a charge due on `dueDate` is overdue as of `asOf`. Never negative. */
/** Why no rent link was made, said to the landlord. */
function answerRefusedRentLink(res: Response, refused: RentCheckoutRefused) {
  return sendError(res, refused.status, refused.status === 400 ? "BAD_REQUEST" : refused.reason.toUpperCase(), refused.message, {
    reason: refused.reason,
    ...(refused.outstandingCents === undefined ? {} : { outstandingCents: refused.outstandingCents }),
  });
}

export function daysOverdue(dueDate: string | null | undefined, asOf: Date): number | null {
  if (!dueDate) return null;
  const due = new Date(`${String(dueDate).slice(0, 10)}T00:00:00.000Z`).getTime();
  if (Number.isNaN(due)) return null;
  const today = new Date(`${asOf.toISOString().slice(0, 10)}T00:00:00.000Z`).getTime();
  const diff = Math.floor((today - due) / DAY_MS);
  return diff > 0 ? diff : 0;
}

export { buildRentPaymentEventData, daysLateForRentPayment, emitRentPaymentReceived } from "./services/rentalEvents";
export type { PostedRentPayment } from "./services/rentalEvents";

// ----------------------------------------------------------------------------
// Late fees — a PROPOSAL, computed from the late_fee_rules table seeded in BH-1
// by the one shared implementation (@shared/rental/lateFeeProposal).
// ----------------------------------------------------------------------------
// This route file used to carry its own `computeLateFee`, which rounded the
// statutory percentage cap (`Math.round`) instead of flooring it. One cent over
// a statutory cap is still over the cap, and the /rent-roll dialog showed the
// operator the SHARED module's (floored) figure while the server charged its
// own — two implementations of the same statute, differing by a cent, one of
// them shown and the other billed. There is now exactly one: the shared,
// floored, cap-respecting proposer, used by both sides.

/**
 * How the unit count behind a statutory cap was arrived at. The cap is a legal
 * figure, so the operator is owed the provenance of the number it keyed off —
 * "counted from your inventory" and "the least it could possibly be" are not
 * the same claim and must not render identically.
 *
 *  - `modelled_units`      — counted from `rental_units`. EXACT, so the statute
 *                            is applied as written, one branch, no hedge.
 *  - `lease_derived_floor` — no units are modelled at this property, so the
 *                            only ground truth is the number of DISTINCT units
 *                            this org has ever put on a lease there. A FLOOR,
 *                            never a count, and treated as such.
 */
export type UnitCountBasis = "modelled_units" | "lease_derived_floor";

export interface PropertyUnitCount {
  count: number;
  basis: UnitCountBasis;
  /**
   * What the count WOULD have been from lease history alone. Populated only
   * for `modelled_units`, where it is the reference point for disclosing that
   * an exact count moved the fee. Absent for `lease_derived_floor`, where it
   * would simply repeat `count`.
   */
  leaseDerivedFloor?: number;
}

/**
 * Which unit statuses count toward the STATUTORY unit count.
 *
 * `active` + `offline`, never `retired`. This is a legal judgement, not an
 * implementation detail. Tex. Prop. Code §92.019 keys its cap off how many
 * dwelling units the STRUCTURE contains, not off how many the landlord happens
 * to be able to rent this month: a unit gutted by a fire or held empty
 * mid-renovation is still a unit in the building, and the cap that applies to
 * the tenant next door must not move because a contractor is behind schedule.
 * `retired` is the opposite case — the slot no longer exists as a unit
 * (combined into its neighbour, demolished), so counting it would overstate the
 * structure and, in states where the larger-property percentage is the higher
 * one, overcharge.
 *
 * Deliberately a DIFFERENT denominator from the occupancy one, which excludes
 * `offline` (see `rentalUnits.status` in shared/schema/rental.ts). Two
 * questions, two denominators, on purpose — folding them together is how one of
 * the two numbers starts lying.
 */
export const STATUTORY_UNIT_STATUSES: readonly RentalUnitStatus[] = ["active", "offline"];

/**
 * A FLOOR on the property's unit count, derived from lease data only.
 *
 * The fallback for a property whose units are not modelled. `properties` has no
 * unit_count column, so the only ground truth left is the number of DISTINCT
 * units this org has ever put on a lease at the property — a floor on the true
 * count. `proposeLateFee` treats a floor under 4 as "unknowable" and computes
 * BOTH branches, charging the lower.
 *
 * Behaviour here is deliberately UNCHANGED by the units table. Charging a
 * tenant more because a landlord has not finished entering their inventory
 * would be the platform billing someone for its own missing data.
 */
async function leaseDerivedUnitCountFloor(orgId: number, propertyId: number): Promise<number> {
  const unitCountRow = await db.execute(sql`
    SELECT COUNT(DISTINCT COALESCE(unit_label, ''))::int AS c
    FROM rental_leases
    WHERE property_id = ${propertyId}
      AND organization_id = ${orgId}
  `);
  // drizzle's execute() result shape is driver-dependent (node-postgres wraps
  // rows in `.rows`; others return the array directly). Narrowed to a precise
  // row shape rather than `as any`: this figure picks the statutory late-fee
  // cap, and an untyped hop is exactly where a mispriced charge hides.
  const rows: Array<{ c?: number }> = Array.isArray(unitCountRow)
    ? (unitCountRow as unknown as Array<{ c?: number }>)
    : ((unitCountRow as unknown as { rows?: Array<{ c?: number }> }).rows ?? []);
  return Math.max(1, Number(rows[0]?.c ?? 0) || 0);
}

/**
 * The property's unit count for statutory purposes, WITH the provenance of the
 * figure.
 *
 * A real `rental_units` table now exists, so for any property whose units are
 * modelled the count is EXACT rather than a floor, and the statute can be
 * applied as written instead of hedged. Properties that have not been modelled
 * fall back to the lease-derived floor, byte-for-byte as before.
 */
async function unitCountForProperty(orgId: number, propertyId: number): Promise<PropertyUnitCount> {
  // Statuses come back rather than a `COUNT(*) FILTER (…)` so the status rule
  // above stays in TypeScript, next to the reasoning that justifies it, instead
  // of inside a SQL string — and so the read is fully typed end to end. This
  // figure picks a statutory late-fee cap, and an untyped hop is exactly where a
  // mispriced charge hides. Org-scoped, covered by
  // rental_units_org_property_idx, and memoised per property by the org-wide
  // proposals route.
  const unitRows = await db
    .select({ status: rentalUnits.status })
    .from(rentalUnits)
    .where(and(
      eq(rentalUnits.organizationId, orgId),
      eq(rentalUnits.propertyId, propertyId),
    ));

  const modelledCount = unitRows.filter((u) => STATUTORY_UNIT_STATUSES.includes(u.status)).length;
  if (modelledCount > 0) {
    // The floor is read even when an exact count is available. It costs one
    // indexed query and it is the only way the proposal can tell an operator
    // WHY a fee moved when their inventory landed — without it the disclosure
    // in `proposeLateFeeForUnitCount` is unreachable, which is this repo's
    // most common defect (built, then never wired to the thing that needs it).
    const leaseDerivedFloor = await leaseDerivedUnitCountFloor(orgId, propertyId);
    return { count: modelledCount, basis: "modelled_units", leaseDerivedFloor };
  }

  // Either nothing is modelled here, or every row is `retired`. A property with
  // no live units says nothing usable about the structure a sitting tenant is
  // living in, so fall back rather than assert a count of zero — an empty
  // inventory is missing data, and missing data is never a fact about a tenant.
  return {
    count: await leaseDerivedUnitCountFloor(orgId, propertyId),
    basis: "lease_derived_floor",
  };
}

/** A proposal that carries the unit figure — and its provenance — it keyed off. */
export interface UnitAwareLateFeeProposal extends LateFeeProposal {
  unitCount: number;
  unitCountBasis: UnitCountBasis;
}

/**
 * The whole unit-count decision, as a PURE function: count + basis + the state
 * rule in, capped proposal out. No DB, no clock — so the branch a tenant is
 * charged under is directly testable (tests/unit/rentalUnitCountForCap.test.ts).
 *
 * `modelled_units`      → the statutory branch the count actually selects,
 *                         exactly, with no both-branches hedge.
 * `lease_derived_floor` → today's behaviour, untouched: under 4 the true count
 *                         is unknowable, so both branches are computed and the
 *                         LOWER fee wins.
 */
export function proposeLateFeeForUnitCount(args: {
  rule: LateFeeRuleData | null;
  monthlyRentCents: number;
  daysLate: number;
  units: PropertyUnitCount;
  state: string;
  /**
   * What the lease-derived floor for this same property would be. Supplied by
   * the route so an exact count can be compared against what RangeMeridian would have
   * proposed while still ignorant — the disclosure in the ≥ 4 branch depends on
   * it. Omit and the comparison degrades to "no movement to report", which is
   * the safe reading for a caller that cannot compute the floor.
   */
  leaseDerivedFloor?: number;
}): UnitAwareLateFeeProposal {
  const { rule, monthlyRentCents, daysLate, units, state } = args;

  const stamp = (p: LateFeeProposal, note = ""): UnitAwareLateFeeProposal => ({
    ...p,
    explanation: note ? `${p.explanation}${note}` : p.explanation,
    unitCount: units.count,
    unitCountBasis: units.basis,
  });

  // What RangeMeridian proposes when this same figure is read as a FLOOR — i.e. exactly
  // what shipped before the units table existed. Kept as the reference point
  // for the non-regression rail below, and returned verbatim when the count is
  // in fact only a floor.
  const floorPath = proposeLateFee({
    rule,
    monthlyRentCents,
    daysLate,
    knownUnitCountFloor: units.count,
    state,
  });

  if (units.basis === "lease_derived_floor") return stamp(floorPath);

  // What RangeMeridian WOULD have proposed for this same property before its units
  // were modelled — the lease-derived floor is still derivable, and comparing
  // against it is the only way to know whether an exact count moved the money.
  const floorCount = args.leaseDerivedFloor ?? units.count;
  const largeBranchFromFloor = {
    unitCount: floorCount,
    proposedFeeCents: proposeLateFee({
      rule, monthlyRentCents, daysLate, knownUnitCountFloor: floorCount, state,
    }).proposedFeeCents,
  };

  // ── The count is EXACT from here down. ───────────────────────────────────
  //
  // WHAT KNOWING THE COUNT CAN AND CANNOT CHANGE (corrected 2026-07-31)
  //
  // An earlier version of this comment claimed that modelling a property's
  // units "never raises a tenant's fee". That is FALSE, and an audit caught
  // it. Measured against the seeded TX rule, $2,000/mo, 60 days late, on a
  // real 6-plex with only 2 tenancies ever recorded:
  //
  //     lease_derived_floor, count 2 → conservative_unknown → $200.00
  //     modelled_units,      count 6 → large_4_plus         → $240.00
  //
  // Same building, same tenant, $40 more — because the landlord imported a
  // rent roll. The old rail below only ever compared the two readings of the
  // SAME number, which for count ≥ 4 is the same object, so it could not
  // catch this.
  //
  // The behaviour is nevertheless RIGHT, and suppressing it would be worse.
  // §92.019's higher percentage IS the applicable law for a 6-plex; $200 was
  // RangeMeridian hedging under uncertainty, not a benefit the tenant was owed. The
  // count already moves on its own as tenancies accumulate — a floor going
  // 3 → 4 flips the branch today, with no units table involved — so pinning
  // fees to whatever RangeMeridian happened to know first would be arbitrary, not
  // protective. And nothing is charged either way: this is a proposal an
  // operator confirms.
  //
  // What we owe the operator is that the movement is never silent. When an
  // exact count selects a HIGHER branch than the floor would have, the
  // proposal says so, naming both figures, so a tenant asking "why is this
  // more than last time?" has an answer that is on the record.
  if (units.count >= 4) {
    if (floorPath.proposedFeeCents !== largeBranchFromFloor.proposedFeeCents) {
      return stamp(
        floorPath,
        ` This property's ${units.count} units are on record, so the 4-plus statutory branch ` +
          `applies exactly. Before the units were modelled RangeMeridian could only prove ` +
          `${largeBranchFromFloor.unitCount} of them and hedged to the lower branch — this ` +
          `proposal is higher for that reason, not because anything about the tenancy changed.`,
      );
    }
    return stamp(floorPath);
  }

  // < 4 units: the large-property percentage is simply not the applicable law
  // for this building, so it is collapsed onto the small-property one before
  // the proposer runs. Both branches then agree, and the proposer returns the
  // under-4 branch exactly — labelled `small_under_4` rather than
  // `conservative_unknown`, because it is no longer a guess.
  //
  // Deliberately NOT a second copy of the cap arithmetic: this file already
  // carried two implementations of one statute once (see the block comment
  // above) and will not again. This selects a branch; the shared, floored,
  // cap-respecting proposer still does all the money math.
  const smallPropertyRule: LateFeeRuleData | null = rule
    ? { ...rule, capPctLargeProperty: rule.capPctSmallProperty }
    : null;
  const exact = proposeLateFee({
    rule: smallPropertyRule,
    monthlyRentCents,
    daysLate,
    knownUnitCountFloor: units.count,
    state,
  });

  // SAME-COUNT RAIL. Narrower than the claim it replaces, and true: for ONE
  // count, reading it as exact must never propose more than reading it as a
  // floor. Every rule seeded today caps small properties at or below the
  // large-property percentage (TX §92.019: 10% under 4, 12% at 4+), so this is
  // an equality in practice. It exists for the rule that inverts it, where
  // resolving an ambiguity in the platform's own favour would be indefensible.
  //
  // This does NOT promise that a bigger, better-known count cannot select a
  // higher branch — see the block above for why that is correct rather than a
  // gap, and how it is disclosed.
  if (exact.proposedFeeCents > floorPath.proposedFeeCents) {
    return stamp(
      floorPath,
      " This property's units are on record and the under-4 statutory branch applies, but that " +
        "branch proposes MORE than the figure RangeMeridian proposes when the unit count is unknown — the " +
        "lower figure was kept. Modelling a property's units never raises a tenant's fee.",
    );
  }
  return stamp(exact);
}

/**
 * The CHARGEABLE proposal for one charge: the unit-aware total the rule allows,
 * net of the late fees already on that charge. Every proposal this file serves
 * or charges goes through here — the per-charge read, the org-wide queue and
 * the apply — so a second confirmation can never stack past the cap.
 * `lateFeeAlreadyChargedCents` is required so no caller can forget it.
 */
function chargeableLateFeeProposal(
  args: Parameters<typeof proposeLateFeeForUnitCount>[0] & {
    lateFeeAlreadyChargedCents: number;
    lateFeeWaivedCents: number;
    /** Set when a housing authority pays part of the rent. Required, so no caller can forget it. */
    tenantPart: TenantPart | undefined;
  },
): UnitAwareLateFeeProposal {
  return netOfLateFeesAlreadyCharged(
    proposeOnTenantPart((rentCents) => proposeLateFeeForUnitCount({ ...args, monthlyRentCents: rentCents }), args.monthlyRentCents, args.tenantPart),
    args.lateFeeAlreadyChargedCents,
    args.lateFeeWaivedCents,
  );
}

/** A fee the operator waived counts as charged: it is not proposed again. */
const lateFeesSoFar = (c: Pick<typeof rentCharges.$inferSelect, "lateFeeCents" | "lateFeeWaivedCents">) => ({
  lateFeeAlreadyChargedCents: c.lateFeeCents,
  lateFeeWaivedCents: c.lateFeeWaivedCents,
});

/** A voided charge takes no fee and no posture: there is nothing owed on it. */
function refuseVoidedCharge(res: Response, charge: Pick<typeof rentCharges.$inferSelect, "voidedAt">): boolean {
  if (!charge.voidedAt) return false;
  sendError(res, 409, "ALREADY_VOIDED", "This charge has been voided, so there is nothing owed on it.");
  return true;
}

/** The seeded rule for a state, or null when the jurisdiction is not encoded. */
async function lateFeeRuleForState(state: string): Promise<LateFeeRule | null> {
  const [rule] = await db
    .select()
    .from(lateFeeRules)
    .where(eq(lateFeeRules.state, state.toUpperCase()));
  return rule ?? null;
}

/** The tenant's own part of a charge, when a housing authority pays the rest. Undefined when nobody else does. */
async function tenantPartOf(
  organizationId: number,
  lease: Pick<RentalLease, "id" | "isSection8">,
  charge: Pick<typeof rentCharges.$inferSelect, "id" | "hapPortionCents">,
  from?: RentLedgerTx,
): Promise<TenantPart | undefined> {
  if (!hasHousingAuthorityPart(lease, charge)) return undefined;
  return (await loadTenantParts(organizationId, [lease.id], from)).get(charge.id);
}

/**
 * The rent a late fee's percentage is taken of: the rent for the month that is
 * late, and never more than was billed for it. An increase added after the
 * month was charged leaves that charge as it was, so the fee must not use it.
 */
function rentTheFeeIsOn(rentForMonth: number, charge: Pick<typeof rentCharges.$inferSelect, "chargeType" | "amountCents">): number {
  return charge.chargeType === "base_rent" ? Math.min(rentForMonth, charge.amountCents) : rentForMonth;
}

/** Propose (never charge) a late fee for one overdue charge. */
async function proposalForCharge(args: {
  organizationId: number;
  charge: Pick<typeof rentCharges.$inferSelect, "id" | "chargedForMonth" | "chargeType" | "amountCents" | "dueDate" | "lateFeeCents" | "lateFeeWaivedCents" | "hapPortionCents">;
  lease: Pick<typeof rentalLeases.$inferSelect, "id" | "propertyId" | "monthlyRentCents" | "state" | "isSection8">;
  asOf: Date;
}): Promise<{ proposal: UnitAwareLateFeeProposal; rule: LateFeeRule | null; daysLate: number; tenantPart: TenantPart | undefined }> {
  const rule = await lateFeeRuleForState(args.lease.state);
  const units = await unitCountForProperty(args.organizationId, args.lease.propertyId);
  const daysLate = daysOverdue(String(args.charge.dueDate), args.asOf) ?? 0;
  const tenantPart = await tenantPartOf(args.organizationId, args.lease, args.charge);
  const rentFor = await leaseRentForMonths(args.organizationId, [args.lease]);
  const proposal = chargeableLateFeeProposal({
    rule: rule ? parseLateFeeRuleRow(rule) : null,
    monthlyRentCents: rentTheFeeIsOn(rentFor(args.lease, args.charge.chargedForMonth), args.charge),
    daysLate,
    units,
    state: args.lease.state,
    leaseDerivedFloor: units.leaseDerivedFloor,
    tenantPart,
    ...lateFeesSoFar(args.charge),
  });
  return { proposal, rule, daysLate, tenantPart };
}

// ----------------------------------------------------------------------------
// Routes
// ----------------------------------------------------------------------------

/**
 * W-14 — late fees are routed by the LEASE's kind, never by the org's type.
 *
 * The residential late-fee surface — state STATUTORY caps, grace periods and
 * citations (the `late_fee_rules` table) — is WRONG-DOMAIN for a commercial
 * lease. Commercial late fees are CONTRACTUAL: they are set by the lease
 * itself, not by a residential-tenancy statute. Presenting a residential
 * statutory cap as the binding rule for a commercial lease is a fabrication
 * (assumed / wrong-domain data shown as real), so the statutory lane REFUSES
 * a commercial lease with an honest 409. The symmetric fence also holds: a
 * residential lease's late fee is bounded by statute, so it must never take
 * the free-form contractual lane, which would strip that protection.
 *
 * Both fences used to key off the ORG's business type (Wave 2 pass B /
 * Wave 4), which misrouted every MIXED book: a buy-and-hold org holding one
 * commercial lease was refused the contractual proposal for that lease, and
 * a commercial org holding one residential lease was refused the statutory
 * proposal for it. The kind now comes from the lease itself — the
 * commercial-terms column family on `rentalLeases` (shared/schema/rental.ts),
 * where every column is additive, nullable, and null on a residential lease,
 * so the presence of a value IS the commercial signal (commercial gap sheet,
 * founder call 3: the lease's own leaseType / commercial-terms presence; no
 * org-type wall). A lease carrying NO commercial terms takes the statutory
 * lane; a commercial-kind lease whose late-fee terms are not set is refused
 * in plain words by the contractual engine itself (no term ⇒ no invented
 * fee), so it is served by neither lane and both refusals say why.
 */

/** The commercial-terms fields whose presence marks a lease as commercial-kind. */
const COMMERCIAL_TERMS_FIELDS = [
  "rentableSqft",
  "leaseType",
  "camProRataBps",
  "camEstimateMonthlyCents",
  "camBaseYearStopCents",
  "pctRentBps",
  "pctRentBreakpointType",
  "pctRentArtificialBreakpointCents",
  "pctRentFrequency",
  "lateFeeType",
  "lateFeeFlatCents",
  "lateFeePctBps",
  "lateFeeGraceDays",
  "lateFeeMaxCents",
  "lateFeePerDayCents",
] as const;

type LeaseCommercialTerms = Pick<RentalLease, (typeof COMMERCIAL_TERMS_FIELDS)[number]>;

/**
 * True when the lease carries ANY commercial term — it is a commercial lease
 * for late-fee routing, whatever the org's business type says.
 */
function leaseHasCommercialTerms(lease: Partial<LeaseCommercialTerms>): boolean {
  return COMMERCIAL_TERMS_FIELDS.some((field) => lease[field] != null);
}

/**
 * Refuse the STATUTORY late-fee lane for a commercial lease. Returns true
 * (and has already responded 409) when the handler must stop. Keyed on the
 * lease (W-14): a residential lease in a commercial org is NOT refused here.
 */
function refuseStatutoryLateFeeForCommercialLease(res: Response, lease: Partial<LeaseCommercialTerms>): boolean {
  if (leaseHasCommercialTerms(lease)) {
    sendError(
      res,
      409,
      "LATE_FEE_NOT_APPLICABLE_COMMERCIAL",
      "State statutory late-fee rules are residential and do not bind this commercial lease — its " +
        "late fee is set by the lease itself, not by statute. Use the contractual late-fee proposal " +
        "for this charge (POST /api/rent-charges/:id/commercial-late-fee), which computes the fee " +
        "from the lease's own terms.",
    );
    return true;
  }
  return false;
}

/**
 * The rules list has no lease in scope, so its fence is book-aware (W-14): a
 * commercial org is refused the statutory table only when NO lease in its
 * book could ever bind to it — every lease commercial-kind, or no leases at
 * all. A commercial org holding even one residential lease is served,
 * because that lease's fees ARE bounded by these rules. A non-commercial org
 * is served exactly as before, with no extra read. Returns true (and has
 * already responded 409) when the handler must stop.
 */
async function refuseLateFeeRulesForCommercialOnlyBook(req: AuthenticatedRequest, res: Response): Promise<boolean> {
  // businessType is stored on organizations.onboardingData.businessType (the
  // same read the sidebar / contextProfile use), not a top-level column.
  if (getOrganization(req).onboardingData?.businessType !== "commercial") return false;
  const orgId = getOrganizationId(req);
  const leases = await db
    .select({
      rentableSqft: rentalLeases.rentableSqft,
      leaseType: rentalLeases.leaseType,
      camProRataBps: rentalLeases.camProRataBps,
      camEstimateMonthlyCents: rentalLeases.camEstimateMonthlyCents,
      camBaseYearStopCents: rentalLeases.camBaseYearStopCents,
      pctRentBps: rentalLeases.pctRentBps,
      pctRentBreakpointType: rentalLeases.pctRentBreakpointType,
      pctRentArtificialBreakpointCents: rentalLeases.pctRentArtificialBreakpointCents,
      pctRentFrequency: rentalLeases.pctRentFrequency,
      lateFeeType: rentalLeases.lateFeeType,
      lateFeeFlatCents: rentalLeases.lateFeeFlatCents,
      lateFeePctBps: rentalLeases.lateFeePctBps,
      lateFeeGraceDays: rentalLeases.lateFeeGraceDays,
      lateFeeMaxCents: rentalLeases.lateFeeMaxCents,
      lateFeePerDayCents: rentalLeases.lateFeePerDayCents,
    })
    .from(rentalLeases)
    .where(eq(rentalLeases.organizationId, orgId));
  if (leases.some((lease) => !leaseHasCommercialTerms(lease))) return false;
  sendError(
    res,
    409,
    "LATE_FEE_NOT_APPLICABLE_COMMERCIAL",
    "State statutory late-fee rules are residential and do not bind a commercial lease — a " +
      "commercial late fee is set by the lease, not by statute. Every lease in this book is a " +
      "commercial lease, so no lease here can use these rules; propose each fee from the lease's " +
      "own terms via the contractual late-fee proposal (POST /api/rent-charges/:id/commercial-late-fee).",
  );
  return true;
}

/**
 * The symmetric other half of the statutory fence above: refuse the
 * CONTRACTUAL late-fee lane for a lease carrying no commercial terms.
 * Returns true (and has already responded 409) when the handler must stop.
 * Keyed on the lease (W-14): a commercial lease in a non-commercial org is
 * NOT refused here.
 */
function refuseContractualLateFeeForResidentialLease(res: Response, lease: Partial<LeaseCommercialTerms>): boolean {
  if (!leaseHasCommercialTerms(lease)) {
    sendError(
      res,
      409,
      "LATE_FEE_USE_STATUTORY_RESIDENTIAL",
      "Contractual late fees are for commercial leases, and this lease carries no commercial terms. " +
        "A residential lease's late fee is bounded by state statute — use the statutory proposal " +
        "endpoint (/api/rent-charges/:id/late-fee-proposal), which applies the legal cap, rather than " +
        "a free-form contractual fee.",
    );
    return true;
  }
  return false;
}

export function registerRentLedgerRoutes(app: Express): void {
  // List late-fee rules (read-only). getOrCreateOrg is required so the
  // book-aware guard can read the org's businessType — the residential statute
  // table must not surface to a book with no residential lease in it (see the
  // guard's note).
  app.get("/api/late-fee-rules", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      if (await refuseLateFeeRulesForCommercialOnlyBook(req, res)) return;
      const rules = await db.select().from(lateFeeRules).orderBy(asc(lateFeeRules.state));
      return res.json({ rules });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Scheduled charge generation ───────────────────────────────────────────
  // Rent charges were only ever created by an operator pressing "seed 12
  // months". A landlord who never pressed it had an EMPTY rent_charges table,
  // so aging buckets, the collected-% tile, the late-fee engine and every
  // arrears number computed over rent that was owed and never recorded.
  // Nothing lied louder than "$0 outstanding" on a unit two months behind.
  //
  // Read-only preview: exactly what generation WOULD post, per lease.
  app.get("/api/rent-charges/scheduled-preview", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = scheduledPreviewSchema.safeParse(req.query);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const throughDate = parsed.data.throughDate ?? zoneTodayIso(req.organization?.timezone);
      const preview = await previewScheduledCharges({
        organizationId: orgId,
        throughDate,
        leaseId: parsed.data.leaseId,
      });
      // An active lease past its end date has nothing to post, so the plan is
      // silent about it. Said here, or a tenant who stayed looks paid up.
      const only = parsed.data.leaseId;
      const today = (await orgToday(orgId)).toISOString().slice(0, 10);
      const pastEnd = [...(await leasesPastEnd(orgId, today))]
        .filter(([id]) => !only || id === only);
      // One still charging on a property marked sold is said too.
      const sold = [...(await leasesOnSoldProperty(orgId, today))]
        .filter(([id]) => !only || id === only);
      const labels = await leaseLabels(orgId, [...preview.leases.map((l) => l.leaseId), ...[...pastEnd, ...sold].map(([id]) => id)]);

      return res.json({
        throughDate,
        ...preview,
        leases: preview.leases.map((l) => ({ ...l, label: labels.get(l.leaseId) })),
        pastEnd: pastEnd.map(([leaseId, p]) => ({ leaseId, label: labels.get(leaseId), ...p })),
        soldProperty: sold.map(([leaseId, s]) => ({ leaseId, label: labels.get(leaseId), ...s })),
        // Partial first/final periods are NOT generated: proration is a lease
        // term RangeMeridian does not hold, and inventing a convention would overcharge
        // somebody. They come back per-lease as `skipped`, and the operator
        // charges each at the agreed amount (POST /api/leases/:id/part-month-rent).
        prorationPolicy:
          `A part first or last month is never posted by itself: RangeMeridian doesn't work out rent for part of a month. ${POST_PART_MONTH_HOW}`,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Post the scheduled charges. Idempotent: a second run over the same horizon
  // inserts NOTHING (the planner subtracts periods already on the ledger, and
  // the unique index on (lease_id, charged_for_month) is the second guard).
  app.post("/api/rent-charges/generate-scheduled", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = generateScheduledSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const throughDate = parsed.data.throughDate ?? zoneTodayIso(req.organization?.timezone);
      const result = await generateScheduledCharges({
        organizationId: orgId,
        throughDate,
        leaseId: parsed.data.leaseId,
        fromMonth: parsed.data.fromMonth,
        userId,
      });

      // 200, not 201: the honest status for an idempotent generator whose
      // correct behaviour on a re-run is to create nothing at all.
      return res.json({ throughDate, ...result });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Lease ledger — charges with payment breakdown.
  app.get("/api/leases/:id/ledger", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [row] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!row) return Errors.notFound(res, "Lease");
      // The row holds the rent the lease started at; this is the rent now.
      const rents = await currentLeaseRents(orgId, [row], zoneTodayIso(req.organization?.timezone));
      const lease = { ...row, currentRentCents: rents.get(row.id) };

      const charges = await db.select().from(rentCharges)
        .where(and(eq(rentCharges.leaseId, lease.id), eq(rentCharges.organizationId, orgId)))
        .orderBy(asc(rentCharges.chargedForMonth));

      const payments = await db.select().from(rentPayments)
        .where(and(eq(rentPayments.leaseId, lease.id), eq(rentPayments.organizationId, orgId)))
        .orderBy(desc(rentPayments.receivedAt));

      // The authoritative "which payment cured which month" join. A payment can
      // now touch several charges, so the allocation rows — not the legacy
      // single `rentChargeId` pointer — decide what shows under each month.
      const allocations = await db.select().from(rentPaymentAllocations)
        .where(and(
          eq(rentPaymentAllocations.leaseId, lease.id),
          eq(rentPaymentAllocations.organizationId, orgId),
        ))
        .orderBy(asc(rentPaymentAllocations.sequence));

      const paymentById = new Map(payments.map((p) => [p.id, p]));
      const allocationsByCharge = new Map<string, typeof allocations>();
      const paymentsWithAllocations = new Set<string>();
      for (const a of allocations) {
        paymentsWithAllocations.add(a.paymentId);
        const list = allocationsByCharge.get(a.rentChargeId) ?? [];
        list.push(a);
        allocationsByCharge.set(a.rentChargeId, list);
      }

      const chargesWithPayments = charges.map((c) => {
        const lines = allocationsByCharge.get(c.id) ?? [];
        const fromAllocations = lines
          .map((a) => {
            const p = paymentById.get(a.paymentId);
            // What is still on this charge: a void or a fee waiver gave the rest back.
            return p ? { ...p, appliedToThisChargeCents: a.appliedCents - a.releasedCents, allocation: a } : null;
          })
          .filter((p): p is NonNullable<typeof p> => p !== null);
        // Rows recorded before allocations existed carry only the single
        // pointer. Shown, not hidden — with no invented per-charge split.
        const legacy = payments
          .filter((p) => p.rentChargeId === c.id && !paymentsWithAllocations.has(p.id))
          .map((p) => ({ ...p, appliedToThisChargeCents: null, allocation: null }));
        return {
          ...c,
          payments: [...fromAllocations, ...legacy],
          allocations: lines,
        };
      });

      const totalDueCents = charges.reduce((s, c) => s + c.amountCents, 0);
      const totalPaidCents = charges.reduce((s, c) => s + c.paidCents, 0);
      const totalBalanceCents = charges.reduce((s, c) => s + c.balanceCents, 0);
      const totalLateFeesCents = charges.reduce((s, c) => s + c.lateFeeCents, 0);
      // Money the landlord holds that no open charge could absorb. Stated as a
      // credit, which is the whole point of not clamping overpayment away.
      // A voided payment (M9) and its reversal both stay on the ledger as
      // history, marked; neither is a credit the landlord holds.
      const voidedIds = new Set(payments.filter(isVoidReversal).map((p) => (p.operationKey ?? "").slice("void:".length)));
      const unappliedPayments = payments.filter(
        (p) =>
          !voidedIds.has(p.id) &&
          !isVoidReversal(p) &&
          ((p.unappliedCents ?? 0) > 0 || (!p.rentChargeId && !paymentsWithAllocations.has(p.id))),
      );
      const totalUnappliedCreditCents = payments.reduce((s, p) => s + (p.unappliedCents ?? 0), 0);

      const moneyBackIds = new Set(payments.filter(isMoneyBack).map((p) => (p.operationKey ?? "").slice("void:".length)));
      const mark = <T extends { id: string; operationKey: string | null; allocationOrderRule: string | null }>(p: T) => ({
        ...p,
        voided: voidedIds.has(p.id),
        // Voided because the money went back to the tenant, not because it was a mistake.
        moneyWentBack: moneyBackIds.has(p.id) || isMoneyBack(p),
        isVoidReversal: isVoidReversal(p),
      });
      // Whose the balance is, on a lease a housing authority pays part of.
      const share = tenantShareOf({
        isSection8: lease.isSection8,
        charges,
        hapPaidCents: payments.reduce((s, p) => s + (p.payorType === "hap" ? p.allocatedCents : 0), 0),
      });
      return res.json({
        lease,
        partMonths: await ledgerPartMonths(row, charges, zoneTodayIso(req.organization?.timezone)),
        tenantShare: share.subsidised ? share : null,
        charges: chargesWithPayments.map((c) => ({ ...c, payments: c.payments.map(mark) })),
        unappliedPayments: unappliedPayments.map(mark),
        totals: {
          totalDueCents,
          totalPaidCents,
          totalBalanceCents,
          totalLateFeesCents,
          totalUnappliedCreditCents,
        },
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Record a payment the landlord ALREADY received (never a collection — see
  // the MONEY POSTURE note at the head of this file).
  //
  // It applies across EVERY open charge, oldest first, rent before late fees,
  // and persists one rent_payment_allocations row per line so each month's
  // balance can explain itself. Overpayment comes back as an explicit
  // unapplied credit instead of being clamped away by a max(0, …).
  app.post("/api/leases/:id/payments", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = paymentSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // One "record this payment" = one ledger row (quality directive
      // 2026-09-29). The Rent Roll used to post one request PER allocation
      // line, so a failure half-way left half a payment recorded and a retry
      // posted the rest again. It now sends the whole amount once with an
      // Idempotency-Key; a retry of the same key finds the recorded payment.
      const rawKey = req.headers?.["idempotency-key"];
      const operationKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim().slice(0, 200) : null;
      const findRecorded = async () => {
        if (!operationKey) return undefined;
        const [row] = await db.select().from(rentPayments)
          .where(and(eq(rentPayments.organizationId, orgId), eq(rentPayments.operationKey, operationKey)))
          .limit(1);
        return row;
      };
      // A replay must be the SAME payment. An operator who edits the amount
      // after a lost response and resubmits under the held key would
      // otherwise be told "already recorded" for an amount never recorded.
      const sameIntent = (row: { leaseId: string; amountCents: number; receivedAt: string | Date }) =>
        row.leaseId === lease.id &&
        Number(row.amountCents) === parsed.data.amountCents &&
        String(row.receivedAt).slice(0, 10) === String(parsed.data.receivedAt).slice(0, 10);
      const replayOrConflict = (row: NonNullable<Awaited<ReturnType<typeof findRecorded>>>) =>
        sameIntent(row)
          ? res.json({ payment: row, replayed: true })
          : sendError(res, 409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different payment. Nothing was recorded.", {
              recordedPaymentId: row.id,
            });
      const recorded = await findRecorded();
      if (recorded) return replayOrConflict(recorded);

      // Everything below — the charge read (FOR UPDATE), the payment row, the
      // allocation rows and every charge update — lands in one transaction or
      // not at all. The read lives INSIDE it so two payments recorded at the
      // same instant cannot both allocate against the same balance.
      let posted;
      try {
        posted = await db.transaction((tx) =>
          recordRentPayment(tx, {
            organizationId: orgId,
            leaseId: lease.id,
            amountCents: parsed.data.amountCents,
            receivedAt: parsed.data.receivedAt,
            method: parsed.data.method ?? null,
            referenceNumber: parsed.data.referenceNumber ?? null,
            payorType: parsed.data.payorType,
            payorTenantId: parsed.data.payorTenantId ?? null,
            acceptedDespitePartial: parsed.data.acceptedDespitePartial,
            notes: parsed.data.notes ?? null,
            operationKey,
          }),
        );
      } catch (err) {
        // A concurrent retry with the same key committed first: the unique
        // (org, operation_key) index rolled this one back. Answer with theirs.
        // drizzle wraps the driver error; the SQLSTATE is on `cause`.
        const e = err as { code?: string; cause?: { code?: string } } | null;
        if ((e?.code ?? e?.cause?.code) === "23505" && operationKey) {
          const winner = await findRecorded();
          if (winner) return replayOrConflict(winner);
        }
        // Imelda §2.5: "accepting partial rent after filing a notice to vacate
        // can void the notice and force me to start over." The refusal is
        // raised inside the transaction, so nothing was posted.
        if (err instanceof PartialPaymentUnderNoticeError) {
          return sendError(
            res,
            409,
            "PARTIAL_PAYMENT_VOIDS_NOTICE",
            "This payment leaves a charge under a notice to vacate still short. In several states " +
              "accepting partial rent after serving notice voids the notice and the process has to " +
              "start over. Nothing was recorded. Set acceptedDespitePartial=true to accept it anyway.",
            {
              rentChargeId: err.chargeId,
              chargedForMonth: err.chargedForMonth,
              balanceAfterCents: err.balanceAfterCents,
            },
          );
        }
        throw err;
      }

      const { payment, allocation, firstCharge, isPartial } = posted;

      logger.info("[BH-3] rent payment recorded", {
        orgId,
        userId,
        leaseId: lease.id,
        paymentId: payment.id,
        amountCents: parsed.data.amountCents,
        allocatedCents: allocation.appliedCents,
        unappliedCents: allocation.unappliedCents,
        chargesTouched: allocation.allocations.length,
        isPartial,
      });

      // Transaction has COMMITTED — safe to tell the workflow engine.
      // Fire-and-forget: never throws, never touches the ledger again.
      emitRentPaymentReceived({
        organizationId: orgId,
        leaseId: lease.id,
        paymentId: payment.id,
        rentChargeId: firstCharge?.chargeId ?? null,
        amountCents: parsed.data.amountCents,
        isPartial,
        payorType: parsed.data.payorType,
        method: parsed.data.method ?? null,
        receivedAt: parsed.data.receivedAt,
        dueDate: firstCharge?.dueDate ?? null,
        chargeAmountCents: posted.firstChargeAmountCents,
        chargeBalanceAfterCents: firstCharge?.balanceCents ?? null,
        legalPosture: firstCharge?.legalPosture ?? null,
        allocatedCents: allocation.appliedCents,
        unappliedCents: allocation.unappliedCents,
        allocationLineCount: allocation.allocations.length,
        allocationExplanation: allocation.explanation,
      });

      // Audit Wave 1 (buy_and_hold beta→core) — SECOND emit for the SAME posted
      // payment: rent.received drives the landlord receipt template
      // (tpl_landlord_rent_received_receipt) and the mobile-home lot-rent receipt.
      // Both events firing for one payment is intended and documented above the
      // import. Fire-and-forget: rentalEvents resolves the tenant/property/org +
      // the real YTD sum off the request path and never throws.
      emitRentReceived({
        organizationId: orgId,
        leaseId: lease.id,
        paymentId: payment.id,
        propertyId: lease.propertyId,
        amountCents: parsed.data.amountCents,
        receivedAt: parsed.data.receivedAt,
        rentChargeId: firstCharge?.chargeId ?? null,
        rentPeriodMonth: firstCharge?.chargedForMonth ?? null,
      });

      // A card page already sent to the tenant asks for the balance before this.
      void withdrawRentCheckout(orgId, lease.id);

      return res.status(201).json({
        payment,
        isPartial,
        allocation: {
          appliedCents: allocation.appliedCents,
          // Overpayment is STATED, not swallowed: this is a credit the operator
          // now holds against the next charge.
          unappliedCents: allocation.unappliedCents,
          orderRule: allocation.orderRule,
          explanation: allocation.explanation,
          lines: allocation.allocations,
        },
        charges: posted.charges,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── P3-3: collect rent by card, on the landlord's OWN Stripe account ─────
  //
  // The operator creates a hosted Checkout for what the lease still owes and
  // shares its URL with the tenant (on the operator's own identity — RangeMeridian
  // does not send it). The charge is a DIRECT charge on the landlord's
  // connected account: the landlord is merchant of record, the funds never
  // touch RangeMeridian, and no fee field exists (prepareCustomerMoneyCall asserts
  // it). An org with no usable connected processor is refused with the
  // routing module's typed reason — never a platform fallback.
  app.post("/api/leases/:id/rent-checkout", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = rentCheckoutSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");
      // Rent still owed on an ended or renewed lease is still owed; only a
      // draft has no tenancy to collect for.
      if (lease.status === "draft") {
        return Errors.badRequest(res, "This lease is not in a state that collects rent.", { reason: "lease_not_collectable" });
      }

      // Asked before Stripe is; openRentCheckout asks again as it opens the page.
      const owed = await refusedOr(RentCheckoutRefused, rentToCollect(orgId, lease.id, parsed.data.amountCents));
      if (owed instanceof RentCheckoutRefused) return answerRefusedRentLink(res, owed);

      // WHOSE ACCOUNT THIS LANDS IN — the landlord's own, or nobody's.
      const routing = await resolveOrgCardProcessor(orgId);
      if (!routing.ok) {
        logger.warn("[P3-3] rent checkout refused — landlord has no usable card processor", {
          metadata: { leaseId: lease.id, organizationId: orgId, reason: routing.reason },
        });
        return Errors.badRequest(res, routing.operatorMessage, { reason: routing.reason });
      }

      const org = getOrganization(req);
      const [primaryTenantRow] = await db
        .select({ firstName: tenants.firstName, lastName: tenants.lastName, companyName: tenants.companyName, isEntity: tenants.isEntity, email: tenants.email })
        .from(leaseTenants)
        .innerJoin(tenants, eq(leaseTenants.tenantId, tenants.id))
        .where(and(eq(leaseTenants.leaseId, lease.id), eq(leaseTenants.organizationId, orgId)))
        .orderBy(desc(leaseTenants.isPrimary))
        .limit(1);
      const tenantName = primaryTenantRow ? tenantDisplayName(primaryTenantRow) ?? "Tenant" : "Tenant";

      const { getUncachableStripeClient } = await import("./stripeClient");
      const stripe = await getUncachableStripeClient();
      const baseUrl = appOrigin(req, org.id);
      const page = await refusedOr(RentCheckoutRefused, openRentCheckout({
        stripe,
        processor: routing.processor,
        organizationId: orgId,
        leaseId: lease.id,
        askedCents: parsed.data.amountCents,
        params: (amountCents) =>
          buildRentCardCheckoutParams({
            leaseId: lease.id,
            organizationId: orgId,
            landlordName: org?.name || "your landlord",
            tenantName,
            tenantEmail: primaryTenantRow?.email ?? undefined,
            amountCents,
            returnUrl: rentReturnUrl(baseUrl, orgId),
          }),
      }));
      if (page instanceof RentCheckoutRefused) return answerRefusedRentLink(res, page);

      logger.info("[P3-3] rent checkout ready", {
        metadata: { organizationId: orgId, leaseId: lease.id, sessionId: page.sessionId, amountCents: page.amountCents, outstandingCents: page.outstandingCents, reused: page.reused },
      });
      return res.json({
        url: page.url,
        sessionId: page.sessionId,
        amountCents: page.amountCents,
        outstandingCents: page.outstandingCents,
        reused: page.reused,
        collectedBy: org?.name || null,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Where the tenant's browser goes after the card page. Public: the tenant has
  // no sign-in here. The code only names the landlord (rentReturnPage.ts).
  app.get("/rent-payment/:token", async (req: Request, res: Response) => {
    const landlordId = landlordOfRentReturn(String(routeParam(req.params.token) ?? ""));
    let landlordName: string | null | undefined;
    try {
      if (landlordId !== null) landlordName = (await storage.getOrganization(landlordId))?.name;
    } catch (err) {
      // The tenant has paid: thank them without the name rather than show an error.
      logger.warn("[rent-payment page] could not read the landlord's name", { metadata: { error: err instanceof Error ? err.message : String(err) } });
      landlordName = null;
    }
    res
      .status(landlordName === undefined ? 404 : 200)
      .set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
      .type("html")
      .send(renderRentReturnPage({ landlordName, left: req.query.left === "1" }));
  });

  // Post a completed rent checkout — the browser-return half of the ONE
  // posting rule (the Connect webhook is the other half; whichever arrives
  // second is told `already_recorded`). The session is retrieved SCOPED to
  // the landlord's account: an unscoped retrieve looks in RangeMeridian's account,
  // finds nothing, and would tell a tenant who really paid that they hadn't.
  app.post("/api/leases/:id/rent-checkout/verify", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = rentCheckoutVerifySchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // The payment is made or not already: only whether it can be read matters.
      let session: Stripe.Checkout.Session | null = null;
      try {
        session = await readOwnCheckoutSession(orgId, parsed.data.sessionId, "rent.card.checkout.retrieve");
      } catch (err) {
        logger.error("[rent] checkout could not be checked with Stripe", err instanceof Error ? err : undefined, { metadata: { orgId, leaseId: lease.id } });
      }
      if (!session) {
        return sendError(res, 503, PAYMENT_UNCONFIRMED, "We couldn't check this payment with Stripe just now, so we can't tell yet whether the tenant paid. Look for it in your Stripe account before asking for the rent again.");
      }

      const result = await postRentCheckoutPayment({
        organizationId: orgId,
        leaseId: lease.id,
        stripeSession: session,
        source: "operator_verify",
      });
      if (result.outcome === "refused") {
        return Errors.badRequest(res, "That checkout session is not a completed rent payment for this lease.", { reason: result.reason });
      }
      return res.json({
        outcome: result.outcome,
        payment: result.payment,
        amountCents: result.outcome === "posted" ? result.amountCents : result.payment.amountCents,
        isPartial: result.outcome === "posted" ? result.isPartial : result.payment.isPartial,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Late fees: propose, then charge only a CONFIRMED proposal ─────────────
  //
  // Registered BEFORE the ":id" family below so the literal `scheduled-preview`
  // path can never be swallowed (scripts/check-route-order.mjs).

  // Propose a late fee for ONE overdue charge. Read-only: nothing is charged.
  // Void a mis-recorded payment (risk-money audit M9, #1099). Owner or admin
  // only: it reopens charges on a ledger that can be a court exhibit. The
  // payment is not deleted — a reversal row nets it out (services/rental/
  // paymentVoid.ts), and the reason is kept on that row.
  const voidPaymentSchema = z.object({ reason: z.string().trim().min(3, "Say why the payment is being voided").max(500) });
  const creditUsed = (credit: { appliedCents: number }) =>
    credit.appliedCents > 0 ? ` ${formatCents(credit.appliedCents)} of credit the tenant already had on this lease was then used on what is owed.` : "";
  app.post("/api/rent-payments/:id/void", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = voidPaymentSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const paymentId = routeParam(req.params.id);
      try {
        // Collected by card: the ledger goes by what Stripe says went back.
        const [byCard] = await db
          .select({ paymentIntentId: rentPayments.stripePaymentIntentId })
          .from(rentPayments)
          .where(and(eq(rentPayments.id, paymentId), eq(rentPayments.organizationId, orgId)));
        if (byCard?.paymentIntentId) {
          const paymentIntentId = byCard.paymentIntentId;
          let goneBackCents = 0;
          try {
            goneBackCents = await askStripeWhatWentBack(orgId, paymentIntentId);
          } catch (err) {
            logger.warn("[rent] could not ask Stripe what went back", { metadata: { orgId, error: err instanceof Error ? err.message : String(err) } });
            return Errors.badGateway(res, "Stripe didn't answer, so we couldn't check whether this money went back. Nothing was changed. Try again.");
          }
          const on = (await orgToday(orgId)).toISOString().slice(0, 10);
          const booked =
            goneBackCents > 0
              ? await db.transaction((tx) => bookRentMoneyBack(tx, { organizationId: orgId, paymentIntentId, goneBackCents, on, why: parsed.data.reason, askedStripe: true }))
              : null;
          if (booked) {
            return res.json({
              voidedPaymentId: booked.original.id,
              reversal: booked.reversal,
              charges: booked.charges,
              note: `Stripe confirms $${(booked.returnedCents / 100).toFixed(2)} went back to the tenant. It is off the ledger, and the rent it had paid is owed again.${creditUsed(booked.credit)}`,
            });
          }
        }
        const voided = await db.transaction((tx) => voidRentPayment(tx, { organizationId: orgId, paymentId, reason: parsed.data.reason }));
        return res.json({
          voidedPaymentId: voided.original.id,
          reversal: voided.reversal,
          charges: voided.charges,
          note:
            "The payment stays on the ledger, marked void, with a reversal beside it. Any charge it had cleared is open again; a notice-to-vacate posture the payment had cleared is not restored — set it again if it still applies." +
            creditUsed(voided.credit),
        });
      } catch (err) {
        if (err instanceof RentPaymentVoidRefused) {
          if (err.code === "NOT_FOUND") return Errors.notFound(res, "Payment");
          if (err.code === "IS_REVERSAL") return Errors.badRequest(res, err.message);
          return sendError(res, 409, err.code, err.message);
        }
        // The unique (organization_id, operation_key) index: a void that raced
        // another void of the same payment. Drizzle wraps the pg error, so the
        // code and constraint are read from `cause` too.
        const pgErr = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
        if (
          (pgErr?.code ?? pgErr?.cause?.code) === "23505" &&
          String(pgErr?.constraint ?? pgErr?.cause?.constraint ?? "").includes("operation")
        ) {
          return sendError(res, 409, "ALREADY_VOIDED", "This payment has already been voided.", { key: voidOperationKey(paymentId) });
        }
        throw err;
      }
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Correct a rent charge: void one posted in error, or waive its late fee
  // (services/rental/chargeCorrections.ts). Owner or admin only, with a reason,
  // like voiding a payment: both change what a ledger says a tenant owes.
  const refuseCorrection = (res: Response, err: unknown): void => {
    if (!(err instanceof ChargeCorrectionRefused)) return Errors.internal(res, err);
    if (err.code === "NOT_FOUND") return Errors.notFound(res, "Rent charge");
    return sendError(res, 409, err.code, CHARGE_CORRECTION_REFUSALS[err.code]);
  };
  const correctChargeSchema = z.object({ reason: z.string().trim().min(3, "Say why").max(500) });
  const correctCharge = async (kind: "void" | "waive_late_fee", req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = correctChargeSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const chargeId = routeParam(req.params.id);
      if (!z.string().uuid().safeParse(chargeId).success) return Errors.notFound(res, "Rent charge");
      const input = { organizationId: orgId, chargeId, reason: parsed.data.reason, userId };
      const done = await db.transaction((tx) => (kind === "void" ? voidRentCharge(tx, input) : waiveRentLateFee(tx, input)));
      logger.info("[BH-3] rent charge corrected", {
        orgId, userId, kind, chargeId, leaseId: done.charge.leaseId, month: done.charge.chargedForMonth,
        removedCents: done.removedCents, freedCents: done.freedCents,
        appliedToOtherChargesCents: done.credit.appliedCents, heldCreditCents: done.credit.stillHeldCents,
      });
      void withdrawRentCheckout(orgId, done.charge.leaseId);
      return res.json({
        charge: done.charge,
        removedCents: done.removedCents,
        freedCents: done.freedCents,
        appliedToOtherChargesCents: done.credit.appliedCents,
        heldCreditCents: done.credit.stillHeldCents,
        charges: done.credit.charges,
      });
    } catch (err) {
      return refuseCorrection(res, err);
    }
  };
  app.post("/api/rent-charges/:id/void", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => correctCharge("void", req, res));
  app.post("/api/rent-charges/:id/waive-late-fee", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => correctCharge("waive_late_fee", req, res));

  // Charge a voided month again, at the amount the landlord gives. The same
  // role as voiding it: both change what a ledger says a tenant owes.
  app.post("/api/rent-charges/:id/charge-again", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = z.object({ amountCents: z.number().int().positive().max(100_000_000) }).safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const chargeId = routeParam(req.params.id);
      if (!z.string().uuid().safeParse(chargeId).success) return Errors.notFound(res, "Rent charge");
      const done = await db.transaction((tx) => chargeVoidedMonthAgain(tx, {
        organizationId: orgId, chargeId, amountCents: parsed.data.amountCents, timeZone: req.organization?.timezone,
      }));
      logger.info("[BH-3] voided rent month charged again", {
        orgId, userId, chargeId, leaseId: done.charge.leaseId, month: done.charge.chargedForMonth,
        amountCents: done.charge.amountCents, wasCents: done.charge.voidedAmountCents, paidFromCreditCents: done.charge.paidCents,
      });
      return res.json({ charge: done.charge, paidFromCreditCents: done.charge.paidCents, heldCreditCents: done.credit.stillHeldCents });
    } catch (err) {
      return refuseCorrection(res, err);
    }
  });

  // Charge a part first or last month at the amount the landlord gives. The
  // schedule skips it, and the app never works out or suggests the amount.
  const partMonthSchema = z.object({
    month: z.string().regex(/^\d{4}-\d{2}-01$/, "Give the month as YYYY-MM-01").refine(isCalendarDate, "Not a real month"),
    amountCents: z.number().int().positive().max(100_000_000),
    hapPortionCents: z.number().int().nonnegative().max(100_000_000).optional(),
    tenantPortionCents: z.number().int().nonnegative().max(100_000_000).optional(),
  }).strict();
  app.post("/api/leases/:id/part-month-rent", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = partMonthSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const leaseId = routeParam(req.params.id);
      if (!z.string().uuid().safeParse(leaseId).success) return Errors.notFound(res, "Lease");
      const done = await refusedOr(PartMonthRefused, db.transaction((tx) => postPartMonthRent(tx, {
        organizationId: orgId, leaseId, ...parsed.data, today: zoneTodayIso(req.organization?.timezone),
      })));
      if (done === null) return Errors.notFound(res, "Lease");
      if (done instanceof PartMonthRefused) return sendError(res, 409, done.code, done.message);
      logger.info("[BH-3] part month rent charged", {
        orgId, userId, leaseId, chargeId: done.charge.id, month: done.charge.chargedForMonth,
        amountCents: done.charge.amountCents, paidFromCreditCents: done.charge.paidCents,
      });
      void withdrawRentCheckout(orgId, leaseId);
      return res.json({ charge: done.charge, paidFromCreditCents: done.charge.paidCents, heldCreditCents: done.credit.stillHeldCents });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/rent-charges/:id/late-fee-proposal", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [charge] = await db.select().from(rentCharges)
        .where(and(eq(rentCharges.id, routeParam(req.params.id)), eq(rentCharges.organizationId, orgId)));
      if (!charge) return Errors.notFound(res, "Rent charge");
      if (refuseVoidedCharge(res, charge)) return;

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, charge.leaseId), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // W-14: the statutory lane refuses by the LEASE's kind, not the org's.
      if (refuseStatutoryLateFeeForCommercialLease(res, lease)) return;

      const { proposal, rule, daysLate } = await proposalForCharge({
        organizationId: orgId,
        charge,
        lease,
        asOf: zoneToday(req.organization?.timezone),
      });

      return res.json({
        charge: {
          id: charge.id,
          leaseId: charge.leaseId,
          chargedForMonth: charge.chargedForMonth,
          dueDate: charge.dueDate,
          amountCents: charge.amountCents,
          balanceCents: charge.balanceCents,
          lateFeeCents: charge.lateFeeCents,
          legalPosture: charge.legalPosture,
        },
        daysLate,
        proposal,
        rule,
        // Said out loud on the wire, not just in a comment: this endpoint
        // computes, it does not charge.
        requiresOperatorConfirmation: true,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Org-wide proposals — every overdue charge with what the statute would allow.
  // Nothing is charged; this is the operator's review queue.
  app.get("/api/rent/late-fee-proposals", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const asOf = zoneToday(req.organization?.timezone);

      const rows = await db
        .select({ charge: rentCharges, lease: rentalLeases })
        .from(rentCharges)
        .innerJoin(rentalLeases, eq(rentCharges.leaseId, rentalLeases.id))
        .where(and(eq(rentCharges.organizationId, orgId), gt(rentCharges.balanceCents, 0)))
        .orderBy(asc(rentCharges.dueDate));

      // One rule read per state and one unit-count read per property, reused
      // across charges — an org with 200 open charges must not issue 400 queries.
      const rulesByState = new Map<string, LateFeeRule | null>();
      const unitsByProperty = new Map<number, PropertyUnitCount>();
      const tenantParts = await loadTenantParts(
        orgId,
        rows.filter((r) => hasHousingAuthorityPart(r.lease, r.charge)).map((r) => r.lease.id),
      );
      const rentFor = await leaseRentForMonths(orgId, rows.map((r) => r.lease));
      const proposals: Array<Record<string, unknown>> = [];
      const commercialLaneCharges: Array<Record<string, unknown>> = [];

      for (const { charge, lease } of rows) {
        // W-14: route by the LEASE's kind. A commercial lease's charge never
        // gets a statutory proposal — it is reported on the contractual lane
        // instead of silently vanishing from the operator's review queue,
        // and the check runs before any rule/unit read for the row.
        if (leaseHasCommercialTerms(lease)) {
          commercialLaneCharges.push({
            rentChargeId: charge.id,
            leaseId: lease.id,
            unitLabel: lease.unitLabel,
            reason:
              "Commercial lease — its late fee is contractual, set by the lease itself, not by state " +
              "statute. Propose it from the lease's own terms via POST " +
              "/api/rent-charges/:id/commercial-late-fee.",
          });
          continue;
        }
        const stateKey = lease.state.toUpperCase();
        if (!rulesByState.has(stateKey)) {
          rulesByState.set(stateKey, await lateFeeRuleForState(stateKey));
        }
        if (!unitsByProperty.has(lease.propertyId)) {
          unitsByProperty.set(lease.propertyId, await unitCountForProperty(orgId, lease.propertyId));
        }
        const rule = rulesByState.get(stateKey) ?? null;
        const daysLate = daysOverdue(String(charge.dueDate), asOf) ?? 0;
        const proposal = chargeableLateFeeProposal({
          rule: rule ? parseLateFeeRuleRow(rule) : null,
          monthlyRentCents: rentTheFeeIsOn(rentFor(lease, charge.chargedForMonth), charge),
          daysLate,
          // A property with no leases and no units cannot reach this loop (the
          // row came off a lease), so the memo is always populated here; the
          // fallback is a floor of 1, the most conservative possible reading.
          units: unitsByProperty.get(lease.propertyId)
            ?? { count: 1, basis: "lease_derived_floor" as const },
          leaseDerivedFloor: unitsByProperty.get(lease.propertyId)?.leaseDerivedFloor,
          state: lease.state,
          tenantPart: hasHousingAuthorityPart(lease, charge) ? tenantParts.get(charge.id) : undefined,
          ...lateFeesSoFar(charge),
        });
        proposals.push({
          rentChargeId: charge.id,
          leaseId: lease.id,
          unitLabel: lease.unitLabel,
          chargedForMonth: charge.chargedForMonth,
          dueDate: charge.dueDate,
          balanceCents: charge.balanceCents,
          lateFeeAlreadyChargedCents: charge.lateFeeCents,
          legalPosture: charge.legalPosture,
          daysLate,
          proposal,
        });
      }

      const chargeable = proposals.filter(
        (p) => (p.proposal as LateFeeProposal).status === "proposed",
      );

      return res.json({
        asOf: asOf.toISOString().slice(0, 10),
        proposals,
        commercialLaneCharges,
        totals: {
          // Every overdue charge the queue considered, on either lane.
          overdueCharges: proposals.length + commercialLaneCharges.length,
          chargeableProposals: chargeable.length,
          proposedFeeCents: chargeable.reduce(
            (s, p) => s + (p.proposal as LateFeeProposal).proposedFeeCents,
            0,
          ),
        },
        requiresOperatorConfirmation: true,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Charge a CONFIRMED late-fee proposal onto a charge. The figure comes from
  // the one shared, statute-capped proposer — never from the client.
  app.post("/api/rent-charges/:id/apply-late-fee", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = applyLateFeeSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [charge] = await db.select().from(rentCharges)
        .where(and(eq(rentCharges.id, routeParam(req.params.id)), eq(rentCharges.organizationId, orgId)));
      if (!charge) return Errors.notFound(res, "Rent charge");
      if (refuseVoidedCharge(res, charge)) return;

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, charge.leaseId), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // W-14: a statutory fee is charged only onto a residential lease —
      // the fence keys on the LEASE's kind, not the org's type.
      if (refuseStatutoryLateFeeForCommercialLease(res, lease)) return;

      const { proposal, rule, daysLate, tenantPart } = await proposalForCharge({
        organizationId: orgId,
        charge,
        lease,
        asOf: zoneToday(req.organization?.timezone),
      });

      // An operator can never confirm an amount they were not shown. When the
      // caller echoes a figure it must match the server's proposal to the cent.
      if (
        parsed.data.confirmFeeCents !== undefined &&
        parsed.data.confirmFeeCents !== proposal.proposedFeeCents
      ) {
        return sendError(
          res,
          409,
          "LATE_FEE_PROPOSAL_CHANGED",
          "The fee you confirmed is not the fee the state rule now proposes for this charge, so " +
            "nothing was charged. Re-read the proposal and confirm the current figure.",
          {
            confirmedFeeCents: parsed.data.confirmFeeCents,
            proposedFeeCents: proposal.proposedFeeCents,
            explanation: proposal.explanation,
          },
        );
      }

      if (proposal.status !== "proposed" || proposal.proposedFeeCents <= 0) {
        // Not an error — the statute allows nothing here. Say so plainly
        // instead of posting a fee we cannot justify.
        return res.json({
          feeCents: 0,
          charged: false,
          explanation: proposal.explanation,
          proposal,
          rule,
          daysLate,
        });
      }

      if (proposal.capped) {
        logger.info("[BH-3] late fee capped to the statutory maximum", {
          orgId,
          userId,
          chargeId: charge.id,
          state: proposal.state,
          uncappedFeeCents: proposal.uncappedFeeCents,
          capCents: proposal.capCents,
          chargedFeeCents: proposal.proposedFeeCents,
          citation: proposal.citation,
        });
      }
      if (proposal.unitBranch === "conservative_unknown") {
        // Now actionable rather than merely regrettable: the operator can model
        // this property's units and get the statute applied as written.
        logger.warn("[BH-3] unit count unknowable — tenant-conservative late-fee branch applied", {
          orgId,
          userId,
          leaseId: lease.id,
          propertyId: lease.propertyId,
          chargedFeeCents: proposal.proposedFeeCents,
          unitCount: proposal.unitCount,
          unitCountBasis: proposal.unitCountBasis,
        });
      }

      // The write re-reads the charge under the SAME row lock payment posting
      // takes (recordRentPayment, FOR UPDATE), and derives the balance from
      // that locked row. It used the `charge` read above, so a payment that
      // committed in between had its `paidCents` overwritten: the charge then
      // showed paid AND still owing (risk-money audit M10, #1099). A fee
      // applied by someone else in between is refused, not stacked.
      const outcome = await db.transaction(async (tx) => {
        // What the tenant still owes of their own share can move with a payment on
        // any of the lease's months, so that lease is held and the share re-read.
        if (tenantPart) await lockRentLedger(tx, { organizationId: orgId, leaseId: lease.id });
        const [locked] = await tx.select().from(rentCharges)
          .where(and(eq(rentCharges.id, charge.id), eq(rentCharges.organizationId, orgId)))
          .for("update");
        if (!locked) return "gone" as const;
        const partNow = tenantPart && (await tenantPartOf(orgId, lease, charge, tx));
        if (
          partNow?.shareCents !== tenantPart?.shareCents ||
          partNow?.unpaidCents !== tenantPart?.unpaidCents ||
          locked.voidedAt ||
          locked.lateFeeCents !== charge.lateFeeCents ||
          locked.lateFeeWaivedCents !== charge.lateFeeWaivedCents
        ) return "changed" as const;
        await tx.update(rentCharges).set({
          lateFeeCents: locked.lateFeeCents + proposal.proposedFeeCents,
          // Derived from the parts, never from the stored balance — the old
          // writer's max(0, …) could have left `balanceCents` understated.
          balanceCents:
            locked.amountCents +
            locked.lateFeeCents +
            proposal.proposedFeeCents -
            locked.paidCents,
          lateFeeAppliedAt: clock.now(),
          legalPosture: locked.legalPosture === "ok" ? "late" : locked.legalPosture,
          updatedAt: clock.now(),
        }).where(and(eq(rentCharges.id, locked.id), eq(rentCharges.organizationId, orgId)));
        return "applied" as const;
      });
      if (outcome === "gone") return Errors.notFound(res, "Rent charge");
      if (outcome === "changed") {
        return sendError(
          res,
          409,
          "LATE_FEE_PROPOSAL_CHANGED",
          "This rent charge or its late fee changed while you were confirming, so nothing more was charged. " +
            "Re-read the charge before charging again.",
        );
      }

      logger.info("[BH-3] late fee charged from a confirmed proposal", {
        orgId,
        userId,
        chargeId: charge.id,
        feeCents: proposal.proposedFeeCents,
        daysLate,
      });

      return res.json({
        feeCents: proposal.proposedFeeCents,
        charged: true,
        explanation: proposal.explanation,
        proposal,
        rule,
        daysLate,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Update legal posture explicitly (operator action).
  app.post("/api/rent-charges/:id/legal-posture", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = postureSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [updated] = await db.update(rentCharges).set({
        legalPosture: parsed.data.legalPosture,
        legalPostureAt: clock.now(),
        notes: parsed.data.notes ?? null,
        updatedAt: clock.now(),
      })
        .where(and(
          eq(rentCharges.id, routeParam(req.params.id)),
          eq(rentCharges.organizationId, orgId),
          isNull(rentCharges.voidedAt),
        ))
        .returning();
      if (!updated) {
        const [voided] = await db.select({ voidedAt: rentCharges.voidedAt }).from(rentCharges)
          .where(and(eq(rentCharges.id, routeParam(req.params.id)), eq(rentCharges.organizationId, orgId)));
        if (voided && refuseVoidedCharge(res, voided)) return;
        return Errors.notFound(res, "Rent charge");
      }

      logger.info("[BH-3] legal posture changed", { orgId, userId, chargeId: updated.id, posture: parsed.data.legalPosture });
      return res.json({ charge: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Org-wide aging buckets — Imelda §3 portfolio: "Aging buckets are right
  // shape, wrong source. Wire them to rent-roll late-pay data."
  app.get("/api/rent/aging", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const today = zoneTodayIso(req.organization?.timezone);
      const rows = await db.execute(sql`
        SELECT
          rc.id, rc.lease_id, rc.charged_for_month, rc.due_date,
          rc.amount_cents, rc.balance_cents, rc.late_fee_cents,
          rc.legal_posture,
          (${today}::date - rc.due_date) AS days_overdue
        FROM rent_charges rc
        WHERE rc.organization_id = ${orgId}
          AND rc.balance_cents > 0
        ORDER BY rc.due_date ASC
      `);

      const labels = await leaseLabels(orgId, (rows.rows ?? []).map((r) => String(r.lease_id)));
      const charges = (rows.rows ?? []).map((r: any) => ({
        ...r,
        lease_label: labels.get(String(r.lease_id)),
        days_overdue: Number(r.days_overdue) || 0,
      }));
      const buckets = {
        current: charges.filter((c: any) => c.days_overdue <= 0),
        d1_30: charges.filter((c: any) => c.days_overdue > 0 && c.days_overdue <= 30),
        d31_60: charges.filter((c: any) => c.days_overdue > 30 && c.days_overdue <= 60),
        d61_90: charges.filter((c: any) => c.days_overdue > 60 && c.days_overdue <= 90),
        d90_plus: charges.filter((c: any) => c.days_overdue > 90),
      };

      const totalsByBucket = Object.fromEntries(Object.entries(buckets).map(([k, v]) => [
        k,
        { count: v.length, totalCents: v.reduce((s: number, c: any) => s + Number(c.balance_cents), 0) },
      ]));

      return res.json({ asOf: today, totalsByBucket, charges });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Overnight rent receipts — the Imelda "answer-the-phone-from-the-truck"
  // surface needs a single read that says "X dollars came in since 12:01am,
  // Y of it was HAP." `since` is an ISO timestamp (date or datetime); the
  // route trims it to a date for the DB column (rent_payments.received_at
  // is a date, not a timestamp).
  app.get("/api/rent-ledger/summary", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const rawSince = typeof req.query.since === "string" ? req.query.since : null;
      const todayIso = zoneTodayIso(req.organization?.timezone);
      // Normalize "2026-05-26" or "2026-05-26T00:00:00.000Z" -> "2026-05-26".
      // Anything unparseable falls back to today (the organization's own day),
      // which matches the Today-tab intent without surfacing a 400.
      let sinceDate = todayIso;
      if (rawSince) {
        const parsed = new Date(rawSince);
        if (Number.isFinite(parsed.getTime())) {
          sinceDate = parsed.toISOString().slice(0, 10);
        }
      }

      const totalsRow = await db.execute(sql`
        SELECT
          -- A voided payment and its reversal (M9) net to zero in every SUM
          -- below; neither counts as a payment. One that was received and went
          -- back later was still a payment, and counts once: the part that
          -- stayed (rentMoneyBack.ts) is the same money, not another one.
          COUNT(*) FILTER (
            WHERE amount_cents > 0
              AND allocation_order_rule IS DISTINCT FROM ${MONEY_KEPT_RULE}
              AND NOT EXISTS (
                SELECT 1 FROM rent_payments v
                WHERE v.organization_id = rent_payments.organization_id
                  AND v.operation_key = 'void:' || rent_payments.id
                  AND v.allocation_order_rule IS DISTINCT FROM ${MONEY_BACK_RULE}
                  AND v.allocation_order_rule IS DISTINCT FROM ${MONEY_BACK_ASKED_RULE}
              )
          )::int AS payments_count,
          COALESCE(SUM(amount_cents), 0)::bigint AS total_cents,
          COALESCE(SUM(CASE WHEN payor_type = 'hap' THEN amount_cents ELSE 0 END), 0)::bigint AS hap_cents,
          COALESCE(SUM(CASE WHEN payor_type = 'tenant' THEN amount_cents ELSE 0 END), 0)::bigint AS tenant_cents
        FROM rent_payments
        WHERE organization_id = ${orgId}
          AND received_at >= ${sinceDate}::date
      `);
      const r = (totalsRow.rows?.[0]) ?? {};
      return res.json({
        since: sinceDate,
        paymentsCount: Number(r.payments_count) || 0,
        totalCents: Number(r.total_cents) || 0,
        hapCents: Number(r.hap_cents) || 0,
        tenantCents: Number(r.tenant_cents) || 0,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Security deposit: the statutory clock + the itemised letter ────────────
  //
  // `security_deposits` had NO read route at all, and `statutoryDeadline` had no
  // writer, so the deadline that carries the largest single landlord/tenant
  // exposure (forfeiture of the right to withhold ANYTHING plus statutory
  // damages, often 2-3x) was invisible and unset. An empty countdown reads to
  // an operator as "no clock is running".
  //
  // MONEY POSTURE: RangeMeridian never holds, transmits or refunds a tenant deposit.
  // These routes write dates and text onto a ledger row; the refund is issued
  // by the landlord on their own rails (founder ruling #15).
  app.get("/api/leases/:id/security-deposit", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const [deposit] = await db.select().from(securityDeposits)
        .where(and(
          eq(securityDeposits.leaseId, lease.id),
          eq(securityDeposits.organizationId, orgId),
        ));

      const moveOut = await resolveMoveOutDate({ organizationId: orgId, leaseId: lease.id });
      const hasDeductions = (deposit?.deductionsTotalCents ?? 0) > 0;
      // What the registry says TODAY, alongside whatever is stored. If the two
      // disagree the operator is shown both rather than one silently winning.
      const computed = computeDepositDeadline({
        moveOutDate: moveOut.moveOutDate ?? deposit?.moveOutDate ?? null,
        state: lease.state,
        hasDeductions,
      });

      if (!deposit) {
        return res.json({
          lease: { id: lease.id, state: lease.state, unitLabel: lease.unitLabel, status: lease.status },
          deposit: null,
          // Honest absence, not a zero: the lease records a deposit AMOUNT but
          // no deposit LEDGER row has been opened, so nothing is being tracked.
          depositLedgerOpened: false,
          leaseSecurityDepositCents: lease.securityDepositCents,
          moveOut,
          computedDeadline: computed,
          countdown: depositDeadlineCountdown(computed.deadlineDate),
        });
      }

      return res.json({
        lease: { id: lease.id, state: lease.state, unitLabel: lease.unitLabel, status: lease.status },
        deposit,
        depositLedgerOpened: true,
        leaseSecurityDepositCents: lease.securityDepositCents,
        moveOut,
        // The persisted clock (what the operator has been told before).
        storedDeadline: {
          deadlineDate: deposit.statutoryDeadline,
          deadlineDays: deposit.statutoryDeadlineDays,
          citation: deposit.statutoryDeadlineCitation,
          unknownReason: deposit.statutoryDeadlineUnknownReason,
          setAt: deposit.statutoryDeadlineSetAt,
        },
        computedDeadline: computed,
        countdown: depositDeadlineCountdown(deposit.statutoryDeadline ?? computed.deadlineDate),
        dispositionLetter: {
          generatedAt: deposit.dispositionLetterGeneratedAt,
          version: deposit.dispositionLetterVersion,
          // Never asserted as sent — stamped only when the operator records
          // their own delivery (RangeMeridian has no counterparty send rail).
          deliveredAt: deposit.dispositionLetterDeliveredAt,
          deliveryMethod: deposit.dispositionLetterDeliveryMethod,
          markdown: deposit.dispositionLetterMarkdown,
        },
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // (Re)compute and persist the statutory deadline. Idempotent — the same
  // move-out date, state and deduction posture writes nothing.
  app.post("/api/leases/:id/security-deposit/clock", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = depositClockSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const outcome = await startDepositClock({
        organizationId: orgId,
        leaseId: lease.id,
        moveOutDate: parsed.data.moveOutDate ?? null,
        trigger: parsed.data.moveOutDate ? "manual" : "lease_ended",
        userId,
      });

      if (!outcome.depositFound) {
        return Errors.notFound(res, "Security deposit (open the deposit ledger on the lease first)");
      }
      return res.json(outcome);
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Record the deposit a lease was written without. Never changes one that is
  // already recorded. Owner or admin: it opens a statutory clock on an ended lease.
  app.post("/api/leases/:id/security-deposit", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = z.object({ amountCents: z.number().int().positive().max(100_000_000) }).safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const result = await recordDepositAmount({
        organizationId: orgId,
        leaseId: routeParam(req.params.id),
        amountCents: parsed.data.amountCents,
        userId: getUserId(req),
      });
      if (result.kind === "not_found") return Errors.notFound(res, "Lease");
      if (result.kind === "refused") return Errors.conflict(res, result.reason, { code: result.code });
      return res.json({ deposit: result.deposit });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Correct a deposit amount that was typed wrong. Refused once anything was
  // kept, returned or worked out against it (services/rental/depositAmount.ts).
  app.patch("/api/leases/:id/security-deposit", isAuthenticated, getOrCreateOrg, requireAdminOrAbove(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      // 0 takes off a deposit that was never paid.
      const parsed = z.object({ amountCents: z.number().int().nonnegative().max(100_000_000) }).safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const result = await correctDepositAmount({
        organizationId: orgId,
        leaseId: routeParam(req.params.id),
        amountCents: parsed.data.amountCents,
        userId: getUserId(req),
      });
      if (result.kind === "not_found") return Errors.notFound(res, "Lease");
      if (result.kind === "refused") return Errors.conflict(res, result.reason, { code: result.code });
      return res.json({ deposit: result.deposit });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Record what the operator did with the deposit: money returned, a statement
  // delivered, what was kept and why. Writes dates and amounts; moves nothing.
  app.put("/api/leases/:id/security-deposit/return", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = depositReturnSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const result = await recordDepositReturn({
        organizationId: orgId,
        leaseId: routeParam(req.params.id),
        record: parsed.data,
        userId: getUserId(req),
      });
      if (result.kind === "not_found") return Errors.notFound(res, "Lease");
      if (result.kind === "refused") return Errors.unprocessable(res, result.reason, { code: result.code });
      return res.json({ deposit: result.deposit });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Generate the itemised disposition letter from the reconciled deductions.
  //
  // Every state that lets a landlord withhold any part of a deposit conditions
  // that right on delivering a WRITTEN, ITEMISED statement inside the statutory
  // window. RangeMeridian could reconcile deductions and then produced nothing to
  // send — the exact posture that loses the withholding right.
  //
  // It renders recorded facts only. Anything missing is a BLOCKING refusal
  // (422 with the list) or a warning — never filler, never a placeholder
  // tenant, never an assumed deduction. It does not send the letter and never
  // claims one was sent.
  app.post("/api/leases/:id/security-deposit/disposition-letter", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const userId = getUserId(req);
      const parsed = dispositionLetterSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const [deposit] = await db.select().from(securityDeposits)
        .where(and(
          eq(securityDeposits.leaseId, lease.id),
          eq(securityDeposits.organizationId, orgId),
        ));
      if (!deposit) {
        return Errors.notFound(res, "Security deposit (open the deposit ledger on the lease first)");
      }

      const [org] = await db.select({ name: organizations.name }).from(organizations)
        .where(eq(organizations.id, orgId));
      const [property] = await db
        .select({
          address: properties.address,
          city: properties.city,
          state: properties.state,
          zip: properties.zip,
        })
        .from(properties)
        .where(and(eq(properties.id, lease.propertyId), eq(properties.organizationId, orgId)));

      const tenantRows = await db
        .select({
          firstName: tenants.firstName,
          lastName: tenants.lastName,
          companyName: tenants.companyName,
          isEntity: tenants.isEntity,
          isPrimary: leaseTenants.isPrimary,
        })
        .from(leaseTenants)
        .innerJoin(tenants, eq(leaseTenants.tenantId, tenants.id))
        .where(and(
          eq(leaseTenants.leaseId, lease.id),
          eq(leaseTenants.organizationId, orgId),
        ))
        .orderBy(desc(leaseTenants.isPrimary));

      const moveOut = await resolveMoveOutDate({ organizationId: orgId, leaseId: lease.id });
      const moveOutDate = moveOut.moveOutDate ?? deposit.moveOutDate ?? null;
      const deductions = deposit.deductions ?? [];
      const deadline = computeDepositDeadline({
        moveOutDate,
        state: lease.state,
        hasDeductions: deductions.length > 0,
      });

      const addressParts = [property?.address, property?.city, property?.state, property?.zip]
        .filter((p): p is string => typeof p === "string" && p.trim().length > 0);

      let letter;
      try {
        letter = buildDispositionLetter({
          landlordName: org?.name ?? "",
          landlordContact: null,
          propertyAddress: addressParts.length > 0 ? addressParts.join(", ") : null,
          unitLabel: lease.unitLabel,
          // Entity-aware + honest: a company tenant renders its companyName, and
          // a row that resolves to no name is DROPPED rather than emitted as a
          // blank / "null null" on a legal disposition letter.
          tenantNames: tenantRows
            .map((t) => tenantDisplayName(t))
            .filter((n): n is string => n !== null && n.trim() !== ""),
          forwardingAddress: parsed.data.forwardingAddress ?? null,
          heldCents: deposit.heldCents,
          deductions,
          moveOutDate,
          deadline,
          letterDate: parsed.data.letterDate ?? zoneTodayIso(req.organization?.timezone),
          state: lease.state,
        });
      } catch (err) {
        if (err instanceof DispositionLetterBlockedError) {
          // Refuse, and say exactly what is missing. A letter assembled around
          // a gap is worse than no letter — it is the document the statute is
          // about.
          return Errors.validationFailed(res, err.issues);
        }
        throw err;
      }

      const [updated] = await db.update(securityDeposits).set({
        dispositionLetterMarkdown: letter.markdown,
        dispositionLetterVersion: letter.version,
        dispositionLetterGeneratedAt: clock.now(),
        // deliveredAt/deliveryMethod are deliberately NOT touched here.
        updatedAt: clock.now(),
      }).where(and(
        eq(securityDeposits.id, deposit.id),
        eq(securityDeposits.organizationId, orgId),
        // The amount corrected since it was read: this letter states the old one.
        eq(securityDeposits.heldCents, deposit.heldCents),
      )).returning();
      if (!updated) {
        return Errors.conflict(res, "The deposit amount changed while this letter was being written, so it wasn't saved. Write it again.");
      }

      logger.info("[BH-4] deposit disposition letter generated", {
        orgId,
        userId,
        leaseId: lease.id,
        depositId: deposit.id,
        deductionCount: deductions.length,
        refundCents: letter.refundCents,
        warnings: letter.warnings.length,
      });

      return res.json({
        letter,
        deposit: updated,
        deadline,
        moveOut,
        // Stated on the wire so no client can imply otherwise.
        delivery:
          "RangeMeridian does not send this letter. Deliver it on your own identity, then record how and " +
          "when you delivered it — nothing here claims it was sent.",
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ==========================================================================
  // COMMERCIAL → CORE (Wave 4 Stage 1) — operator data-entry for the four
  // commercial records + a lease's commercial terms.
  //
  // This is the WRITE+READ foundation the later-stage engines build on: the CAM
  // reconciliation engine, the percentage-rent engine and the escalation-aware
  // rent schedule are SEPARATE later stages. Every handler here stores or reads
  // OPERATOR-SUPPLIED facts only — no computed cap rate, no fabricated CAM
  // true-up, no invented sales figure; engine-computed columns stay null until
  // their engine exists. Money posture (founder ruling "be the rail, not the
  // provider"): none of these moves, holds or charges a cent — each *_cents is a
  // recorded fact, and the actual rent/CAM charges land on the existing
  // rent_charges ledger, on the operator's own account, elsewhere.
  //
  // REACHABILITY (W2-COMMERCIAL, 2026-11-06): until this date no screen called
  // any handler in this block. The Commercial tab on /leases
  // (client/src/components/rentals/commercial-panel.tsx, commercial orgs only)
  // calls the commercial-terms writer, the CAM pools, the reconciliation
  // generate + list, the rent schedule and per-sqft; its percentage-rent and
  // late-fee cards (commercial-fees-cards.tsx) call the sales-report handlers,
  // the percentage-rent compute and the contractual late-fee proposal. The
  // Stage-1 operator-entered reconciliation writer was deleted (see
  // camGenerateSchema).
  // ==========================================================================

  // ── A lease's commercial terms (writer for the additive lease columns) ─────
  // A partial update: only the keys the operator SENDS are written; an omitted
  // key is left untouched, an explicit null clears it. Presence of a value is
  // the commercial signal — there is no inferred `commercial` flag.
  app.patch("/api/leases/:id/commercial-terms", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = commercialTermsSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const updates: Partial<typeof rentalLeases.$inferInsert> = {
        ...parsed.data,
        updatedAt: clock.now(),
      };
      const [updated] = await db.update(rentalLeases).set(updates)
        .where(and(eq(rentalLeases.id, lease.id), eq(rentalLeases.organizationId, orgId)))
        .returning();

      logger.info("[W4] lease commercial terms updated", {
        orgId, leaseId: lease.id, fields: Object.keys(parsed.data),
      });
      return res.json({ lease: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── CAM expense pools — the operator's recoverable-pool DEFINITION ─────────
  app.post("/api/properties/:propertyId/cam-pools", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = camPoolSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (parsed.data.periodEnd < parsed.data.periodStart) {
        return Errors.badRequest(res, "periodEnd must not precede periodStart");
      }

      const grossUp = parsed.data.grossUpPct ?? null;
      if (grossUp !== null && looksLikeOccupancy(grossUp) && !parsed.data.grossUpConfirmed) {
        return Errors.badRequest(res, occupancyQuestion(grossUp), { reason: "gross_up_looks_like_occupancy" });
      }

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      // A pool of a given kind is unique per property+period — a second one is an
      // operator error, refused honestly rather than 500'd on the DB constraint.
      const [created] = await db.insert(camExpensePools).values({
        organizationId: orgId,
        propertyId,
        poolKind: parsed.data.poolKind,
        periodStart: parsed.data.periodStart,
        periodEnd: parsed.data.periodEnd,
        recoverableCategories: parsed.data.recoverableCategories as PropertyExpenseCategory[],
        totalRentableSqft: parsed.data.totalRentableSqft ?? null,
        adminFeeBps: parsed.data.adminFeeBps ?? null,
        grossUpPct: parsed.data.grossUpPct != null ? String(parsed.data.grossUpPct) : null,
        capNote: parsed.data.capNote ?? null,
        exclusionNote: parsed.data.exclusionNote ?? null,
        status: parsed.data.status ?? "draft",
      }).onConflictDoNothing().returning();

      if (!created) {
        return Errors.badRequest(
          res,
          "A CAM pool of this kind already exists for this property and period",
        );
      }
      logger.info("[W4] CAM expense pool created", {
        orgId, propertyId, poolId: created.id, poolKind: created.poolKind,
      });
      return res.json({ pool: created });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/properties/:propertyId/cam-pools", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");
      const pools = await db.select().from(camExpensePools)
        .where(and(
          eq(camExpensePools.organizationId, orgId),
          eq(camExpensePools.propertyId, propertyId),
        ))
        .orderBy(desc(camExpensePools.periodStart));
      return res.json({ pools, count: pools.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // What is recorded today in the categories a new pool would recover, so the
  // landlord sees the total the pool starts from before saving it.
  app.get("/api/properties/:propertyId/cam-pools/recorded-costs", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = camCostsQuery.safeParse(req.query);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const { from, to, categories } = parsed.data;
      if (to < from) return Errors.badRequest(res, "The period ends before it starts.");
      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");
      const { poolActualCents } = camPoolActual(await camExpenseRows(orgId, propertyId, from, to), categories as PropertyExpenseCategory[]);
      return res.json({ poolActualCents });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Remove a pool that was set up wrongly. A pool cannot be edited, so without
  // this its mistake stays for good. Refused while a statement was made from it.
  app.delete("/api/cam-pools/:poolId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const thisPool = and(eq(camExpensePools.id, routeParam(req.params.poolId)), eq(camExpensePools.organizationId, orgId));
      const outcome = await db.transaction(async (tx) => {
        // Held, so a statement made at the same moment is either seen here or has no pool to belong to.
        const [pool] = await tx.select().from(camExpensePools).where(thisPool).for("update");
        if (!pool) return null;
        const statements = await tx.select({ leaseId: camReconciliations.leaseId }).from(camReconciliations)
          .where(and(eq(camReconciliations.organizationId, orgId), eq(camReconciliations.poolId, pool.id)));
        if (statements.length === 0) await tx.delete(camExpensePools).where(thisPool);
        return { pool, statements };
      });
      if (!outcome) return Errors.notFound(res, "CAM pool");
      const { pool, statements } = outcome;
      if (statements.length > 0) {
        const names = await leaseLabels(orgId, statements.map((r) => r.leaseId));
        const whose = statements.map((r) => names.get(r.leaseId) ?? "a lease that can't be named");
        return Errors.conflict(
          res,
          `This pool was kept, because ${statements.length === 1 ? "a statement was" : `${statements.length} statements were`} made from it: ${whose.join("; ")}. ` +
            `Open ${statements.length === 1 ? "that lease" : "each of those leases"} and delete its statement for this pool first. If a tenant already has it, tell them it is withdrawn.`,
          { reason: "pool_has_statements", leaseIds: statements.map((r) => r.leaseId) },
        );
      }
      logger.info("[W4] CAM expense pool deleted", {
        orgId, userId: getUserId(req), poolId: pool.id, propertyId: pool.propertyId, poolKind: pool.poolKind,
        periodStart: pool.periodStart, periodEnd: pool.periodEnd, grossUpPct: pool.grossUpPct,
      });
      return res.json({ deleted: true, id: pool.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Delete one lease's statement in a pool: the step before the pool itself can go.
  // A renewed tenant's statement is kept under one of their leases and can be deleted from any of them.
  app.delete("/api/cam-pools/:poolId/reconciliations/:leaseId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.leaseId)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Statement");
      const { leases } = camTenancy(lease, await leasesOnProperty(orgId, lease.propertyId));
      const [gone] = await db.delete(camReconciliations)
        .where(and(
          eq(camReconciliations.organizationId, orgId),
          eq(camReconciliations.poolId, routeParam(req.params.poolId)),
          inArray(camReconciliations.leaseId, leases.map((l) => l.id)),
        ))
        .returning();
      if (!gone) return Errors.notFound(res, "Statement");
      logger.info("[W4] CAM reconciliation deleted", {
        orgId, userId: getUserId(req), reconciliationId: gone.id, poolId: gone.poolId, leaseId: gone.leaseId,
        recoverableShareCents: gone.recoverableShareCents, deltaCents: gone.deltaCents,
      });
      return res.json({ deleted: true, id: gone.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── CAM reconciliations — the per-lease true-up statement ──────────────────
  // Engine-generated reconciliation: computes the frozen true-up from the pool's
  // recoverable property_expenses × the lease's pro-rata and FREEZES it. Refuses
  // (400, writes nothing) whenever an input the bill depends on is missing — the
  // pro-rata share, the lease type, a term covering the period, a stop that fits
  // the period, or a RECORD of what was billed (ledger CAM charges, else the
  // landlord's stated total) — and when the lease is already reconciled for the
  // same expenses in an overlapping pool. Provenance: generatedBy "engine".
  // A tenant who renewed during the period has one statement over both leases,
  // the same one from either (shared/rental/camTenancy.ts).
  // (The Stage-1 operator-entered writer was deleted — see camGenerateSchema.)
  app.post("/api/cam-pools/:poolId/reconciliations/generate", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = camGenerateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [pool] = await db.select().from(camExpensePools)
        .where(and(
          eq(camExpensePools.id, routeParam(req.params.poolId)),
          eq(camExpensePools.organizationId, orgId),
        ));
      if (!pool) return Errors.notFound(res, "CAM pool");

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, parsed.data.leaseId), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");
      if (lease.propertyId !== pool.propertyId) {
        return Errors.badRequest(res, "This lease is not on the pool's property");
      }

      const tenancy = camTenancy(lease, await leasesOnProperty(orgId, pool.propertyId));
      const settled = camLeaseForPeriod(tenancy, pool);
      if (settled.refusedReason !== null) return Errors.badRequest(res, settled.refusedReason);
      const tenancyIds = tenancy.leases.map((l) => l.id);

      // The pool actual: recoverable OPERATING spend on the pool's property over
      // the period. The engine re-filters to operating + recoverable categories;
      // we hand it every row in the window.
      const expenseRows = await camExpenseRows(orgId, pool.propertyId, pool.periodStart, pool.periodEnd);

      // What the tenant was billed in CAM estimates over the period — a RECORD
      // only: the ledger's CAM charges, else the landlord's own stated total, else
      // nothing (the engine refuses). Never an assumed $0, never the lease's
      // monthly estimate × the pool's months (resolveCamEstimatedBilled). Every
      // lease of the tenancy counts: some months were billed before the renewal.
      const camCharges = await db
        .select({ leaseId: rentCharges.leaseId, amountCents: rentCharges.amountCents })
        .from(rentCharges)
        .where(and(
          eq(rentCharges.organizationId, orgId),
          inArray(rentCharges.leaseId, tenancyIds),
          eq(rentCharges.chargeType, "cam"),
          // A voided estimate was not billed: with none left, that is "no record", not $0.
          isNull(rentCharges.voidedAt),
          gte(rentCharges.chargedForMonth, pool.periodStart),
          lte(rentCharges.chargedForMonth, pool.periodEnd),
        ));
      const billed = resolveCamEstimatedBilled({
        ledgerCamChargeCents: camCharges.map((c) => Number(c.amountCents)),
        statedCents: parsed.data.estimatedBilledCents ?? null,
      });
      if (billed.conflict) return Errors.badRequest(res, billed.conflict);
      // The landlord entering the same total is them saying that it is all of it.
      const partlyBilled = parsed.data.estimatedBilledCents == null ? camBilledOnSomeLeasesOnly(settled.terms, camCharges) : null;
      if (partlyBilled) return Errors.badRequest(res, partlyBilled);

      // One expense recovers once: the other pools on this property that this
      // tenancy already has a frozen reconciliation in.
      const reconciledElsewhere = await db
        .select({
          poolKind: camExpensePools.poolKind,
          periodStart: camExpensePools.periodStart,
          periodEnd: camExpensePools.periodEnd,
          recoverableCategories: camExpensePools.recoverableCategories,
        })
        .from(camReconciliations)
        .innerJoin(camExpensePools, eq(camExpensePools.id, camReconciliations.poolId))
        .where(and(
          eq(camReconciliations.organizationId, orgId),
          inArray(camReconciliations.leaseId, tenancyIds),
          eq(camExpensePools.organizationId, orgId),
          eq(camExpensePools.propertyId, pool.propertyId),
          ne(camExpensePools.id, pool.id),
        ));
      const doubleRecovery = findCamDoubleRecovery(
        {
          poolKind: pool.poolKind,
          periodStart: pool.periodStart,
          periodEnd: pool.periodEnd,
          recoverableCategories: pool.recoverableCategories,
        },
        reconciledElsewhere,
      );
      if (doubleRecovery) return Errors.badRequest(res, doubleRecovery);

      const result = computeCamReconciliation({
        pool: {
          recoverableCategories: pool.recoverableCategories,
          totalRentableSqft: pool.totalRentableSqft,
          adminFeeBps: pool.adminFeeBps,
          grossUpPct: pool.grossUpPct != null ? Number(pool.grossUpPct) : null,
          periodStart: pool.periodStart,
          periodEnd: pool.periodEnd,
        },
        lease: {
          camProRataBps: settled.lease.camProRataBps,
          rentableSqft: settled.lease.rentableSqft,
          camBaseYearStopCents: settled.lease.camBaseYearStopCents,
          leaseType: settled.lease.leaseType,
          termStart: settled.termStart,
          termEnd: settled.termEnd,
        },
        rows: expenseRows,
        estimatedBilledCents: billed.cents,
      });

      // Honest refusal — write nothing, say exactly why.
      if (result.refusedReason) {
        return Errors.badRequest(res, result.refusedReason);
      }
      const estimatedBilledBasis = billed.basis;

      const statementMarkdown = renderCamStatementMarkdown(result, {
        periodStart: pool.periodStart,
        periodEnd: pool.periodEnd,
        poolKind: pool.poolKind,
        estimatedBilledBasis,
        terms: settled.terms,
      });

      const frozen = {
        organizationId: orgId,
        poolId: pool.id,
        leaseId: settled.lease.id,
        periodStart: pool.periodStart,
        periodEnd: pool.periodEnd,
        proRataBpsUsed: result.proRataBps,
        proRataBasis: result.proRataBasis,
        leasedSqftUsed: result.leasedSqftUsed,
        totalRentableSqftUsed: result.totalRentableSqftUsed,
        poolActualCents: result.poolActualCents,
        byCategoryCents: result.byCategoryCents as Record<string, number>,
        recoverableShareCents: result.recoverableShareCents,
        estimatedBilledCents: result.estimatedBilledCents,
        estimatedBilledBasis,
        deltaCents: result.deltaCents,
        coverageMonths: result.coverageMonths,
        coverageComplete: result.coverageComplete,
        statementMarkdown,
        statementVersion: "cam-v2",
        generatedAt: clock.now(),
        generatedBy: "engine",
      };

      const saved = await db.transaction(async (tx) => {
        // Held until the statement is saved: a pool deleted since it was read above is
        // gone here, and one being deleted now finds this statement and is kept. Statements
        // in one pool take turns, so a tenant's two leases can't each save one.
        const [stillThere] = await tx.select({ id: camExpensePools.id }).from(camExpensePools)
          .where(and(eq(camExpensePools.id, pool.id), eq(camExpensePools.organizationId, orgId)))
          .for("update");
        if (!stillThere) return "pool gone" as const;
        // A renewal since the leases were read could change which of them the statement belongs to.
        const now = camTenancy(lease, await leasesOnProperty(orgId, pool.propertyId, tx)).leases.map((l) => l.id);
        if (now.join() !== tenancyIds.join()) return "renewed" as const;
        // One statement per tenancy: one made before a renewal, under the older lease, is replaced.
        const others = tenancyIds.filter((id) => id !== frozen.leaseId);
        if (others.length > 0) {
          await tx.delete(camReconciliations).where(and(
            eq(camReconciliations.organizationId, orgId),
            eq(camReconciliations.poolId, pool.id),
            inArray(camReconciliations.leaseId, others),
          ));
        }
        const [row] = await tx.insert(camReconciliations).values(frozen).onConflictDoUpdate({
          target: [camReconciliations.poolId, camReconciliations.leaseId],
          set: {
            periodStart: frozen.periodStart,
            periodEnd: frozen.periodEnd,
            proRataBpsUsed: frozen.proRataBpsUsed,
            proRataBasis: frozen.proRataBasis,
            leasedSqftUsed: frozen.leasedSqftUsed,
            totalRentableSqftUsed: frozen.totalRentableSqftUsed,
            poolActualCents: frozen.poolActualCents,
            byCategoryCents: frozen.byCategoryCents,
            recoverableShareCents: frozen.recoverableShareCents,
            estimatedBilledCents: frozen.estimatedBilledCents,
            estimatedBilledBasis: frozen.estimatedBilledBasis,
            deltaCents: frozen.deltaCents,
            coverageMonths: frozen.coverageMonths,
            coverageComplete: frozen.coverageComplete,
            statementMarkdown: frozen.statementMarkdown,
            statementVersion: frozen.statementVersion,
            generatedAt: frozen.generatedAt,
            generatedBy: frozen.generatedBy,
          },
        }).returning();
        return row;
      });
      if (saved === "renewed") {
        return Errors.conflict(res, "This lease was renewed while its statement was being made. Nothing was saved. Settle it again.", { reason: "lease_renewed" });
      }
      if (saved === "pool gone") {
        return Errors.conflict(res, "That pool is gone: it was deleted while this statement was being made. Nothing was saved.", { reason: "pool_gone" });
      }

      logger.info("[W4] CAM reconciliation generated", {
        orgId, poolId: pool.id, leaseId: saved.leaseId, reconciliationId: saved.id,
        deltaCents: result.deltaCents, coverageComplete: result.coverageComplete,
      });
      return res.json({
        reconciliation: saved,
        coverage: {
          months: result.coverageMonths,
          periodMonths: result.periodMonths,
          complete: result.coverageComplete,
        },
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/cam-pools/:poolId/reconciliations", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [pool] = await db.select({ id: camExpensePools.id, propertyId: camExpensePools.propertyId }).from(camExpensePools)
        .where(and(
          eq(camExpensePools.id, routeParam(req.params.poolId)),
          eq(camExpensePools.organizationId, orgId),
        ));
      if (!pool) return Errors.notFound(res, "CAM pool");

      const rows = await db.select().from(camReconciliations)
        .where(and(
          eq(camReconciliations.organizationId, orgId),
          eq(camReconciliations.poolId, pool.id),
        ));
      const leases = rows.length > 0 ? await leasesOnProperty(orgId, pool.propertyId) : [];
      // A statement belongs to the whole tenancy, so each says every lease it is shown on.
      const reconciliations = rows.map((r) => {
        const lease = leases.find((l) => l.id === r.leaseId);
        return { ...r, leaseIds: lease ? camTenancy(lease, leases).leases.map((l) => l.id) : [r.leaseId] };
      });
      return res.json({ reconciliations, count: reconciliations.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Commercial sales reports — the percentage-rent input ───────────────────
  // Re-reporting the same (lease, period) UPSERTs (an amendment) rather than
  // double-counting sales, and a period that overlaps another report is refused
  // (services/rental/salesReports.ts); the operator asserts the source, never inferred.
  app.post("/api/leases/:id/sales-reports", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = salesReportSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (parsed.data.periodEnd < parsed.data.periodStart) {
        return Errors.badRequest(res, "periodEnd must not precede periodStart");
      }

      const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const recorded = await refusedOr(SalesReportRefused, recordSalesReport({
        organizationId: orgId,
        leaseId: lease.id,
        periodStart: parsed.data.periodStart,
        periodEnd: parsed.data.periodEnd,
        grossSalesCents: parsed.data.grossSalesCents,
        reportedBy: parsed.data.reportedBy ?? null,
        reportSource: parsed.data.reportSource ?? null,
        notes: parsed.data.notes ?? null,
      }));
      if (recorded instanceof SalesReportRefused) return Errors.conflict(res, recorded.message, { reason: recorded.reason });
      const { saved } = recorded;

      logger.info("[W4] commercial sales report recorded", {
        orgId, leaseId: lease.id, reportId: saved?.id,
      });
      return res.json({ salesReport: saved });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/leases/:id/sales-reports", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const reports = await db.select().from(commercialSalesReports)
        .where(and(
          eq(commercialSalesReports.organizationId, orgId),
          eq(commercialSalesReports.leaseId, lease.id),
        ))
        .orderBy(desc(commercialSalesReports.periodStart));
      return res.json({ salesReports: reports, count: reports.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.delete("/api/leases/:id/sales-reports/:reportId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");
      const removed = await refusedOr(SalesReportRefused, removeSalesReport({
        organizationId: orgId, leaseId: lease.id, reportId: routeParam(req.params.reportId),
      }));
      if (removed instanceof SalesReportRefused) return Errors.conflict(res, removed.message, { reason: removed.reason });
      if (!removed) return Errors.notFound(res, "Sales report");
      logger.info("[W4] commercial sales report removed", {
        orgId, userId: getUserId(req), leaseId: lease.id, reportId: removed.id,
        periodStart: removed.periodStart, periodEnd: removed.periodEnd, grossSalesCents: removed.grossSalesCents,
      });
      return res.json({ removed: true, id: removed.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Percentage rent — compute the overage from REPORTED sales ──────────────
  // Read-and-compute (persists nothing): the sales reports are the frozen facts,
  // and the overage is a pure function of them + the lease terms, computed on
  // demand. Refuses (400) when no sales are reported or a breakpoint input is
  // missing — never bills on an assumed sales figure. Posting a charge for the
  // overage stays a separate operator action (be the rail, not the provider).
  app.post("/api/leases/:id/percentage-rent/compute", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = z
        .object({ periodStart: isoDate, periodEnd: isoDate })
        .safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (parsed.data.periodEnd < parsed.data.periodStart) {
        return Errors.badRequest(res, "periodEnd must not precede periodStart");
      }

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // Sum the reported gross sales whose period falls inside the window. No
      // report → grossSales stays null and the engine refuses (no assumed sales).
      // A report that crosses the window's edge is left out whole, and named.
      const touching = await db
        .select({
          id: commercialSalesReports.id,
          periodStart: commercialSalesReports.periodStart,
          periodEnd: commercialSalesReports.periodEnd,
          grossSalesCents: commercialSalesReports.grossSalesCents,
        })
        .from(commercialSalesReports)
        .where(and(
          eq(commercialSalesReports.organizationId, orgId),
          eq(commercialSalesReports.leaseId, lease.id),
          lte(commercialSalesReports.periodStart, parsed.data.periodEnd),
          gte(commercialSalesReports.periodEnd, parsed.data.periodStart),
        ))
        .orderBy(asc(commercialSalesReports.periodStart));
      const isInside = (r: SalesPeriod) => r.periodStart >= parsed.data.periodStart && r.periodEnd <= parsed.data.periodEnd;
      const salesRows = touching.filter(isInside);
      // Reports saved before overlaps were refused can still count a day twice.
      const overlapping = overlappingReports(salesRows);
      if (overlapping.length > 0) {
        return Errors.conflict(
          res,
          `The sales reports for ${listed(overlapping.map(periodName))} overlap, so some sales would be counted twice. No amount is worked out until that is fixed: remove the report that is wrong, then try again.`,
          { reason: "reports_overlap", reportIds: overlapping.map((r) => r.id) },
        );
      }
      const grossSalesCents = salesRows.length
        ? salesRows.reduce((s, r) => s + Number(r.grossSalesCents), 0)
        : null;

      // Period base rent = the ESCALATION-AWARE base summed across the window's
      // months (a natural breakpoint is base rent ÷ rate, so it must track the
      // lease's scheduled rent, not a flat approximation). With no escalation
      // steps this equals monthlyRentCents × months, unchanged.
      const periodMonths = monthsInPeriod(parsed.data.periodStart, parsed.data.periodEnd);
      const scheduleRows = await db
        .select({
          effectiveMonth: leaseRentSchedule.effectiveMonth,
          stepType: leaseRentSchedule.stepType,
          amountCents: leaseRentSchedule.amountCents,
          pctBps: leaseRentSchedule.pctBps,
          cpiIndexBase: leaseRentSchedule.cpiIndexBase,
          cpiIndexCurrent: leaseRentSchedule.cpiIndexCurrent,
          floorPctBps: leaseRentSchedule.floorPctBps,
          ceilingPctBps: leaseRentSchedule.ceilingPctBps,
        })
        .from(leaseRentSchedule)
        .where(and(
          eq(leaseRentSchedule.organizationId, orgId),
          eq(leaseRentSchedule.leaseId, lease.id),
        ));
      const steps = scheduleRows.map((r) => ({
        effectiveMonth: String(r.effectiveMonth).slice(0, 10),
        stepType: r.stepType,
        amountCents: r.amountCents ?? null,
        pctBps: r.pctBps ?? null,
        cpiIndexBase: r.cpiIndexBase != null ? Number(r.cpiIndexBase) : null,
        cpiIndexCurrent: r.cpiIndexCurrent != null ? Number(r.cpiIndexCurrent) : null,
        floorPctBps: r.floorPctBps ?? null,
        ceilingPctBps: r.ceilingPctBps ?? null,
      }));
      const periodBaseRentCents =
        lease.monthlyRentCents != null && periodMonths > 0
          ? sumEffectiveBaseRentOverPeriod(lease.monthlyRentCents, steps, parsed.data.periodStart, periodMonths)
          : null;

      const result = computePercentageRent({
        lease: {
          pctRentBps: lease.pctRentBps,
          pctRentBreakpointType: lease.pctRentBreakpointType as "natural" | "artificial" | null,
          pctRentArtificialBreakpointCents: lease.pctRentArtificialBreakpointCents,
          periodBaseRentCents,
        },
        grossSalesCents,
      });

      const reportsLeftOut = touching.filter((r) => !isInside(r));
      if (result.refusedReason) {
        if (salesRows.length === 0 && reportsLeftOut.length > 0) {
          const one = reportsLeftOut.length === 1;
          return Errors.badRequest(
            res,
            `No sales can be counted for this period. The ${one ? "report" : "reports"} for ${listed(reportsLeftOut.map(periodName))} ` +
              `${one ? "was" : "were"} left out, because part of ${one ? "it" : "each"} falls outside the period. Use dates that cover the whole report.`,
          );
        }
        return Errors.badRequest(res, result.refusedReason);
      }

      return res.json({
        percentageRent: result,
        period: { start: parsed.data.periodStart, end: parsed.data.periodEnd, months: periodMonths },
        salesReportCount: salesRows.length,
        reportsCounted: salesRows,
        reportsLeftOut,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Lease rent schedule — the escalation steps ─────────────────────────────
  // Re-defining the same (lease, effectiveMonth) UPSERTs so the schedule stays
  // unambiguous at every point in time. The rent for a month is COMPUTED from
  // the applicable step by the later escalation engine, not stored here.
  app.post("/api/leases/:id/rent-schedule", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = rentScheduleStepSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const [saved] = await db.insert(leaseRentSchedule).values({
        organizationId: orgId,
        leaseId: lease.id,
        effectiveMonth: parsed.data.effectiveMonth,
        stepType: parsed.data.stepType,
        amountCents: parsed.data.amountCents ?? null,
        pctBps: parsed.data.pctBps ?? null,
        cpiIndexBase: parsed.data.cpiIndexBase != null ? String(parsed.data.cpiIndexBase) : null,
        cpiIndexCurrent: parsed.data.cpiIndexCurrent != null ? String(parsed.data.cpiIndexCurrent) : null,
        cpiIndexName: parsed.data.cpiIndexName ?? null,
        cpiIndexPublishedOn: parsed.data.cpiIndexPublishedOn ?? null,
        floorPctBps: parsed.data.floorPctBps ?? null,
        ceilingPctBps: parsed.data.ceilingPctBps ?? null,
      })
        .onConflictDoUpdate({
          target: [leaseRentSchedule.leaseId, leaseRentSchedule.effectiveMonth],
          set: {
            stepType: parsed.data.stepType,
            amountCents: parsed.data.amountCents ?? null,
            pctBps: parsed.data.pctBps ?? null,
            cpiIndexBase: parsed.data.cpiIndexBase != null ? String(parsed.data.cpiIndexBase) : null,
            cpiIndexCurrent: parsed.data.cpiIndexCurrent != null ? String(parsed.data.cpiIndexCurrent) : null,
            cpiIndexName: parsed.data.cpiIndexName ?? null,
            cpiIndexPublishedOn: parsed.data.cpiIndexPublishedOn ?? null,
            floorPctBps: parsed.data.floorPctBps ?? null,
            ceilingPctBps: parsed.data.ceilingPctBps ?? null,
          },
        })
        .returning();

      logger.info("[W4] rent schedule step recorded", {
        orgId, leaseId: lease.id, stepId: saved?.id, stepType: saved?.stepType,
      });
      return res.json({ step: saved });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  app.get("/api/leases/:id/rent-schedule", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select({ id: rentalLeases.id }).from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const steps = await db.select().from(leaseRentSchedule)
        .where(and(
          eq(leaseRentSchedule.organizationId, orgId),
          eq(leaseRentSchedule.leaseId, lease.id),
        ))
        .orderBy(asc(leaseRentSchedule.effectiveMonth));
      return res.json({ steps, count: steps.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Remove a step that was typed wrong. Refused once rent was charged with it.
  app.delete("/api/leases/:id/rent-schedule/:stepId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const removed = await refusedOr(RecordInUse, removeRentStep({
        organizationId: orgId, leaseId: routeParam(req.params.id), stepId: routeParam(req.params.stepId),
      }));
      if (removed instanceof RecordInUse) return Errors.conflict(res, removed.message, { reason: "in_use" });
      if (!removed) return Errors.notFound(res, "Rent step");
      logger.info("[W4] rent schedule step removed", {
        orgId, userId: getUserId(req), leaseId: removed.leaseId, stepId: removed.id, effectiveMonth: removed.effectiveMonth,
        stepType: removed.stepType, amountCents: removed.amountCents, pctBps: removed.pctBps,
      });
      return res.json({ removed: true, id: removed.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Commercial contractual late fee — a PROPOSAL from the lease's own terms ─
  // The symmetric counterpart to the residential statutory late-fee proposal:
  // this computes a late fee from the lease's CONTRACTUAL terms (type, amount/
  // rate, grace, cap), routed by the LEASE's kind (W-14) — a lease with no
  // commercial terms is refused to the statutory endpoint, which enforces the
  // legal cap. Refuses (400) when the lease has no contractual late-fee term
  // or a shape is missing its parameter — it never invents a fee. Proposal
  // only: it posts no charge (be the rail, not the provider).
  app.post("/api/rent-charges/:id/commercial-late-fee", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = z.object({ asOf: isoDate.optional() }).safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [stored] = await db.select().from(rentCharges)
        .where(and(eq(rentCharges.id, routeParam(req.params.id)), eq(rentCharges.organizationId, orgId)));
      if (!stored) return Errors.notFound(res, "Rent charge");
      if (refuseVoidedCharge(res, stored)) return;

      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, stored.leaseId), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      // W-14: the contractual lane refuses by the LEASE's kind, not the org's.
      if (refuseContractualLateFeeForResidentialLease(res, lease)) return;

      // What was owed on that day, not today. Once it was paid, the fee stops there.
      const owed = await chargeOwedOn(stored, parsed.data.asOf ?? zoneTodayIso(req.organization?.timezone));
      if (owed.balanceCents <= 0) return Errors.badRequest(res, "Nothing was owed on this charge, so there is no late fee to work out.");
      if (owed.paidOn && owed.paidOn <= stored.dueDate) return Errors.badRequest(res, "This charge was paid by its due date, so there is no late fee.");
      const charge = { ...stored, balanceCents: owed.balanceCents };
      const asOf = new Date(owed.day);
      const daysLate = daysOverdue(charge.dueDate, asOf) ?? 0;

      const tenantPart = await tenantPartOf(orgId, lease, charge);
      const result = computeCommercialLateFee({
        lease: {
          lateFeeType: lease.lateFeeType,
          lateFeeFlatCents: lease.lateFeeFlatCents,
          lateFeePctBps: lease.lateFeePctBps,
          lateFeeGraceDays: lease.lateFeeGraceDays,
          lateFeeMaxCents: lease.lateFeeMaxCents,
          lateFeePerDayCents: lease.lateFeePerDayCents,
        },
        overdueBalanceCents: tenantPart ? tenantPart.unpaidCents : charge.balanceCents,
        daysLate,
      });

      if (result.refusedReason) {
        return Errors.badRequest(res, result.refusedReason);
      }
      // A housing authority pays part of this rent: only the tenant's own unpaid share can take a fee.
      const noFee = tenantPart && !result.withinGrace && result.basis !== "none" ? noFeeOnTenantPart(tenantPart) : null;
      if (noFee) return Errors.conflict(res, noFee);

      // Proposal only — nothing is posted. RangeMeridian has no manual-charge route yet,
      // so a fee the operator chooses to charge is recorded on their own books.
      return res.json({
        proposal: result,
        paidOn: owed.paidOn,
        charge: {
          id: charge.id,
          balanceCents: charge.balanceCents,
          dueDate: charge.dueDate,
          daysLate,
          ...(tenantPart?.known ? { tenantUnpaidCents: tenantPart.unpaidCents } : {}),
        },
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Per-square-foot metrics — commercial rent quoted the commercial way ────
  // Base rent $/sqft/yr and occupancy cost $/sqft/yr (base + CAM estimate),
  // derived by the pure engine, which returns nulls (unavailable) rather than a
  // fabricated figure when the lease has no recorded rentable area. The base is
  // the rent IN EFFECT this month — the lease's escalation steps applied by the
  // canonical engine — not the lease's starting rent.
  app.get("/api/leases/:id/per-sqft", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [lease] = await db.select().from(rentalLeases)
        .where(and(eq(rentalLeases.id, routeParam(req.params.id)), eq(rentalLeases.organizationId, orgId)));
      if (!lease) return Errors.notFound(res, "Lease");

      const stepRows = await db
        .select({
          effectiveMonth: leaseRentSchedule.effectiveMonth,
          stepType: leaseRentSchedule.stepType,
          amountCents: leaseRentSchedule.amountCents,
          pctBps: leaseRentSchedule.pctBps,
          cpiIndexBase: leaseRentSchedule.cpiIndexBase,
          cpiIndexCurrent: leaseRentSchedule.cpiIndexCurrent,
          floorPctBps: leaseRentSchedule.floorPctBps,
          ceilingPctBps: leaseRentSchedule.ceilingPctBps,
        })
        .from(leaseRentSchedule)
        .where(and(
          eq(leaseRentSchedule.organizationId, orgId),
          eq(leaseRentSchedule.leaseId, lease.id),
        ));

      const metrics = computePerSqftMetrics({
        monthlyRentCents: lease.monthlyRentCents,
        scheduleSteps: stepRows.map((r) => ({
          effectiveMonth: String(r.effectiveMonth).slice(0, 10),
          stepType: r.stepType,
          amountCents: r.amountCents ?? null,
          pctBps: r.pctBps ?? null,
          // numeric columns arrive as strings — normalise for the engine.
          cpiIndexBase: r.cpiIndexBase != null ? Number(r.cpiIndexBase) : null,
          cpiIndexCurrent: r.cpiIndexCurrent != null ? Number(r.cpiIndexCurrent) : null,
          floorPctBps: r.floorPctBps ?? null,
          ceilingPctBps: r.ceilingPctBps ?? null,
        })),
        asOfMonth: zoneTodayIso(req.organization?.timezone).slice(0, 7),
        rentableSqft: lease.rentableSqft,
        camEstimateMonthlyCents: lease.camEstimateMonthlyCents,
        leaseType: lease.leaseType,
      });
      return res.json({ perSqft: metrics });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ==========================================================================
  // MOBILE-HOME CORE (Stage 2) — lot-vs-home rent split + utility billback.
  //
  // Two home-side capabilities the lot-lease beta lacked, wired behind the
  // existing Rentals doors (no new nav, no new route file). Every handler stores
  // or reads OPERATOR-SUPPLIED facts, or COMPUTES from them with a refuse-not-
  // fabricate engine. Money posture (founder ruling "be the rail, not the
  // provider"): the billback route computes + FREEZES a proposed statement and
  // posts NO rent_charge — the operator bills on their own rails, elsewhere.
  // No residential comps: the split's conversion-trade delta compares the
  // operator's OWN recorded POH/TOH rents, never a submarket comp.
  // ==========================================================================

  // ── A property's lot-vs-home split + POH/TOH mix ───────────────────────────
  // Reads the property's pads (for the recorded POH/TOH flag) and their active
  // leases' rent_charges (the operator-supplied lot/home components, taken from
  // the latest month a component was charged), then calls the pure engine. A
  // lease whose split is not recorded is REFUSED per-lease, never inferred.
  app.get("/api/properties/:propertyId/mobile-home/lot-rent-split", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      // The pads and their recorded ownership. A pad with no recorded POH/TOH
      // flag surfaces as unclassified — the engine refuses it, never guesses.
      const pads = await db
        .select({
          id: rentalUnits.id,
          label: rentalUnits.label,
          homeOwnership: rentalUnits.homeOwnership,
        })
        .from(rentalUnits)
        .where(and(
          eq(rentalUnits.organizationId, orgId),
          eq(rentalUnits.propertyId, propertyId),
          eq(rentalUnits.kind, "pad"),
        ));
      const padById = new Map(pads.map((p) => [p.id, p]));

      // The active leases sitting on those pads.
      const activeLeases = pads.length
        ? await db
            .select({ id: rentalLeases.id, unitId: rentalLeases.unitId })
            .from(rentalLeases)
            .where(and(
              eq(rentalLeases.organizationId, orgId),
              eq(rentalLeases.propertyId, propertyId),
              eq(rentalLeases.status, "active"),
              inArray(rentalLeases.unitId, pads.map((p) => p.id)),
            ))
        : [];

      // The operator-supplied lot/home components: the amount of the latest month
      // each component was charged for each lease. Null when not recorded → the
      // engine refuses that lease's split rather than infer it.
      const leaseIds = activeLeases.map((l) => l.id);
      const componentCharges = leaseIds.length
        ? await db
            .select({
              leaseId: rentCharges.leaseId,
              rentComponent: rentCharges.rentComponent,
              amountCents: rentCharges.amountCents,
              chargedForMonth: rentCharges.chargedForMonth,
            })
            .from(rentCharges)
            .where(and(
              eq(rentCharges.organizationId, orgId),
              inArray(rentCharges.leaseId, leaseIds),
              inArray(rentCharges.rentComponent, ["lot", "home"]),
              // A voided month says nothing about what the pad rents for.
              isNull(rentCharges.voidedAt),
            ))
        : [];

      // Reduce to the latest-month lot and home amount per lease.
      type Comp = { cents: number; month: string };
      const byLease = new Map<string, { lot?: Comp; home?: Comp }>();
      for (const c of componentCharges) {
        if (c.rentComponent !== "lot" && c.rentComponent !== "home") continue;
        const month = String(c.chargedForMonth);
        const slot = byLease.get(c.leaseId) ?? {};
        const key = c.rentComponent;
        const existing = slot[key];
        if (!existing || month > existing.month) {
          slot[key] = { cents: Number(c.amountCents), month };
        }
        byLease.set(c.leaseId, slot);
      }

      const inputs: LotRentLeaseInput[] = activeLeases.map((l) => {
        const pad = l.unitId ? padById.get(l.unitId) : undefined;
        const comp = byLease.get(l.id) ?? {};
        return {
          ref: pad?.label ?? l.id,
          homeOwnership: pad?.homeOwnership ?? null,
          lotRentCents: comp.lot?.cents ?? null,
          homeRentCents: comp.home?.cents ?? null,
        };
      });

      const summary = computeLotRentSplit(inputs);
      return res.json({ propertyId, padCount: pads.length, leaseCount: activeLeases.length, summary });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Meter reads — the submeter billback input (writer) ─────────────────────
  // A reading is an operator-asserted meter face. Re-recording the same
  // (pad, utility, date) UPSERTs (a correction) rather than double-listing it.
  app.post("/api/rentals/units/:id/meter-reads", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = meterReadSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [unit] = await db.select({ id: rentalUnits.id }).from(rentalUnits)
        .where(and(eq(rentalUnits.id, routeParam(req.params.id)), eq(rentalUnits.organizationId, orgId)));
      if (!unit) return Errors.notFound(res, "Rental unit");

      const [saved] = await db.insert(meterReads).values({
        organizationId: orgId,
        unitId: unit.id,
        utilityKind: parsed.data.utilityKind,
        readOn: parsed.data.readOn,
        reading: String(parsed.data.reading),
        notes: parsed.data.notes ?? null,
      })
        .onConflictDoUpdate({
          target: [meterReads.unitId, meterReads.utilityKind, meterReads.readOn],
          set: {
            reading: String(parsed.data.reading),
            notes: parsed.data.notes ?? null,
          },
        })
        .returning();

      logger.info("[MH] meter read recorded", {
        orgId, unitId: unit.id, utilityKind: parsed.data.utilityKind, readId: saved?.id,
      });
      return res.json({ meterRead: saved });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Meter reads — list for a unit (reader), optionally by utility ──────────
  app.get("/api/rentals/units/:id/meter-reads", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [unit] = await db.select({ id: rentalUnits.id }).from(rentalUnits)
        .where(and(eq(rentalUnits.id, routeParam(req.params.id)), eq(rentalUnits.organizationId, orgId)));
      if (!unit) return Errors.notFound(res, "Rental unit");

      const utilityFilter = utilityKindEnum.safeParse(req.query.utilityKind);
      const reads = await db.select().from(meterReads)
        .where(and(
          eq(meterReads.organizationId, orgId),
          eq(meterReads.unitId, unit.id),
          ...(utilityFilter.success ? [eq(meterReads.utilityKind, utilityFilter.data)] : []),
        ))
        .orderBy(desc(meterReads.readOn));
      return res.json({ reads, count: reads.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // Remove a reading that was typed wrong. Refused once a saved statement billed from it.
  app.delete("/api/rentals/units/:id/meter-reads/:readId", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const removed = await refusedOr(RecordInUse, removeMeterRead({
        organizationId: orgId, unitId: routeParam(req.params.id), readId: routeParam(req.params.readId),
      }));
      if (removed instanceof RecordInUse) return Errors.conflict(res, removed.message, { reason: "in_use" });
      if (!removed) return Errors.notFound(res, "Meter reading");
      logger.info("[MH] meter read removed", {
        orgId, userId: getUserId(req), unitId: removed.unitId, readId: removed.id,
        utilityKind: removed.utilityKind, readOn: removed.readOn, reading: removed.reading,
      });
      return res.json({ removed: true, id: removed.id });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Generate a utility billback — compute + FREEZE, propose per-pad charges ─
  // SUBMETER pairs each pad's two latest meter_reads; RUBS allocates the master
  // bill by a recorded basis (occupants supplied per-pad, sqft from the unit
  // record, equal trivial). Refuses (400, writes nothing) when the WHOLE
  // computation is not producible. On success it FREEZES one utility_bills row
  // per BILLED pad (the exhibit) and RETURNS the proposed per-pad charge lines —
  // it posts NO rent_charge and moves no money (be the rail, not the provider).
  app.post("/api/properties/:propertyId/utility-billback/generate", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = utilityBillbackSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (parsed.data.periodEnd < parsed.data.periodStart) {
        return Errors.badRequest(res, "periodEnd must not precede periodStart");
      }

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      const pads = await db
        .select({ id: rentalUnits.id, label: rentalUnits.label, squareFeet: rentalUnits.squareFeet })
        .from(rentalUnits)
        .where(and(
          eq(rentalUnits.organizationId, orgId),
          eq(rentalUnits.propertyId, propertyId),
          eq(rentalUnits.kind, "pad"),
          // A retired pad is gone from the park: it is neither billed nor named.
          ne(rentalUnits.status, "retired"),
        ));
      if (pads.length === 0) return Errors.badRequest(res, "This property has no pads to bill");
      // Deterministic order: by pad name, numbers read as numbers (Pad 2 before Pad 10),
      // id as the tiebreak — so the rounding-remainder pad is the same on every run.
      pads.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }) || a.id.localeCompare(b.id));

      // Occupied = has an active lease today. A vacant pad is never billed and never
      // refused for a missing read or basis; the statement names it as operator-absorbed.
      const activeOnPads = await db
        .select({ unitId: rentalLeases.unitId })
        .from(rentalLeases)
        .where(and(
          eq(rentalLeases.organizationId, orgId),
          eq(rentalLeases.propertyId, propertyId),
          eq(rentalLeases.status, "active"),
          inArray(rentalLeases.unitId, pads.map((p) => p.id)),
        ));
      const occupiedIds = new Set(activeOnPads.map((l) => l.unitId));

      const utilityKind = parsed.data.utilityKind as UtilityKind;
      let result;
      if (parsed.data.method === "submeter") {
        // The read-period rule (pairPeriodReads, founder ruling 2026-12-20):
        // both reads must be dated inside [periodStart, periodEnd]. The opening
        // read is the oldest in the window, the closing read the newest. The
        // query is bounded on both sides, and the helper applies the window
        // again, so a read from an earlier month can never open this period.
        const submeterPads: SubmeterPadInput[] = [];
        for (const pad of pads) {
          const reads = await db
            .select({ reading: meterReads.reading, readOn: meterReads.readOn })
            .from(meterReads)
            .where(and(
              eq(meterReads.organizationId, orgId),
              eq(meterReads.unitId, pad.id),
              eq(meterReads.utilityKind, utilityKind),
              gte(meterReads.readOn, parsed.data.periodStart),
              lte(meterReads.readOn, parsed.data.periodEnd),
            ))
            .orderBy(asc(meterReads.readOn));
          const pair = pairPeriodReads(
            reads.map((r) => ({ reading: Number(r.reading), readOn: r.readOn })),
            parsed.data.periodStart,
            parsed.data.periodEnd,
          );
          submeterPads.push({
            unitId: pad.id,
            label: pad.label,
            occupied: occupiedIds.has(pad.id),
            currentReading: pair.currentReading,
            priorReading: pair.priorReading,
            readsRefusedReason: pair.readsRefusedReason,
          });
        }
        result = computeUtilityBillback({
          method: "submeter",
          ratePerUnitCents: parsed.data.ratePerUnitCents ?? null,
          pads: submeterPads,
        });
      } else if (parsed.data.method === "fixed_share") {
        result = computeUtilityBillback({
          method: "fixed_share",
          masterBillCents: parsed.data.masterBillCents ?? null,
          pads: pads.map((pad) => ({
            unitId: pad.id,
            label: pad.label,
            occupied: occupiedIds.has(pad.id),
            shareBps: parsed.data.fixedShareBpsByUnitId?.[pad.id] ?? null,
          })),
        });
      } else {
        const basis = parsed.data.basis ?? null;
        const rubsPads: RubsPadInput[] = pads.map((pad) => {
          let basisValue: number | null = null;
          if (basis === "sqft") basisValue = pad.squareFeet ?? null;
          else if (basis === "occupants") basisValue = parsed.data.occupantsByUnitId?.[pad.id] ?? null;
          return { unitId: pad.id, label: pad.label, occupied: occupiedIds.has(pad.id), basisValue };
        });
        result = computeUtilityBillback({
          method: "rubs",
          masterBillCents: parsed.data.masterBillCents ?? null,
          basis,
          pads: rubsPads,
        });
      }

      // Honest whole-refusal — write nothing, say exactly why.
      if (result.refusedReason) {
        return Errors.badRequest(res, result.refusedReason);
      }

      const statementMarkdown = renderUtilityBillbackStatement(result, {
        utilityKind,
        periodStart: parsed.data.periodStart,
        periodEnd: parsed.data.periodEnd,
      });

      // Freeze one row per BILLED pad (a refused pad has no bill to freeze — it is
      // still returned in the response so the operator sees why). Re-generating
      // UPSERTs the snapshot rather than double-billing the pad.
      const generatedAt = clock.now();
      const billedLines = result.perPad.filter((p) => p.refusedReason == null && p.allocatedCents != null);
      const labelById = new Map(pads.map((p) => [p.id, p.label]));
      const frozen = [];
      for (const line of billedLines) {
        const [saved] = await db.insert(utilityBills).values({
          organizationId: orgId,
          propertyId,
          unitId: line.unitId,
          utilityKind,
          periodStart: parsed.data.periodStart,
          periodEnd: parsed.data.periodEnd,
          method: result.method,
          masterBillCents: result.masterBillCents,
          allocatedCents: line.allocatedCents,
          basis: result.basis,
          coverageComplete: result.coverageComplete,
          statementMarkdown,
          generatedAt,
        })
          .onConflictDoUpdate({
            target: [
              utilityBills.unitId,
              utilityBills.utilityKind,
              utilityBills.periodStart,
              utilityBills.periodEnd,
            ],
            set: {
              method: result.method,
              masterBillCents: result.masterBillCents,
              allocatedCents: line.allocatedCents,
              basis: result.basis,
              coverageComplete: result.coverageComplete,
              statementMarkdown,
              generatedAt,
            },
          })
          .returning();
        if (saved) frozen.push(saved);
      }

      logger.info("[MH] utility billback generated", {
        orgId, propertyId, utilityKind, method: result.method,
        billedPads: billedLines.length, coverageComplete: result.coverageComplete,
      });
      return res.json({
        billback: result,
        statementMarkdown,
        proposedLines: result.perPad.map((p) => ({ ...p, label: labelById.get(p.unitId) ?? null })),
        // One printable statement per pad, in the same words the frozen statement uses.
        padStatements: result.perPad.map((p) => ({
          unitId: p.unitId,
          label: labelById.get(p.unitId) ?? null,
          text: renderPadStatement(result, p.unitId, {
            utilityKind,
            periodStart: parsed.data.periodStart,
            periodEnd: parsed.data.periodEnd,
          }),
        })),
        frozenCount: frozen.length,
        // Compute-only: no rent_charge is posted; the operator bills on their own rails.
        posted: false,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Utility bills — list a property's frozen billback statements (reader) ──
  app.get("/api/properties/:propertyId/utility-bills", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propertyId)) return Errors.badRequest(res, "Invalid property id");

      const utilityFilter = utilityKindEnum.safeParse(req.query.utilityKind);
      const bills = await db.select().from(utilityBills)
        .where(and(
          eq(utilityBills.organizationId, orgId),
          eq(utilityBills.propertyId, propertyId),
          ...(utilityFilter.success ? [eq(utilityBills.utilityKind, utilityFilter.data)] : []),
        ))
        .orderBy(desc(utilityBills.periodStart));
      return res.json({ bills, count: bills.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Chattel-title RECORD path — operator-asserted, verification-free ───────
  // Writes the pad's home_ownership (POH/TOH) + chattel-title columns. RECORD
  // ONLY: it stores what the operator asserts and NOTHING more — no DMV/registry
  // verification, no lienholder assertion, no title signing is implied or
  // performed. A partial update; only sent keys are written.
  app.patch("/api/rentals/units/:id/mobile-home", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = mobileHomeUnitSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const updates: Record<string, unknown> = { updatedAt: clock.now() };
      if (parsed.data.homeOwnership !== undefined) updates.homeOwnership = parsed.data.homeOwnership;
      if (parsed.data.chattelTitleType !== undefined) updates.chattelTitleType = parsed.data.chattelTitleType;
      if (parsed.data.chattelVin !== undefined) updates.chattelVin = parsed.data.chattelVin;
      if (parsed.data.chattelTitleStatus !== undefined) updates.chattelTitleStatus = parsed.data.chattelTitleStatus;
      if (parsed.data.chattelTitleNotes !== undefined) updates.chattelTitleNotes = parsed.data.chattelTitleNotes;

      const [updated] = await db.update(rentalUnits).set(updates)
        .where(and(eq(rentalUnits.id, routeParam(req.params.id)), eq(rentalUnits.organizationId, orgId)))
        .returning();
      if (!updated) return Errors.notFound(res, "Rental unit");

      logger.info("[MH] mobile-home unit record updated", {
        orgId, unitId: updated.id, fields: Object.keys(parsed.data),
      });
      return res.json({
        unit: updated,
        // Stated on the wire so no client can imply otherwise.
        record:
          "This records what you asserted about the home's ownership and title. RangeMeridian does not verify " +
          "the title with any DMV or registry and asserts no lien — it is your record, not a registration.",
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // SHORT-TERM RENTAL (STR) — nightly-stay reservations (STR Wave A).
  // ----------------------------------------------------------------------------
  //   POST  /api/properties/:propertyId/reservations         — record a stay (writer)
  //   GET   /api/properties/:propertyId/reservations         — list a property's stays (reader)
  //   POST  /api/properties/:propertyId/reservations/import  — import an operator's OWN channel CSV
  //   GET   /api/properties/:propertyId/str-metrics          — occupancy / ADR / RevPAR (engine call site)
  //   PATCH /api/reservations/:id/status                     — status transition; fires reservation.checkout
  //   GET   /api/reservations/:id/pnl                        — per-stay P&L (Wave B; refuse-not-fabricate)
  //   POST  /api/properties/:propertyId/turnovers/generate   — create a cleaning ticket per checkout (Wave B, idempotent)
  //   GET   /api/properties/:propertyId/turnovers            — list a property's turnover tasks (Wave B)
  //
  // REACHED (W2-STR, 2026-11-06): the Bookings tab on /leases
  // (client/src/components/rentals/bookings-panel.tsx) calls the record writer,
  // the list, the metrics, the status transition and the per-stay P&L. The
  // importer and the two turnover routes still have no screen — held for a
  // product decision, not deleted (see the W2-STR report).
  //
  // DELETED 2026-11-06 (W2-STR): GET /api/reservations/:id/pricing, the
  // "operator-set nightly-rate expectation". Its variance compared rate × nights
  // with the GROSS booking, and the gross carries the pass-through cleaning fee
  // and taxes — so a stay booked exactly at the operator's rate read as booked
  // ABOVE it. The achieved nightly rate is the ADR the Bookings tab already
  // shows. reservations.nightly_rate_cents stays in the schema (no migrations
  // this wave) with no writer and no reader.
  //
  // RECORD-ONLY (be the rail, not the provider): nothing here moves money — the
  // per-stay P&L TOTALS recorded facts. NO OTA vendor API and NO market/dynamic
  // suggested nightly rate — every number comes ONLY from the operator's own
  // recorded amounts, and a missing input REFUSES (null / unavailable line)
  // rather than fabricating.
  // ══════════════════════════════════════════════════════════════════════════

  // ── Record a reservation (writer) ─────────────────────────────────────────
  app.post("/api/properties/:propertyId/reservations", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = reservationRecordSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (parsed.data.checkOut <= parsed.data.checkIn) {
        return Errors.badRequest(res, "checkOut must be after checkIn");
      }

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      // A supplied unitId must belong to this property in this org — never trust it blindly.
      if (parsed.data.unitId) {
        const [unit] = await db.select({ id: rentalUnits.id }).from(rentalUnits)
          .where(and(
            eq(rentalUnits.id, parsed.data.unitId),
            eq(rentalUnits.organizationId, orgId),
            eq(rentalUnits.propertyId, propId),
          ));
        if (!unit) return Errors.badRequest(res, "unitId does not belong to this property");
      }

      // Same-stay guard — the importer's natural key (property + dates +
      // channel + guest). The unique index below cannot see a stay recorded
      // with no unit or no channel (NULLs are distinct in it), which is how the
      // Bookings form records one, so without this a re-entered stay would be
      // counted twice in every occupancy and revenue figure. A CANCELLED stay
      // does not block: there is no edit route, so cancelling a mis-entered
      // stay and recording it again is how an operator corrects one.
      const guestName = parsed.data.guestName?.trim() || null;
      const channel = parsed.data.channel ?? null;
      const [sameStay] = await db.select({ id: reservations.id }).from(reservations)
        .where(and(
          eq(reservations.organizationId, orgId),
          eq(reservations.propertyId, propId),
          eq(reservations.checkIn, parsed.data.checkIn),
          eq(reservations.checkOut, parsed.data.checkOut),
          channel == null ? isNull(reservations.channel) : eq(reservations.channel, channel),
          guestName == null ? isNull(reservations.guestName) : eq(reservations.guestName, guestName),
          inArray(reservations.status, RESERVATION_STATUSES.filter((s) => s !== "cancelled")),
        ));
      if (sameStay) {
        return Errors.badRequest(
          res,
          "This stay is already recorded on this property (same dates, channel and guest). To correct it, mark it cancelled and record it again.",
        );
      }

      const nights = windowNights(parsed.data.checkIn, parsed.data.checkOut);
      const [saved] = await db.insert(reservations).values({
        organizationId: orgId,
        propertyId: propId,
        unitId: parsed.data.unitId ?? null,
        guestName,
        channel,
        checkIn: parsed.data.checkIn,
        checkOut: parsed.data.checkOut,
        nights: nights ?? null,
        grossBookingCents: parsed.data.grossBookingCents ?? null,
        channelFeeCents: parsed.data.channelFeeCents ?? null,
        cleaningFeeCents: parsed.data.cleaningFeeCents ?? null,
        taxesCents: parsed.data.taxesCents ?? null,
        payoutCents: parsed.data.payoutCents ?? null,
        status: parsed.data.status ?? "booked",
        notes: parsed.data.notes ?? null,
      })
        // The (org, unit, check_in, channel) unique index is the importer's guard;
        // for a hand-recorded stay a conflict means the same stay already exists.
        .onConflictDoNothing()
        .returning();
      if (!saved) {
        return Errors.badRequest(res, "A reservation for this unit, check-in date and channel already exists");
      }

      logger.info("[STR] reservation recorded", {
        orgId, propId, reservationId: saved.id, channel: saved.channel, status: saved.status,
      });
      return res.json({ reservation: saved });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── List a property's reservations (reader) ───────────────────────────────
  app.get("/api/properties/:propertyId/reservations", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      const statusFilter = reservationStatusEnum.safeParse(req.query.status);
      const rows = await db.select().from(reservations)
        .where(and(
          eq(reservations.organizationId, orgId),
          eq(reservations.propertyId, propId),
          ...(statusFilter.success ? [eq(reservations.status, statusFilter.data)] : []),
        ))
        .orderBy(desc(reservations.checkIn));
      return res.json({ reservations: rows, count: rows.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Import an operator's OWN Airbnb/VRBO CSV export (parsed client-side) ────
  // Mirrors routes-rent-roll-import: every row is accounted for. NO vendor API —
  // this consumes the operator's own export. Idempotent on the (org, unit,
  // check_in, channel) key AND on an in-app natural-key check (so null-unit rows,
  // which most channel exports are, still dedupe). Returns a created-vs-duplicate
  // report whose numbers add up to rowsSubmitted.
  app.post("/api/properties/:propertyId/reservations/import", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = reservationImportSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      const summary = await db.transaction(async (tx) => {
        let createdCount = 0;
        let duplicateCount = 0;
        const skippedRows: Array<{ row: number; reason: string; message: string }> = [];

        for (let i = 0; i < parsed.data.rows.length; i++) {
          const row = parsed.data.rows[i];
          if (row.checkOut <= row.checkIn) {
            skippedRows.push({
              row: i + 1,
              reason: "invalid_dates",
              message: "check-out is not after check-in, so no stay was recorded for this row.",
            });
            continue;
          }
          const channel = row.channel ?? parsed.data.channel;

          // Resolve an operator's listing/unit label to an EXISTING unit only —
          // a stay's listing name is not a slot, so we never invent a unit here.
          let unitId: string | null = null;
          const label = row.unitLabel?.trim();
          if (label) {
            const [unit] = await tx.select({ id: rentalUnits.id }).from(rentalUnits)
              .where(and(
                eq(rentalUnits.organizationId, orgId),
                eq(rentalUnits.propertyId, propId),
                eq(rentalUnits.label, label),
              ));
            unitId = unit?.id ?? null;
          }

          const guestName = row.guestName?.trim() || null;

          // Natural-key dedupe (works even when unit_id is null): a stay is the
          // same stay if it shares property + dates + channel + guest.
          const [existing] = await tx.select({ id: reservations.id }).from(reservations)
            .where(and(
              eq(reservations.organizationId, orgId),
              eq(reservations.propertyId, propId),
              eq(reservations.checkIn, row.checkIn),
              eq(reservations.checkOut, row.checkOut),
              eq(reservations.channel, channel),
              guestName == null ? isNull(reservations.guestName) : eq(reservations.guestName, guestName),
            ));
          if (existing) {
            duplicateCount++;
            continue;
          }

          const nights = windowNights(row.checkIn, row.checkOut);
          const inserted = await tx.insert(reservations).values({
            organizationId: orgId,
            propertyId: propId,
            unitId,
            guestName,
            channel,
            checkIn: row.checkIn,
            checkOut: row.checkOut,
            nights: nights ?? null,
            grossBookingCents: row.grossBookingCents ?? null,
            channelFeeCents: row.channelFeeCents ?? null,
            cleaningFeeCents: row.cleaningFeeCents ?? null,
            taxesCents: row.taxesCents ?? null,
            payoutCents: row.payoutCents ?? null,
            status: "booked",
            notes: "Imported from operator's channel CSV export.",
          })
            // Belt for the unit-keyed unique index (the app check above handles null-unit rows).
            .onConflictDoNothing()
            .returning({ id: reservations.id });
          if (inserted.length > 0) createdCount++;
          else duplicateCount++;
        }

        return { createdCount, duplicateCount, skippedRows };
      });

      logger.info("[STR] reservations imported", {
        orgId, propId,
        rowsSubmitted: parsed.data.rows.length,
        createdCount: summary.createdCount,
        duplicateCount: summary.duplicateCount,
        skippedRowCount: summary.skippedRows.length,
      });
      // created + duplicate + skipped must equal rowsSubmitted — the caller can check.
      return res.json({
        ...summary,
        skippedRowCount: summary.skippedRows.length,
        rowsSubmitted: parsed.data.rows.length,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── STR performance metrics — the engine's production call site (reader) ───
  // availableUnitNights is derived from the property's ACTIVE rental_units count
  // × the window's nights. When the property has no units on record (or the
  // window is empty), the denominator is not derivable and the engine REFUSES
  // occupancy + RevPAR (null) rather than fabricate one. ADR refuses (null) when
  // nothing was booked. Never a market/suggested rate — the operator's own
  // recorded amounts only.
  app.get("/api/properties/:propertyId/str-metrics", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");
      const q = strMetricsQuerySchema.safeParse(req.query);
      if (!q.success) return Errors.validationFailed(res, q.error.issues);
      if (q.data.windowEnd <= q.data.windowStart) {
        return Errors.badRequest(res, "windowEnd must be after windowStart");
      }

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      const read = await readStrMetrics(orgId, propId, q.data.windowStart, q.data.windowEnd);
      return res.json({
        metrics: read.metrics,
        window: read.window,
        activeUnitCount: read.activeUnitCount,
        availableUnitNights: read.availableUnitNights,
        reservationCount: read.reservationCount,
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Reservation status transition (writer) — fires reservation.checkout ────
  // A genuine transition INTO 'checked_out' (from any other status) is the real
  // production seam that fires the STR turnover-cleaning workflow. Fire-and-
  // forget after the write commits — a workflow failure never fails the update.
  app.patch("/api/reservations/:id/status", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = reservationStatusUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [current] = await db.select().from(reservations)
        .where(and(eq(reservations.id, routeParam(req.params.id)), eq(reservations.organizationId, orgId)));
      if (!current) return Errors.notFound(res, "Reservation");

      const [updated] = await db.update(reservations)
        .set({ status: parsed.data.status, updatedAt: clock.now() })
        .where(and(eq(reservations.id, routeParam(req.params.id)), eq(reservations.organizationId, orgId)))
        .returning();

      // Emit ONLY on a genuine transition into checked_out (not a re-save of an
      // already-checked-out stay), so a turnover fires once per checkout.
      if (parsed.data.status === "checked_out" && current.status !== "checked_out") {
        emitReservationCheckout({
          organizationId: orgId,
          reservationId: updated.id,
          propertyId: updated.propertyId,
          unitId: updated.unitId ?? null,
          guestName: updated.guestName ?? null,
          checkOut: String(updated.checkOut),
          channel: updated.channel ?? null,
        });
      }

      logger.info("[STR] reservation status updated", {
        orgId, reservationId: updated.id, from: current.status, to: updated.status,
      });
      return res.json({ reservation: updated });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Per-stay P&L (reader, STR Wave B) ──────────────────────────────────────
  // net = gross − channelFee − cleaningFee − taxes − allocatedOperatingExpense.
  // Loads the reservation + the property's OPERATING property_expenses (noi.ts's
  // isOperating rule — never mortgage_interest/depreciation), allocates them to
  // the stay's nights over the expense window, and hands both to the pure engine
  // (shared/rental/stayPnl.ts). REFUSE-NOT-FABRICATE: an unrecorded fee omits its
  // line and the net refuses (null); no measured op-ex leaves the op-ex line
  // unavailable (disclosed) rather than a guessed 40%-of-revenue ratio. RECORD-
  // ONLY: nothing here moves money.
  app.get("/api/reservations/:id/pnl", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const [reservation] = await db.select().from(reservations)
        .where(and(eq(reservations.id, routeParam(req.params.id)), eq(reservations.organizationId, orgId)));
      if (!reservation) return Errors.notFound(res, "Reservation");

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

      return res.json({ reservationId: reservation.id, stayNights, pnl, allocation });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── Turnover / cleaning scheduling (writer, STR Wave B) ────────────────────
  // Creates ONE cleaning maintenance_ticket per checkout, REUSING the existing
  // maintenance_tickets table (category 'cleaning') — no new table. IDEMPOTENT:
  // keyed on the ticket's reservation_id via the partial unique index, so a
  // re-run never double-creates a turnover for a checkout already turned into a
  // ticket. Deterministic off recorded checkout dates — no external data, no
  // money movement (a turnover is a task, not a payment).
  app.post("/api/properties/:propertyId/turnovers/generate", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");
      const parsed = turnoverGenerateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      // Default: every non-cancelled stay (a cancelled booking earns no checkout,
      // hence no turnover). An explicit statuses filter narrows further.
      const statuses = parsed.data.statuses ?? RESERVATION_STATUSES.filter((s) => s !== "cancelled");
      const stays = await db.select().from(reservations)
        .where(and(
          eq(reservations.organizationId, orgId),
          eq(reservations.propertyId, propId),
          inArray(reservations.status, statuses),
        ))
        .orderBy(desc(reservations.checkOut));

      const summary = await db.transaction(async (tx) => {
        let createdCount = 0;
        let existingCount = 0;
        const createdTicketIds: string[] = [];
        for (const stay of stays) {
          // Idempotent: a reservation already turned into a turnover is skipped.
          const [existing] = await tx.select({ id: maintenanceTickets.id }).from(maintenanceTickets)
            .where(and(
              eq(maintenanceTickets.organizationId, orgId),
              eq(maintenanceTickets.reservationId, stay.id),
            ));
          if (existing) { existingCount++; continue; }

          const checkOut = String(stay.checkOut);
          const description = stay.guestName
            ? `Auto-generated turnover cleaning for the stay ending ${checkOut} (guest ${stay.guestName}).`
            : `Auto-generated turnover cleaning for the stay ending ${checkOut}.`;
          const inserted = await tx.insert(maintenanceTickets).values({
            organizationId: orgId,
            propertyId: propId,
            reservationId: stay.id,
            title: `Turnover cleaning — checkout ${checkOut}`,
            description,
            category: "cleaning",
            severity: "standard",
            status: "open",
          })
            // Belt for the (org, reservation_id) partial unique index: a
            // concurrent generate loses the INSERT rather than double-creating.
            .onConflictDoNothing()
            .returning({ id: maintenanceTickets.id });
          if (inserted.length > 0) { createdCount++; createdTicketIds.push(inserted[0].id); }
          else existingCount++;
        }
        return { createdCount, existingCount, createdTicketIds };
      });

      logger.info("[STR] turnovers generated", {
        orgId, propId,
        candidateCount: stays.length,
        createdCount: summary.createdCount,
        existingCount: summary.existingCount,
      });
      return res.json({ ...summary, candidateCount: stays.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── List a property's turnover tasks (reader, STR Wave B) ──────────────────
  // The turnover tickets are exactly the maintenance_tickets carrying a
  // reservation_id (the turnover marker) — ordinary tickets have none.
  app.get("/api/properties/:propertyId/turnovers", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const orgId = getOrganizationId(req);
      const propId = Number(routeParam(req.params.propertyId));
      if (!Number.isInteger(propId)) return Errors.badRequest(res, "Invalid property id");

      const [property] = await db.select({ id: properties.id }).from(properties)
        .where(and(eq(properties.id, propId), eq(properties.organizationId, orgId)));
      if (!property) return Errors.notFound(res, "Property");

      const rows = await db.select().from(maintenanceTickets)
        .where(and(
          eq(maintenanceTickets.organizationId, orgId),
          eq(maintenanceTickets.propertyId, propId),
          isNotNull(maintenanceTickets.reservationId),
        ))
        .orderBy(desc(maintenanceTickets.createdAt));
      return res.json({ turnovers: rows, count: rows.length });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });
}
