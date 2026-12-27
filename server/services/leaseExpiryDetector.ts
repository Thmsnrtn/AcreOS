/**
 * Lease-expiry detector (audit Wave 1, buy_and_hold beta→core).
 *
 * The landlord vertical modelled `rental_leases.end_date` but nothing turned "a
 * lease is ~60 days from ending" into a signal, so the two lease templates
 * (tpl_landlord_lease_renewal_countdown / tpl_lease_expiring, plus the
 * cross-vertical tpl_multifamily_unit_turn) sat idle forever. This daily scan is
 * their emit site.
 *
 * It mirrors notePaymentDueDetector.ts EXACTLY — same daily-scan + mesh-ledger
 * dedupe shape, no new migration:
 *
 *   (a) one mesh event per NEW finding on the `lease:expiry` channel, deduped by
 *       a deterministic key (lease + end-date) checked against the mesh's own
 *       ledger, so a rerun never re-publishes the same fact. The mesh event IS
 *       the durable dedupe record.
 *   (b) AFTER a successful publish, BOTH workflow events fire for the lease
 *       (lease.renewal_countdown_60d AND lease.expiring_60d) via
 *       rentalEvents.emitLeaseExpiryEvents — so exactly one pair per (lease,
 *       end-date), no matter how many times the job runs.
 *
 * Observe-only besides the workflow emit: a lease approaching its end is a real
 * fact worth a mesh signal, and that signal doubles as the dedupe ledger. Skips
 * month-to-month leases (null end_date — no end, no signal) and non-active
 * leases. No fabrication anywhere — a lease with no primary tenant / no property
 * address emits those fields as null (handled in rentalEvents), never invented.
 *
 * It also covers the lease that went PAST its end with no decision (2026-12-21).
 * Rent stops posting at the end date, so silence there cost the landlord every
 * month the tenant stayed. That is one in-app alert per (lease, end date), not
 * a renewal-countdown event: "60 days left" is not true of a lease that is over.
 */
import { and, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { rentalLeases, eventMeshEvents, organizations, properties, systemAlerts } from "@shared/schema";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { calendarDayIn } from "@shared/dates/calendar";
import { PRODUCT_NAME } from "@shared/brand";
import { leasePlaceLabel } from "@shared/rental/leaseLabel";
import { PAST_END_CHOICES } from "@shared/rental/leasePastEnd";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { logger } from "../utils/logger";
import { eventMeshPublisher } from "./eventMeshPublisher";
import {
  type ExpiringLeaseRow,
  resolveLeaseContext,
  emitLeaseExpiryEvents,
} from "./rentalEvents";
import { clock } from "../utils/clock";
import { realLease } from "./onboarding/sampleFilters";
import { leaseOnLiveProperty } from "./rental/rentChargeGenerator";

export const LEASE_EXPIRY_CHANNEL = "lease:expiry";

/**
 * The renewal window. A lease whose end date is within the next 60 days (and not
 * already past) is "in the window" — deliberately the whole ≤60-day band rather
 * than an exact 60-day match, so a daily run never misses a lease (a gap of
 * missed job days, or a lease imported mid-window, still fires exactly once) and
 * the per-(lease, end-date) dedupe guarantees a single firing. Same "within N
 * days" shape as notePaymentDueDetector's due-soon window.
 */
export const RENEWAL_WINDOW_DAYS = 60;

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC-midnight epoch ms for a YYYY-MM-DD string (time-of-day never leaks in). */
function utcMidnight(dateStr: string): number {
  return new Date(`${String(dateStr).slice(0, 10)}T00:00:00.000Z`).getTime();
}

/** The scanned lease row (real columns only) — a superset of ExpiringLeaseRow. */
export interface ScannedLeaseRow extends ExpiringLeaseRow {
  status: string;
}

export interface LeaseExpiryFinding {
  leaseId: string;
  orgId: number;
  propertyId: number;
  /** End date as YYYY-MM-DD — part of the idempotency key. */
  endDate: string;
  /** Whole days until the lease ends (0..RENEWAL_WINDOW_DAYS for a finding). */
  daysUntilEnd: number;
  /** Deterministic idempotency key: same lease + end-date never fires twice. */
  dedupeKey: string;
  /** The full row, carried so the scan can resolve lease context on a new hit. */
  row: ScannedLeaseRow;
}

/**
 * Pure window + skip logic. A lease is a finding when it is ACTIVE, has a real
 * end date (month-to-month / null is skipped — no end, no signal), and that end
 * date is within the next `windowDays` (inclusive) and not already past.
 * Deterministic + total — `now` is an argument so the rule is testable without a
 * clock or a database.
 */
export function classifyExpiringLeases(
  rows: ScannedLeaseRow[],
  now: Date,
  windowDays: number = RENEWAL_WINDOW_DAYS,
): LeaseExpiryFinding[] {
  const todayMs = utcMidnight(now.toISOString().slice(0, 10));
  const findings: LeaseExpiryFinding[] = [];
  for (const row of rows) {
    if (row.status !== "active") continue; // non-active never renews here
    if (!row.endDate) continue; // month-to-month: no end date, no signal
    const endMs = utcMidnight(row.endDate);
    if (!Number.isFinite(endMs)) continue;
    const daysUntilEnd = Math.floor((endMs - todayMs) / DAY_MS);
    if (daysUntilEnd < 0) continue; // already ended — not an upcoming renewal
    if (daysUntilEnd > windowDays) continue; // not yet in the window
    const endDate = String(row.endDate).slice(0, 10);
    findings.push({
      leaseId: row.id,
      orgId: row.organizationId,
      propertyId: row.propertyId,
      endDate,
      daysUntilEnd,
      dedupeKey: `lease-expiry:${row.id}:${endDate}`,
      row,
    });
  }
  return findings;
}

/**
 * The findings whose durable dedupe key has NOT already been published. Pure, so
 * the "a daily rerun does not re-emit" guarantee is directly testable: feed the
 * same findings and the prior run's key set and the result is empty.
 */
export function selectNewFindings(
  findings: LeaseExpiryFinding[],
  alreadyPublished: ReadonlySet<string>,
): LeaseExpiryFinding[] {
  return findings.filter((f) => !alreadyPublished.has(f.dedupeKey));
}

export interface LeaseExpiryScanResult {
  scanned: number;
  inWindow: number;
  published: number;
  emitted: number;
  /** Active leases already past their end date. */
  pastEnd: number;
  /** Of those, how many were raised to the customer for the first time. */
  alerted: number;
  errors: number;
}

/** Which of these dedupe keys the mesh ledger already holds. */
async function publishedKeys(keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  // READ AND VERIFIED 2026-09-04, because "reads the mesh ledger with no
  // org predicate" is alarming until you look at the KEY. Every dedupeKey
  // carries a lease id and an end date, and `rental_leases.id` is a PRIMARY
  // KEY — globally unique, not per-org. So this asks "which of MY OWN keys are
  // already on the channel", a cross-org row can only match by carrying an id
  // that cannot collide, and the SELECT returns nothing but the keys the
  // caller already holds. It cannot leak, and it cannot false-dedupe.
  const existing = await unscopedForPlatformOps(
    "lease expiry dedupe ledger: matches globally-unique lease-id keys the caller already holds against the mesh channel, returning only those keys",
  )
    .select({ key: sql<string>`${eventMeshEvents.payload} ->> 'dedupeKey'` })
    .from(eventMeshEvents)
    .where(
      and(
        eq(eventMeshEvents.channel, LEASE_EXPIRY_CHANNEL),
        sql`${eventMeshEvents.payload} ->> 'dedupeKey' IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`,
      ),
    );
  return new Set(existing.map((r) => r.key));
}

/** The customer alert for a lease that ended with no decision. */
const LEASE_ENDED_ALERT = "lease_ended_undecided";

/** True where the lease's last day is behind the organization's own today. */
function isPastEnd(
  lease: { status: string; endDate: string | null },
  now: Date,
  timeZone: string | null | undefined,
): boolean {
  return lease.status === "active" && lease.endDate !== null
    && lease.endDate.slice(0, 10) < calendarDayIn(now, timeZone).toISOString().slice(0, 10);
}

/**
 * Close the ended-lease alerts that no longer hold: the lease was renewed or
 * ended, its end date changed, or its property was deleted. Called when a lease
 * is ended or renewed, so Today stops asking at once, and for every organization
 * by the daily scan. Never throws: the lease change it follows is already saved.
 */
export async function settleEndedLeaseAlerts(organizationId: number | null): Promise<void> {
  try {
    await db
      .update(systemAlerts)
      .set({ status: "resolved", resolvedAt: clock.now() })
      .where(and(
        organizationId === null ? undefined : eq(systemAlerts.organizationId, organizationId),
        eq(systemAlerts.type, LEASE_ENDED_ALERT),
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
        sql`NOT EXISTS (SELECT 1 FROM ${rentalLeases}
          WHERE ${rentalLeases.organizationId} = ${systemAlerts.organizationId}
            AND ${rentalLeases.id}::text = ${systemAlerts.metadata} ->> 'leaseId'
            AND ${rentalLeases.status} = 'active'
            AND ${rentalLeases.endDate}::text = ${systemAlerts.metadata} ->> 'endDate'
            AND ${leaseOnLiveProperty()})`,
      ));
  } catch (err) {
    logger.error("[leaseExpiryDetector] could not close settled ended-lease alerts", err instanceof Error ? err : undefined);
  }
}

/**
 * Raise each active lease that is past its end date, once. Two records say it
 * was raised: the alert row, whatever became of it, and the mesh ledger, because
 * a resolved alert is deleted after 30 days and the lease may still be undecided.
 */
async function raiseEndedLeases(now: Date, result: LeaseExpiryScanResult): Promise<void> {
  await settleEndedLeaseAlerts(null);
  const tomorrowUtc = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10);
  const rows = await unscopedForPlatformOps(
    "ended-lease daily sweep: a scheduled platform job that reads every organization's active leases past their end date and writes one alert to the organization that owns each",
  )
    .select({
      id: rentalLeases.id,
      organizationId: rentalLeases.organizationId,
      propertyId: rentalLeases.propertyId,
      unitLabel: rentalLeases.unitLabel,
      status: rentalLeases.status,
      endDate: rentalLeases.endDate,
      timeZone: organizations.timezone,
      address: properties.address,
      city: properties.city,
      county: properties.county,
      state: properties.state,
      apn: properties.apn,
    })
    .from(rentalLeases)
    .innerJoin(organizations, eq(organizations.id, rentalLeases.organizationId))
    .leftJoin(properties, and(
      eq(properties.id, rentalLeases.propertyId),
      eq(properties.organizationId, rentalLeases.organizationId),
    ))
    .where(and(
      eq(rentalLeases.status, "active"),
      isNotNull(rentalLeases.endDate),
      // A day wide of UTC: each row is then held to its own organization's date.
      lte(rentalLeases.endDate, tomorrowUtc),
      realLease(),
      leaseOnLiveProperty(),
    ));
  const ended = rows
    .filter((r) => isPastEnd(r, now, r.timeZone))
    .map((r) => ({ ...r, dedupeKey: `lease-ended:${r.id}:${r.endDate}` }));
  result.pastEnd = ended.length;

  const raised = await publishedKeys(ended.map((r) => r.dedupeKey));
  for (const lease of ended) {
    if (raised.has(lease.dedupeKey)) continue;
    try {
      const [existing] = await db.select({ id: systemAlerts.id }).from(systemAlerts)
        .where(and(
          eq(systemAlerts.organizationId, lease.organizationId),
          eq(systemAlerts.type, LEASE_ENDED_ALERT),
          sql`${systemAlerts.metadata} ->> 'dedupeKey' = ${lease.dedupeKey}`,
        ))
        .limit(1);
      if (!existing) {
        const place = leasePlaceLabel(lease);
        await db.insert(systemAlerts).values({
          type: LEASE_ENDED_ALERT,
          alertType: LEASE_ENDED_ALERT,
          organizationId: lease.organizationId,
          severity: "warning",
          title: `Lease ended, no decision recorded: ${place}`,
          message:
            `The lease at ${place} ended ${lease.endDate} and is still marked active. ` +
            `${PRODUCT_NAME} posts no rent for months after that date. ${PAST_END_CHOICES}`,
          relatedEntityType: "property",
          relatedEntityId: lease.propertyId,
          metadata: { leaseId: lease.id, endDate: lease.endDate, dedupeKey: lease.dedupeKey },
        });
        result.alerted += 1;
      }
      await eventMeshPublisher.publish(
        LEASE_EXPIRY_CHANNEL,
        "lease:ended_undecided",
        { leaseId: lease.id, endDate: lease.endDate, dedupeKey: lease.dedupeKey },
        { publisher: "lease-expiry-detector", priority: 4, orgId: lease.organizationId },
      );
    } catch (err) {
      result.errors += 1;
      logger.warn(`[leaseExpiryDetector] could not raise ${lease.dedupeKey}`, err instanceof Error ? err : undefined);
    }
  }
}

/**
 * Daily scan: read active leases ending within the window, classify, dedupe
 * against the mesh ledger, publish one mesh event per NEW finding and then fire
 * both lease workflow events for it. Best-effort throughout — a failure degrades
 * to fewer signals, never a crash or an invented value.
 */
export async function runLeaseExpiryScan(now: Date = clock.now()): Promise<LeaseExpiryScanResult> {
  const result: LeaseExpiryScanResult = {
    scanned: 0, inWindow: 0, published: 0, emitted: 0, pastEnd: 0, alerted: 0, errors: 0,
  };

  try {
    await raiseEndedLeases(now, result);
  } catch (err) {
    result.errors += 1;
    logger.warn("[leaseExpiryDetector] ended-lease scan failed; none raised this run", err instanceof Error ? err : undefined);
  }

  let findings: LeaseExpiryFinding[] = [];
  try {
    const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`);
    const horizon = new Date(today.getTime() + RENEWAL_WINDOW_DAYS * DAY_MS);
    const todayIso = today.toISOString().slice(0, 10);
    const horizonIso = horizon.toISOString().slice(0, 10);
    // PLATFORM SWEEP, said out loud. This is a daily scheduled job
    // (server/jobs/expiryDetectorJobs.ts) that reads EVERY organization's
    // active leases in one pass and publishes a per-org mesh event for each
    // finding — `organizationId` is selected so every downstream event is
    // attributed correctly. A per-org predicate here would make the job
    // scan nothing. What it lacked was any way to tell that from a
    // forgotten one, which is why it sat in the tenancy register as an
    // unexplained cross-org read.
    const rows = await unscopedForPlatformOps(
      "lease expiry daily sweep: a scheduled platform job that scans every organization's active leases and publishes one per-org mesh event per finding",
    )
      .select({
        id: rentalLeases.id,
        organizationId: rentalLeases.organizationId,
        propertyId: rentalLeases.propertyId,
        endDate: rentalLeases.endDate,
        monthlyRentCents: rentalLeases.monthlyRentCents,
        state: rentalLeases.state,
        status: rentalLeases.status,
      })
      .from(rentalLeases)
      .where(
        and(
          eq(rentalLeases.status, "active"),
          isNotNull(rentalLeases.endDate),
          gte(rentalLeases.endDate, todayIso),
          lte(rentalLeases.endDate, horizonIso),
          // A demonstration lease never raises a "lease expiring" signal.
          realLease(),
        ),
      );
    result.scanned = rows.length;
    findings = classifyExpiringLeases(rows as ScannedLeaseRow[], now);
  } catch (err) {
    result.errors += 1;
    logger.warn(
      "[leaseExpiryDetector] leases read failed; scan degraded to none",
      err instanceof Error ? err : undefined,
    );
    return result;
  }

  result.inWindow = findings.length;

  // Ledger dedupe: the mesh itself is the record of what was already published.
  // A finding whose dedupeKey exists on the channel is old news. Same mechanism
  // as notePaymentDueDetector — no new migration.
  let alreadyPublished = new Set<string>();
  if (findings.length > 0) {
    try {
      alreadyPublished = await publishedKeys(findings.map((f) => f.dedupeKey));
    } catch (err) {
      result.errors += 1;
      // Fail CLOSED on publishing (skip all) rather than risk re-emitting the
      // same lease events every day the ledger read is broken.
      alreadyPublished = new Set(findings.map((f) => f.dedupeKey));
      logger.warn(
        "[leaseExpiryDetector] dedupe ledger read failed; skipping event publish this run",
        err instanceof Error ? err : undefined,
      );
    }
  }

  for (const f of selectNewFindings(findings, alreadyPublished)) {
    try {
      await eventMeshPublisher.publish(
        LEASE_EXPIRY_CHANNEL,
        "lease:expiring_soon",
        {
          leaseId: f.leaseId,
          endDate: f.endDate,
          daysUntilEnd: f.daysUntilEnd,
          dedupeKey: f.dedupeKey,
        },
        {
          publisher: "lease-expiry-detector",
          // Routine visibility (not a page): a renewal decision is planned work,
          // not an alert. Stays below the notification-router's ≤3 threshold.
          priority: 4,
          orgId: f.orgId,
        },
      );
      result.published += 1;

      // The mesh event is now the ledger entry that makes this finding "old
      // news" on every later run, so emitting BOTH lease events here — after a
      // SUCCESSFUL publish — gives exactly one pair per (lease, end-date). A
      // publish failure skips the emit so the next run retries both together.
      const ctx = await resolveLeaseContext(f.row);
      emitLeaseExpiryEvents(ctx);
      result.emitted += 1;
    } catch (err) {
      result.errors += 1;
      logger.warn(
        `[leaseExpiryDetector] publish/emit failed for ${f.dedupeKey} (swallowed)`,
        err instanceof Error ? err : undefined,
      );
    }
  }

  return result;
}
