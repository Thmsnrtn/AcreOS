/**
 * The in-app redemption alerts, as one family.
 *
 * The nightly redemption-clock job writes them (90 / 60 / 30 days, daily inside
 * the last week, and once the window has lapsed), Today shows them, and a
 * certificate that leaves "active" ends them. Until 2026-12-21 nothing closed
 * an older one: a certificate in its last week stacked a new alert every day on
 * top of its 90-, 60- and 30-day ones, each to be dismissed by hand.
 */
import { and, eq, inArray, ne, not, or, sql } from "drizzle-orm";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { systemAlerts } from "@shared/schema";
import type { db } from "../../db";
import { clock } from "../../utils/clock";

/** Inside this many days the alert repeats daily. */
export const REDEMPTION_LAST_WEEK_DAYS = 7;

export const REDEMPTION_ALERT_TYPES = [
  "redemption_clock_90d",
  "cert_redemption_60d",
  "redemption_clock_30d",
  "redemption_clock_threshold",
  "cert_foreclosure_eligible",
] as const;

/** The key of a certificate's last-week alert for one UTC day. */
export const thresholdAlertKey = (certificateId: string, dayIso: string): string => `redemption_clock_alert:${certificateId}:${dayIso}`;

/** Which certificate an alert is about, in the sentence the customer reads. */
export const alertParcel = (c: { county: string; state: string; apn: string }): string => `${c.county} County, ${c.state} (APN ${c.apn})`;

/**
 * The key of the one alert that says where a certificate's window stands on
 * `todayIso`, or null when it is more than 90 days out. `lapsed` is false while
 * the window is held for SCRA.
 */
export function currentRedemptionAlertKey(c: { id: string; deadline: string; todayIso: string; lapsed: boolean }): string | null {
  const daysUntil = (Date.parse(c.deadline) - Date.parse(c.todayIso)) / 86_400_000;
  if (c.lapsed) return `cert_foreclosure_eligible_event:${c.id}:${c.deadline}`;
  if (daysUntil < 0) return null;
  if (daysUntil <= REDEMPTION_LAST_WEEK_DAYS) return thresholdAlertKey(c.id, c.todayIso);
  if (daysUntil <= 30) return `redemption_clock_30d:${c.id}:${c.deadline}`;
  if (daysUntil <= 60) return `cert_redemption_60d_event:${c.id}:${c.deadline}`;
  return daysUntil <= 90 ? `redemption_clock_90d:${c.id}:${c.deadline}` : null;
}

/**
 * Resolve a certificate's open redemption alerts, except the one whose
 * `message` is `keepMessage` (null keeps none). The rows stay: `message` is the
 * job's dedupe key and is matched whatever the status, so a resolved alert is
 * never raised again. One the customer dismissed stays dismissed.
 */
export async function resolveRedemptionAlerts(
  executor: Pick<typeof db, "update">,
  organizationId: number,
  certificateId: string,
  keepMessage: string | null,
): Promise<void> {
  await executor
    .update(systemAlerts)
    .set({ status: "resolved", resolvedAt: clock.now() })
    .where(
      and(
        eq(systemAlerts.organizationId, organizationId),
        inArray(systemAlerts.type, [...REDEMPTION_ALERT_TYPES]),
        sql`${systemAlerts.metadata}->>'certificateId' = ${certificateId}`,
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
        keepMessage === null ? undefined : ne(systemAlerts.message, keepMessage),
      ),
    );
}

/**
 * After a certificate is corrected: its alerts name the parcel as it reads now,
 * and the open one is the one for its deadline as it reads now.
 *
 * The nightly job raises each alert once and matches its key whatever the
 * status, so an alert that a cancellation or an earlier wrong deadline resolved
 * would never come back by itself. It is opened again here when it is the
 * current one. One the customer dismissed stays dismissed.
 */
export async function realignRedemptionAlerts(
  executor: Pick<typeof db, "update">,
  organizationId: number,
  c: { id: string; deadline: string; current: string | null; parcelWas: string; parcelIs: string },
): Promise<void> {
  const mine = and(
    eq(systemAlerts.organizationId, organizationId),
    inArray(systemAlerts.type, [...REDEMPTION_ALERT_TYPES]),
    sql`${systemAlerts.metadata}->>'certificateId' = ${c.id}`,
  );
  if (c.parcelWas !== c.parcelIs) {
    await executor
      .update(systemAlerts)
      .set({ metadata: sql`jsonb_set(${systemAlerts.metadata}, '{summary}', to_jsonb(replace(${systemAlerts.metadata}->>'summary', ${c.parcelWas}::text, ${c.parcelIs}::text)))` })
      .where(and(mine, sql`${systemAlerts.metadata}->>'summary' IS NOT NULL`));
  }
  const rightDeadline = sql`${systemAlerts.metadata}->>'redemptionDeadline' = ${c.deadline}`;
  await executor
    .update(systemAlerts)
    .set({ status: "resolved", resolvedAt: clock.now() })
    .where(and(mine, inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]), c.current === null ? undefined : or(ne(systemAlerts.message, c.current), not(rightDeadline))));
  if (c.current === null) return;
  await executor
    .update(systemAlerts)
    .set({ status: "new", resolvedAt: null })
    .where(and(mine, eq(systemAlerts.status, "resolved"), eq(systemAlerts.message, c.current), rightDeadline));
}
