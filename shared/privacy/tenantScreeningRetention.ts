/**
 * How long a tenant-applicant screening record is retained before a DSAR
 * erasure may delete it.
 *
 * Founder rulings 2026-12-21 (desk comment 7912382250):
 *   1. screening records are retained 2 years from the screening decision,
 *      and the window is configurable;
 *   3. when the window lapses, erasure opens automatically: nobody has to
 *      lift anything, the refusal simply stops applying.
 *
 * Configuration: `organizations.settings.retentionPolicies.tenantScreenings
 * .retentionDays`, written through the existing PATCH
 * /api/compliance/retention-policies. Anything missing or out of range falls
 * back to the 2-year default; a window can be lengthened or shortened, but
 * never turned off by a malformed value.
 *
 * The decision time. `tenant_screenings` has no decided-at column. The only
 * writer of an outcome is the adverse-action route
 * (POST /api/tenants/:id/adverse-action), which sets `outcome` and stamps
 * `updatedAt` in the same write, so for a decided row `updatedAt` is the
 * decision. A row with no outcome yet has no decision; its window runs from
 * `attestedAt`, the moment the screening was opened. A later edit to a
 * decided row moves `updatedAt` forward, which only lengthens retention —
 * the safe direction for a record a statute requires. A real `decided_at`
 * column would make this exact; it belongs in the next migration batch.
 *
 * Pure, no imports.
 */

const TENANT_SCREENING_RETENTION_DEFAULT_DAYS = 730;
const MIN_DAYS = 1;
const MAX_DAYS = 36_500;
const DAY_MS = 86_400_000;

/** The configured window in days, or the 2-year default. */
export function tenantScreeningRetentionDays(settings: unknown): number {
  const policies = (settings as { retentionPolicies?: unknown } | null | undefined)?.retentionPolicies;
  const entry = (policies as { tenantScreenings?: unknown } | null | undefined)?.tenantScreenings;
  const days = (entry as { retentionDays?: unknown } | null | undefined)?.retentionDays;
  if (typeof days === "number" && Number.isInteger(days) && days >= MIN_DAYS && days <= MAX_DAYS) {
    return days;
  }
  return TENANT_SCREENING_RETENTION_DEFAULT_DAYS;
}

export interface ScreeningTimes {
  outcome: string | null;
  attestedAt: Date;
  updatedAt: Date;
}

/** When the screening was decided (see the module header for why). */
function screeningDecisionAt(row: ScreeningTimes): Date {
  return row.outcome ? row.updatedAt : row.attestedAt;
}

/** The first moment erasure may delete this screening. */
export function screeningRetainedUntil(row: ScreeningTimes, days: number): Date {
  return new Date(screeningDecisionAt(row).getTime() + days * DAY_MS);
}

/**
 * The screening result copied onto the tenant row itself (credit score,
 * prior eviction, criminal record, income, criteria met, completed-at).
 *
 * POST /api/tenants can write these with only the org-level FCRA
 * attestation, before any `tenant_screenings` row exists, so a tenant can
 * carry a screening result that no screening row holds. That result is
 * consumer-report data under the same retention ruling.
 *
 * The row records no decision time for it. `updatedAt` is stamped on every
 * write to the row, so it is at or after the moment the result was written;
 * the window runs from the later of `screeningCompletedAt` and `updatedAt`.
 * Like the screening rows, an unrelated edit only lengthens retention.
 */
const TENANT_SCREENING_MIRROR_FIELDS = [
  "screeningCompletedAt",
  "screeningCreditScore",
  "screeningHasPriorEviction",
  "screeningHasCriminalRecord",
  "screeningIncomeMonthlyCents",
  "screeningCriteriaMet",
] as const;

export type TenantScreeningMirror = { updatedAt: Date } & Partial<
  Record<(typeof TENANT_SCREENING_MIRROR_FIELDS)[number], unknown>
>;

/**
 * The first moment erasure may clear the tenant row's screening result, or
 * null when the row carries none.
 */
export function tenantMirrorRetainedUntil(row: TenantScreeningMirror, days: number): Date | null {
  const carries = TENANT_SCREENING_MIRROR_FIELDS.some((f) => row[f] !== null && row[f] !== undefined);
  if (!carries) return null;
  const completed = row.screeningCompletedAt instanceof Date ? row.screeningCompletedAt.getTime() : 0;
  return new Date(Math.max(completed, row.updatedAt.getTime()) + days * DAY_MS);
}
