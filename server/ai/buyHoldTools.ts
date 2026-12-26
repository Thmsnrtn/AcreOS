/**
 * Pax buy-and-hold tool family (promised bar item (c) for buy_and_hold).
 *
 * The reads and the two record changes go through the SAME service layer the
 * REST routes use: the rent ledger reads in routes-rent-ledger.ts read the
 * same tables shaped here, `recordRentPayment`
 * (services/rental/paymentPosting.ts) is the one payment writer, and
 * `generateScheduledCharges` (services/rental/rentChargeGenerator.ts) is the
 * one scheduled-charge writer. The organization always comes from the
 * session (`orgId`), never from a model-supplied argument.
 *
 * Tenant PII discipline: tenant identity/contact is exposed ONLY by
 * `paxGetTenants`, whose intent scope is `tenant_pii_read` — a PII scope, so
 * the chokepoint in tools.ts refuses even an unidentified caller who lacks
 * it. Even that tool never returns date of birth, government-id fragments or
 * screening fields. Every other tool in this family is shaped WITHOUT tenant
 * names, emails or phones (leases and the rent roll carry unit labels and
 * amounts, not people).
 *
 * FD5: there is NO tenant-facing send tool here — no notice, reminder or
 * message of any kind. Pax records and reads; a send to a tenant stays on
 * the operator's own surfaces behind a human tap.
 *
 * Money fence: `paxRecordRentPayment` is a LEDGER entry of money the
 * landlord already received on their own rails (their own Stripe Standard
 * account or outside Eighty Chains). It charges nothing, moves nothing, and holds
 * nothing — the same posture as paymentPosting.ts itself.
 *
 * Cross-book honesty (RW-D): every read states its coverage — the rent roll
 * covers only units, leases and charges entered or imported into THIS
 * account; a landlord with units managed elsewhere will not see them here.
 */
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  decisionSnapshots,
  properties,
  propertyExpenses,
  rentCharges,
  rentPaymentAllocations,
  rentPayments,
  rentalLeases,
  rentalUnits,
  tenants,
} from "@shared/schema";
import { toolRefusal, type RefusalParts } from "@shared/refusal/plainRefusal";
import {
  PROPERTY_EXPENSE_CATEGORIES,
  isOperatingCategory,
  type PropertyExpenseCategory,
} from "@shared/rental/propertyExpense";
import { isCalendarDate } from "@shared/dates/calendar";
import { clock } from "../utils/clock";

export type BuyHoldToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIST_CAP = 100;

const RENT_BOOK_NOT_COVERED =
  "It covers only the units, leases and charges entered or imported into THIS account — " +
  "it does not include properties or tenants managed in another system, or any other account's rentals.";

function coverage(what: string): string {
  return `Coverage: ${what} ${RENT_BOOK_NOT_COVERED}`;
}

const noLease = (): BuyHoldToolOutcome => ({
  ok: false,
  refusal: {
    what: "No lease with that id is in this account",
    why: "It may have been removed, or the id came from another list",
    unlock: "Ask me to list your leases and pick the one you mean",
  },
});

const badLeaseId = (): BuyHoldToolOutcome => ({
  ok: false,
  refusal: {
    what: "That is not a lease id",
    why: "Lease ids are long identifiers, not a unit label or an address",
    unlock: "Ask me to list your leases and use the id it shows",
  },
});

async function loadLease(orgId: number, leaseId: unknown) {
  if (typeof leaseId !== "string" || !UUID.test(leaseId.trim())) return "bad_id" as const;
  const { db } = await import("../db");
  const [row] = await db
    .select()
    .from(rentalLeases)
    .where(and(eq(rentalLeases.id, leaseId.trim()), eq(rentalLeases.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}

function shapeLease(row: typeof rentalLeases.$inferSelect) {
  return {
    id: row.id,
    propertyId: row.propertyId,
    unitId: row.unitId ?? null,
    unitLabel: row.unitLabel ?? null,
    status: row.status,
    startDate: row.startDate,
    endDate: row.endDate ?? null,
    monthlyRentCents: row.monthlyRentCents,
    rentDueDayOfMonth: row.rentDueDayOfMonth,
    securityDepositCents: row.securityDepositCents,
    state: row.state,
  };
}

/**
 * The rent roll: occupancy over rental_units (a never-leased unit counts as
 * vacant — the same denominator rule as GET /api/rent-roll/occupancy), plus
 * one line per unit with its active lease and open balance. No tenant PII.
 */
export async function paxGetRentRoll(orgId: number): Promise<BuyHoldToolOutcome> {
  const { db } = await import("../db");
  const units = await db
    .select()
    .from(rentalUnits)
    .where(eq(rentalUnits.organizationId, orgId))
    .orderBy(asc(rentalUnits.label));
  const leases = await db
    .select()
    .from(rentalLeases)
    .where(and(eq(rentalLeases.organizationId, orgId), eq(rentalLeases.status, "active")));
  const openCharges = await db
    .select()
    .from(rentCharges)
    .where(eq(rentCharges.organizationId, orgId));
  const props = await db
    .select()
    .from(properties)
    .where(eq(properties.organizationId, orgId));

  const addressByProperty = new Map(props.map((p) => [p.id, p.address ?? null]));
  const leaseByUnit = new Map<string, typeof rentalLeases.$inferSelect>();
  for (const l of leases) if (l.unitId) leaseByUnit.set(l.unitId, l);
  const balanceByLease = new Map<string, number>();
  const overdueByLease = new Map<string, number>();
  const today = clock.now().toISOString().slice(0, 10);
  for (const c of openCharges) {
    if (c.balanceCents > 0) {
      balanceByLease.set(c.leaseId, (balanceByLease.get(c.leaseId) ?? 0) + c.balanceCents);
      if (String(c.dueDate).slice(0, 10) < today) {
        overdueByLease.set(c.leaseId, (overdueByLease.get(c.leaseId) ?? 0) + c.balanceCents);
      }
    }
  }

  const rentable = units.filter((u) => u.status === "active");
  const lines = units.slice(0, LIST_CAP).map((u) => {
    const lease = (u.id ? leaseByUnit.get(u.id) : undefined) ?? null;
    return {
      unitId: u.id,
      propertyId: u.propertyId,
      propertyAddress: addressByProperty.get(u.propertyId) ?? null,
      label: u.label,
      kind: u.kind,
      status: u.status,
      marketRentCents: u.marketRentCents ?? null,
      occupied: lease !== null,
      leaseId: lease?.id ?? null,
      monthlyRentCents: lease?.monthlyRentCents ?? null,
      openBalanceCents: lease ? (balanceByLease.get(lease.id) ?? 0) : 0,
      overdueCents: lease ? (overdueByLease.get(lease.id) ?? 0) : 0,
    };
  });
  const occupied = rentable.filter((u) => leaseByUnit.has(u.id)).length;
  return {
    ok: true,
    data: {
      coverage: coverage(
        `this answer reads THIS account's rent roll only — ${units.length} unit${units.length === 1 ? "" : "s"} on record, ${lines.length} shown. ` +
          "An empty rent roll is reported as empty, never as fully paid or fully occupied.",
      ),
      asOf: today,
      occupancy: {
        rentableUnits: rentable.length,
        occupiedUnits: occupied,
        vacantUnits: rentable.length - occupied,
        offlineUnits: units.filter((u) => u.status === "offline").length,
        retiredUnits: units.filter((u) => u.status === "retired").length,
        occupancyPct: rentable.length === 0 ? null : Math.round((occupied / rentable.length) * 1000) / 10,
      },
      totalOpenBalanceCents: [...balanceByLease.values()].reduce((s, v) => s + v, 0),
      totalOverdueCents: [...overdueByLease.values()].reduce((s, v) => s + v, 0),
      units: lines,
    },
  };
}

export async function paxGetRentalLeases(
  orgId: number,
  args: { status?: string },
): Promise<BuyHoldToolOutcome> {
  const { db } = await import("../db");
  const conditions = [eq(rentalLeases.organizationId, orgId)];
  const status = typeof args.status === "string" ? args.status.trim() : "";
  if (status) conditions.push(eq(rentalLeases.status, status as (typeof rentalLeases.$inferSelect)["status"]));
  const rows = await db
    .select()
    .from(rentalLeases)
    .where(and(...conditions))
    .orderBy(desc(rentalLeases.startDate))
    .limit(LIST_CAP + 1);
  const shown = rows.slice(0, LIST_CAP);
  return {
    ok: true,
    data: {
      coverage: coverage(
        `this answer lists THIS account's leases only (${shown.length} shown${status ? `, status ${status}` : ", every status"}). ` +
          "Tenant names are not on this list — ask for the tenants list, which is permission-scoped to tenant records.",
      ),
      asOf: clock.now().toISOString().slice(0, 10),
      leases: shown.map(shapeLease),
      capped: rows.length > LIST_CAP,
    },
  };
}

/**
 * Tenants — the ONE PII-bearing tool in this family. Its intent scope is
 * `tenant_pii_read`, and even here the shaped record carries identity and
 * contact only: no date of birth, no government-id fragment, no screening
 * fields (credit score, eviction or criminal flags stay on the screening
 * surfaces, behind their own posture).
 */
export async function paxGetTenants(
  orgId: number,
  args: { status?: string },
): Promise<BuyHoldToolOutcome> {
  const { db } = await import("../db");
  const conditions = [eq(tenants.organizationId, orgId)];
  const status = typeof args.status === "string" ? args.status.trim() : "";
  if (status) conditions.push(eq(tenants.status, status as (typeof tenants.$inferSelect)["status"]));
  const rows = await db
    .select()
    .from(tenants)
    .where(and(...conditions))
    .orderBy(asc(tenants.lastName))
    .limit(LIST_CAP + 1);
  const shown = rows.slice(0, LIST_CAP);
  return {
    ok: true,
    data: {
      coverage: coverage(
        `this answer lists THIS account's tenant records only (${shown.length} shown${status ? `, status ${status}` : ", every status"}). ` +
          "It shows names and contact details as recorded; it never shows screening results, dates of birth or ID numbers.",
      ),
      asOf: clock.now().toISOString().slice(0, 10),
      tenants: shown.map((t) => ({
        id: t.id,
        displayName: t.isEntity ? (t.companyName ?? null) : [t.firstName, t.lastName].filter(Boolean).join(" ") || null,
        isEntity: t.isEntity,
        email: t.email ?? null,
        phone: t.phone ?? null,
        status: t.status,
        smsConsent: t.smsConsent,
      })),
      capped: rows.length > LIST_CAP,
    },
  };
}

/** One lease's ledger: charges, payments, allocations and late posture. */
export async function paxGetLeaseLedger(orgId: number, leaseId: unknown): Promise<BuyHoldToolOutcome> {
  const lease = await loadLease(orgId, leaseId);
  if (lease === "bad_id") return badLeaseId();
  if (!lease) return noLease();
  const { db } = await import("../db");
  const charges = await db
    .select()
    .from(rentCharges)
    .where(and(eq(rentCharges.leaseId, lease.id), eq(rentCharges.organizationId, orgId)))
    .orderBy(asc(rentCharges.chargedForMonth));
  const payments = await db
    .select()
    .from(rentPayments)
    .where(and(eq(rentPayments.leaseId, lease.id), eq(rentPayments.organizationId, orgId)))
    .orderBy(desc(rentPayments.receivedAt));
  const allocations = await db
    .select()
    .from(rentPaymentAllocations)
    .where(and(eq(rentPaymentAllocations.leaseId, lease.id), eq(rentPaymentAllocations.organizationId, orgId)))
    .orderBy(asc(rentPaymentAllocations.sequence));
  const today = clock.now().toISOString().slice(0, 10);
  const open = charges.filter((c) => c.balanceCents > 0);
  return {
    ok: true,
    data: {
      coverage: coverage(
        "this answer reads the ledger of ONE lease in THIS account — the charges, payments and allocations recorded here. " +
          "It shows what is recorded, not money that may have moved outside Eighty Chains and was never recorded.",
      ),
      asOf: today,
      lease: shapeLease(lease),
      totals: {
        chargedCents: charges.reduce((s, c) => s + c.amountCents + c.lateFeeCents, 0),
        paidCents: charges.reduce((s, c) => s + c.paidCents, 0),
        openBalanceCents: open.reduce((s, c) => s + c.balanceCents, 0),
        overdueCents: open
          .filter((c) => String(c.dueDate).slice(0, 10) < today)
          .reduce((s, c) => s + c.balanceCents, 0),
      },
      charges: charges.map((c) => ({
        id: c.id,
        chargedForMonth: c.chargedForMonth,
        dueDate: c.dueDate,
        chargeType: c.chargeType,
        amountCents: c.amountCents,
        lateFeeCents: c.lateFeeCents,
        paidCents: c.paidCents,
        balanceCents: c.balanceCents,
        legalPosture: c.legalPosture,
        legalPostureAt: c.legalPostureAt ?? null,
      })),
      payments: payments.map((p) => ({
        id: p.id,
        amountCents: p.amountCents,
        receivedAt: p.receivedAt,
        method: p.method ?? null,
        payorType: p.payorType,
        isPartial: p.isPartial,
        allocatedCents: p.allocatedCents,
        unappliedCents: p.unappliedCents,
      })),
      allocations: allocations.map((a) => ({
        paymentId: a.paymentId,
        rentChargeId: a.rentChargeId,
        sequence: a.sequence,
        appliedCents: a.appliedCents,
        appliedToRentCents: a.appliedToRentCents,
        appliedToLateFeeCents: a.appliedToLateFeeCents,
        balanceAfterCents: a.balanceAfterCents,
      })),
    },
  };
}

/**
 * The rent-book underwriting packs a decision can be recorded under, each with
 * the engine whose frozen scenario carries its predicted metrics. buy_and_hold
 * is written by routes-buy-and-hold-underwriting.ts, multifamily by
 * routes-multifamily-underwriting.ts. Both are NOI-based; neither makes a DSCR
 * or lender claim.
 */
const UNDERWRITING_PACKS = {
  buy_and_hold: { engineId: "rental_acquisition", label: "buy-and-hold" },
  multifamily: { engineId: "multifamily_noi", label: "multifamily" },
} as const;
type UnderwritingPack = keyof typeof UNDERWRITING_PACKS;
const isUnderwritingPack = (v: unknown): v is UnderwritingPack =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(UNDERWRITING_PACKS, v);

/**
 * The latest underwriting decision recorded for a property in this account —
 * buy-and-hold or multifamily. With no `strategy_pack`, the most recent of the
 * two; with one, only that pack's.
 */
export async function paxGetRentalUnderwritingDecision(
  orgId: number,
  args: { property_id?: unknown; strategy_pack?: unknown },
): Promise<BuyHoldToolOutcome> {
  const propertyId = typeof args.property_id === "number" ? args.property_id : Number(args.property_id);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "Underwriting decisions are recorded against a property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }
  const wanted = args.strategy_pack;
  if (wanted !== undefined && wanted !== null && wanted !== "" && !isUnderwritingPack(wanted)) {
    return {
      ok: false,
      refusal: {
        what: "That is not an underwriting strategy I can read",
        why: "Recorded rental underwriting decisions are under buy_and_hold or multifamily",
        unlock: "Leave the strategy out to get the latest of either, or name one of those two",
      },
    };
  }
  const packs: UnderwritingPack[] = isUnderwritingPack(wanted) ? [wanted] : ["buy_and_hold", "multifamily"];
  const packWords = packs.map((p) => UNDERWRITING_PACKS[p].label).join(" or ");
  const { db } = await import("../db");
  const rows = await db
    .select()
    .from(decisionSnapshots)
    .where(
      and(
        eq(decisionSnapshots.organizationId, orgId),
        eq(decisionSnapshots.subjectType, "property"),
        eq(decisionSnapshots.subjectId, propertyId),
        inArray(decisionSnapshots.strategyPackId, packs),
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
          `this answer reads THIS account's recorded ${packWords} underwriting decisions only.`,
        ),
        propertyId,
        decision: null,
        statement:
          `No ${packWords} underwriting decision is recorded for this property in this account. ` +
          "Say exactly that — do not reconstruct one from the property's numbers.",
      },
    };
  }
  const pack: UnderwritingPack = isUnderwritingPack(row.strategyPackId) ? row.strategyPackId : packs[0];
  const engineId = UNDERWRITING_PACKS[pack].engineId;
  const scenario = (row.scenarios ?? []).find((s) => s.engineId === engineId) ?? (row.scenarios ?? [])[0] ?? null;
  return {
    ok: true,
    data: {
      coverage: coverage(
        `this answer reads THIS account's recorded ${UNDERWRITING_PACKS[pack].label} underwriting decisions only — the decision as frozen when it was made, on the inputs the operator gave. ` +
          (pack === "multifamily"
            ? "It is not a lender determination. Report each metric exactly as frozen: a DSCR appears only if the operator entered debt service, and a null metric means it was not computable — never fill one in."
            : "It is not a lender determination and carries no DSCR or screening claim."),
      ),
      propertyId,
      decision: {
        id: row.id,
        strategyPack: pack,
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

/**
 * One property's recorded occupancy (from the units and active leases entered
 * or imported into this account) and its trailing-12 cash-basis income /
 * operating expense / NOI (rent payments received, recorded payouts of
 * checked-out short-term stays, and the expense ledger) —
 * the SAME derivations the property analytics screen runs
 * (`computeOccupancySnapshot`, `t12ForProperty`), never a re-derivation here.
 * Read-only. Each half is reported only if its source rows exist: occupancy
 * needs modelled rentable units; the T-12 needs at least one rent payment, stay
 * payout or operating expense in the window. When neither exists the tool refuses.
 */
export async function paxGetPropertyPerformance(
  orgId: number,
  args: { property_id?: unknown },
): Promise<BuyHoldToolOutcome> {
  const propertyId = typeof args.property_id === "number" ? args.property_id : Number(args.property_id);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "Occupancy and the T-12 are read per property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }
  const { db } = await import("../db");
  const [prop] = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)));
  if (!prop) {
    return {
      ok: false,
      refusal: {
        what: "No property with that number is in this account",
        why: "It may have been removed, or the number came from another list",
        unlock: "Ask me for your properties and pick the one you mean",
      },
    };
  }

  const units = await db
    .select()
    .from(rentalUnits)
    .where(and(eq(rentalUnits.organizationId, orgId), eq(rentalUnits.propertyId, propertyId)));
  const leases = await db
    .select()
    .from(rentalLeases)
    .where(
      and(
        eq(rentalLeases.organizationId, orgId),
        eq(rentalLeases.propertyId, propertyId),
        eq(rentalLeases.status, "active"),
      ),
    );
  const leasedUnitIds = new Set(leases.map((l) => l.unitId).filter((id): id is string => !!id));
  const rentable = units.filter((u) => u.status === "active");
  const vacantAsking = rentable
    .filter((u) => !leasedUnitIds.has(u.id) && typeof u.marketRentCents === "number")
    .map((u) => u.marketRentCents as number);
  const { computeOccupancySnapshot } = await import("../routes-rentals");
  const occupancy = computeOccupancySnapshot({
    rentableUnits: rentable.length,
    occupiedUnits: rentable.filter((u) => leasedUnitIds.has(u.id)).length,
    offlineUnits: units.filter((u) => u.status === "offline").length,
    retiredUnits: units.filter((u) => u.status === "retired").length,
    vacantUnitsWithMarketRent: vacantAsking.length,
    vacantMarketRentMonthlyCents: vacantAsking.reduce((s, c) => s + c, 0),
    propertyCount: 1,
  });

  const { t12ForProperty } = await import("../routes-investor-analytics");
  const t12 = await t12ForProperty(orgId, propertyId);
  const t12HasActivity = t12.months.some((m) => m.incomeCents !== 0 || m.operatingExpenseCents !== 0);
  // Stays the income line leaves out. Said in words, so a $0 is not read as "no stays".
  const staysLeftOut = [
    t12.stays.withoutPayout > 0 && `${t12.stays.withoutPayout} checked-out stay(s) have no payout recorded, so they add nothing to income`,
    t12.stays.notMarkedCheckedOut > 0 && `${t12.stays.notMarkedCheckedOut} stay(s) whose check-out date has passed are not marked checked out, so they are not counted`,
  ].filter((line): line is string => line !== false);

  if (!occupancy.measurable && !t12HasActivity && staysLeftOut.length === 0) {
    return {
      ok: false,
      refusal: {
        what: "Nothing is recorded for this property that occupancy or a T-12 can be read from",
        why: "It has no rentable units modelled, and no rent payments, stay payouts or operating expenses in the last twelve months",
        unlock: "Add the units or import a rent roll, and record rent payments and expenses — then ask again",
      },
    };
  }
  return {
    ok: true,
    data: {
      coverage: coverage(
        "this answer reads THIS property's recorded units, active leases, rent payments received and operating-expense ledger only. " +
          "The T-12 is cash basis (rent received, expenses spent), not a seller's pro-forma, and carries no DSCR claim. " +
          "Its income also includes the recorded payout of each checked-out short-term stay, by check-out date and shown apart from rent (stayIncomeCents).",
      ),
      propertyId,
      occupancy: occupancy.measurable
        ? occupancy
        : { measurable: false, message: occupancy.message },
      t12: t12HasActivity
        ? {
            basis: t12.basis,
            windowStartMonth: t12.windowStartMonth,
            totals: t12.totals,
            months: t12.months,
            stays: t12.stays,
          }
        : null,
      staysLeftOut: staysLeftOut.length > 0 ? staysLeftOut : undefined,
      statement: t12HasActivity
        ? undefined
        : "No rent payments, stay payouts or operating expenses are recorded for this property in the last twelve months, so there is no T-12 to report. Say exactly that — never estimate one.",
    },
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Record a rent payment the landlord ALREADY received — a ledger entry via
 * the one writer (paymentPosting.recordRentPayment, inside a transaction,
 * with the route's post-commit workflow emits). Never charges anything.
 */
export async function paxRecordRentPayment(
  orgId: number,
  userId: string | null | undefined,
  args: Record<string, unknown>,
): Promise<BuyHoldToolOutcome & { receipt?: { before: unknown; after: unknown; description: string } }> {
  const lease = await loadLease(orgId, args.lease_id);
  if (lease === "bad_id") return badLeaseId();
  if (!lease) return noLease();
  const amountCents = typeof args.amount_cents === "number" ? args.amount_cents : Number(args.amount_cents);
  const receivedAt = typeof args.received_at === "string" ? args.received_at : "";
  const today = clock.now().toISOString().slice(0, 10);
  if (!Number.isInteger(amountCents) || amountCents <= 0 || !DATE.test(receivedAt)) {
    return {
      ok: false,
      refusal: {
        what: "Nothing was recorded on the lease ledger",
        why: "A payment record needs a positive whole-cent amount and the date it was received (YYYY-MM-DD)",
        unlock: "Give the amount in cents and the real received date, then I will record it",
      },
    };
  }
  if (receivedAt > today) {
    return {
      ok: false,
      refusal: {
        what: "Nothing was recorded on the lease ledger",
        why: "That date is in the future — a payment is recorded once the landlord has received it",
        unlock: "Tell me again once it has been received, with the real date",
      },
    };
  }
  const method = typeof args.method === "string" && args.method ? args.method : null;
  const payorType = args.payor_type === "hap" ? "hap" : "tenant";
  const acceptedDespitePartial = args.accepted_despite_partial === true;
  const { db } = await import("../db");
  const { recordRentPayment, PartialPaymentUnderNoticeError } = await import(
    "../services/rental/paymentPosting"
  );
  let posted;
  try {
    posted = await db.transaction((tx) =>
      recordRentPayment(tx, {
        organizationId: orgId,
        leaseId: lease.id,
        amountCents,
        receivedAt,
        method,
        referenceNumber: typeof args.reference_number === "string" ? args.reference_number : null,
        payorType,
        payorTenantId: null,
        acceptedDespitePartial,
        notes: typeof args.notes === "string" ? args.notes : null,
        operationKey: null,
      }),
    );
  } catch (err) {
    if (err instanceof PartialPaymentUnderNoticeError) {
      return {
        ok: false,
        refusal: {
          what: "Nothing was recorded on the lease ledger",
          why:
            "This payment would leave a charge that is under a notice to vacate still short, and in several states " +
            "accepting partial rent after serving notice voids the notice and the process has to start over",
          unlock: "Confirm you accept it anyway (accepted_despite_partial) and I will record it, or record it once the full amount is received",
        },
      };
    }
    throw err;
  }
  // Post-commit workflow emits — the same pair the REST route fires, only
  // after the transaction has committed (a workflow fault must never roll
  // back banked rent; paymentPosting's own contract).
  try {
    const { emitRentPaymentReceived, emitRentReceived } = await import("../services/rentalEvents");
    const firstCharge = posted.firstCharge;
    emitRentPaymentReceived({
      organizationId: orgId,
      leaseId: lease.id,
      paymentId: posted.payment.id,
      rentChargeId: firstCharge?.chargeId ?? null,
      amountCents,
      isPartial: posted.isPartial,
      payorType,
      method,
      receivedAt,
      dueDate: firstCharge?.dueDate ?? null,
      chargeAmountCents: posted.firstChargeAmountCents,
      chargeBalanceAfterCents: firstCharge?.balanceCents ?? null,
      legalPosture: firstCharge?.legalPosture ?? null,
      allocatedCents: posted.allocation.appliedCents,
      unappliedCents: posted.allocation.unappliedCents,
      allocationLineCount: posted.allocation.allocations.length,
      allocationExplanation: posted.allocation.explanation,
    });
    emitRentReceived({
      organizationId: orgId,
      leaseId: lease.id,
      paymentId: posted.payment.id,
      propertyId: lease.propertyId,
      amountCents,
      receivedAt,
      rentChargeId: firstCharge?.chargeId ?? null,
      rentPeriodMonth: firstCharge?.chargedForMonth ?? null,
    });
  } catch {
    /* the payment stands; a workflow emit fault never un-records rent */
  }
  void userId;
  return {
    ok: true,
    data: {
      message:
        "Recorded the payment on the lease ledger. This records money the landlord already received on their own rails — " +
        "Eighty Chains charged nothing and holds nothing.",
      leaseId: lease.id,
      paymentId: posted.payment.id,
      amountCents,
      allocatedCents: posted.allocation.appliedCents,
      unappliedCents: posted.allocation.unappliedCents,
      isPartial: posted.isPartial,
      charges: posted.charges,
    },
    receipt: {
      before: { leaseId: lease.id },
      after: {
        leaseId: lease.id,
        paymentId: posted.payment.id,
        amountCents,
        allocatedCents: posted.allocation.appliedCents,
        unappliedCents: posted.allocation.unappliedCents,
      },
      description: `Recorded a rent payment of ${amountCents} cents received ${receivedAt} on lease ${lease.unitLabel ?? lease.id} (ledger record only — no charge was made)`,
    },
  };
}

/**
 * Generate the scheduled rent charges a lease's own schedule implies, via
 * the one generator (idempotent; partial periods are skipped, never
 * prorated by invention). Ledger only — no collection is started.
 */
export async function paxGenerateScheduledRentCharges(
  orgId: number,
  userId: string | null | undefined,
  args: Record<string, unknown>,
): Promise<BuyHoldToolOutcome & { receipt?: { before: unknown; after: unknown; description: string } }> {
  let leaseId: string | undefined;
  if (args.lease_id !== undefined && args.lease_id !== null && args.lease_id !== "") {
    const lease = await loadLease(orgId, args.lease_id);
    if (lease === "bad_id") return badLeaseId();
    if (!lease) return noLease();
    leaseId = lease.id;
  }
  const throughDate =
    typeof args.through_date === "string" && DATE.test(args.through_date)
      ? args.through_date
      : clock.now().toISOString().slice(0, 10);
  const { generateScheduledCharges } = await import("../services/rental/rentChargeGenerator");
  const result = await generateScheduledCharges({
    organizationId: orgId,
    throughDate,
    leaseId,
    userId: userId ?? undefined,
    // One sentence in a chat must not post years of rent on a sitting tenant.
    fromTrackedMonth: true,
  });
  return {
    ok: true,
    data: {
      message:
        "Generated the scheduled rent charges the lease schedule implies. These are ledger charges only — " +
        "nothing was collected and no tenant was contacted. Months from before Eighty Chains was tracking a lease are " +
        "not posted this way; the landlord can post those under Rent due on the Rent roll." +
        (result.creditAppliedCents > 0
          ? " Money the tenant had already paid ahead was applied to the open charges."
          : ""),
      throughDate,
      leaseId: leaseId ?? null,
      inserted: result.inserted,
      insertedTotalCents: result.insertedTotalCents,
      creditAppliedCents: result.creditAppliedCents,
      skippedDuplicate: result.skippedDuplicate,
      leasesConsidered: result.leasesConsidered,
      skippedPartialPeriods: result.skippedPartialPeriods,
    },
    receipt: {
      before: { leaseId: leaseId ?? null, throughDate },
      after: {
        leaseId: leaseId ?? null,
        throughDate,
        inserted: result.inserted,
        insertedTotalCents: result.insertedTotalCents,
        creditAppliedCents: result.creditAppliedCents,
      },
      description:
        `Generated ${result.inserted} scheduled rent charge${result.inserted === 1 ? "" : "s"} through ${throughDate}${leaseId ? ` on lease ${leaseId}` : " across this account's active leases"} (ledger only — nothing collected)` +
        (result.creditAppliedCents > 0
          ? `; applied $${(result.creditAppliedCents / 100).toFixed(2)} the tenant had already paid ahead`
          : ""),
    },
  };
}

/**
 * Record ONE operating expense against a property — the multifamily loop's
 * record change (bar (c)). The same write the expenses tab makes through
 * POST /api/properties/:id/expenses (routes-property-expenses.ts), under the
 * same rules:
 *   - the property must be this org's; a unit, when named, must be this org's
 *     AND on that property (a unit from another building would misattribute
 *     the spend);
 *   - the category is one of PROPERTY_EXPENSE_CATEGORIES and `isOperating` is
 *     DERIVED from it here, never taken from the caller — a financing cost or
 *     depreciation can never be slipped into the operating number NOI reads;
 *   - `incurred_on` is a real calendar day (Feb 30 is refused, not rolled).
 * MONEY POSTURE: a ledger of money the operator ALREADY spent elsewhere.
 * Nothing is paid, held, charged or sent.
 */
export async function paxRecordPropertyExpense(
  orgId: number,
  userId: string | null | undefined,
  args: Record<string, unknown>,
): Promise<BuyHoldToolOutcome & { receipt?: { before: unknown; after: unknown; description: string } }> {
  const nothing = "Nothing was recorded on the expense ledger";
  const propertyId = typeof args.property_id === "number" ? args.property_id : Number(args.property_id);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    return {
      ok: false,
      refusal: {
        what: "That is not a property number",
        why: "An expense is recorded against a property in this account, by its number",
        unlock: "Ask me for your properties and use the number shown there",
      },
    };
  }
  const category = args.category;
  if (typeof category !== "string" || !(PROPERTY_EXPENSE_CATEGORIES as readonly string[]).includes(category)) {
    return {
      ok: false,
      refusal: {
        what: nothing,
        why: `An expense needs one of the ledger's categories: ${PROPERTY_EXPENSE_CATEGORIES.join(", ")}`,
        unlock: "Tell me which category it falls under, then I will record it",
      },
    };
  }
  const amountCents = typeof args.amount_cents === "number" ? args.amount_cents : Number(args.amount_cents);
  const incurredOn = typeof args.incurred_on === "string" ? args.incurred_on : "";
  if (!Number.isInteger(amountCents) || amountCents < 0 || amountCents > 100_000_000_000 || !DATE.test(incurredOn) || !isCalendarDate(incurredOn)) {
    return {
      ok: false,
      refusal: {
        what: nothing,
        why: "An expense record needs the amount spent as a whole number of cents and the real day it was incurred (YYYY-MM-DD)",
        unlock: "Give the amount in cents and the date it was spent, then I will record it",
      },
    };
  }
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const unitId = text(args.unit_id, 200);
  const { db } = await import("../db");
  const [property] = await db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.id, propertyId), eq(properties.organizationId, orgId)))
    .limit(1);
  if (!property) {
    return {
      ok: false,
      refusal: {
        what: "No property with that number is in this account",
        why: "It may have been removed, or the number came from another list",
        unlock: "Ask me for your properties and pick the one you mean",
      },
    };
  }
  if (unitId) {
    const [unit] = await db
      .select({ id: rentalUnits.id, propertyId: rentalUnits.propertyId })
      .from(rentalUnits)
      .where(and(eq(rentalUnits.id, unitId), eq(rentalUnits.organizationId, orgId)))
      .limit(1);
    if (!unit || unit.propertyId !== propertyId) {
      return {
        ok: false,
        refusal: {
          what: nothing,
          why: unit
            ? "That unit belongs to a different property — an expense is filed against the building the unit is in"
            : "No unit with that id is in this account",
          unlock: "Leave the unit out to file it against the building, or name a unit on this property",
        },
      };
    }
  }
  const typed = category as PropertyExpenseCategory;
  const isOperating = isOperatingCategory(typed);
  const [saved] = await db
    .insert(propertyExpenses)
    .values({
      organizationId: orgId,
      propertyId,
      unitId,
      category: typed,
      amountCents,
      incurredOn,
      isOperating,
      source: "manual",
      sourceRef: null,
      vendor: text(args.vendor, 200),
      description: text(args.description, 500),
      notes: text(args.notes, 2000),
    })
    .returning();
  void userId;
  const after = { propertyId, expenseId: saved.id, category: typed, amountCents, incurredOn, isOperating, unitId };
  return {
    ok: true,
    data: {
      message:
        "Recorded the expense on the property's ledger. This records money already spent — Eighty Chains paid nothing, " +
        "holds nothing and charged no one. " +
        (isOperating
          ? "It counts toward the property's operating expenses (and so its NOI)."
          : "Its category is not an operating cost, so it does not count toward NOI."),
      ...after,
    },
    receipt: {
      before: { propertyId, expenseId: null },
      after,
      description: `Recorded a ${typed} expense of ${amountCents} cents on property ${propertyId}, incurred ${incurredOn} (record only — nothing paid)`,
    },
  };
}

/** Plain-words converter for the executor. */
export function buyHoldOutcomeToResult(o: BuyHoldToolOutcome): {
  success: boolean;
  data?: Record<string, unknown>;
  refusal?: RefusalParts;
  error?: string;
} {
  return o.ok ? { success: true, data: o.data } : toolRefusal(o.refusal);
}
