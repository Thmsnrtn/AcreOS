/**
 * The in-app redemption alerts, as one family.
 *
 * The nightly redemption-clock job writes them (90 / 60 / 30 days, daily inside
 * the last week, and once the window has lapsed), Today shows them, and a
 * certificate that leaves "active" ends them. Until 2026-12-21 nothing closed
 * an older one: a certificate in its last week stacked a new alert every day on
 * top of its 90-, 60- and 30-day ones, each to be dismissed by hand.
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { systemAlerts } from "@shared/schema";
import type { db } from "../../db";
import { clock } from "../../utils/clock";

export const REDEMPTION_ALERT_TYPES = [
  "redemption_clock_90d",
  "cert_redemption_60d",
  "redemption_clock_30d",
  "redemption_clock_threshold",
  "cert_foreclosure_eligible",
] as const;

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
