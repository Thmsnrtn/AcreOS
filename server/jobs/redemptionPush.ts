/**
 * The phone alert for a certificate in the last week of its redemption window.
 *
 * The nightly refresh (03:15 UTC) raises the alert that Today shows. It used to
 * push at the same moment, which is the evening or the middle of the night
 * everywhere in the United States: anyone with quiet hours on never got it, and
 * a push that quiet hours stop is not sent later. This job reads the alerts
 * raised that day and pushes them at 18:15 UTC: between 8:15 AM in Honolulu and
 * 2:15 PM in New York, all year. A certificate redeemed, or an alert dismissed,
 * since the night is not pushed.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { systemAlerts, taxCertificates } from "@shared/schema";
import { db } from "../db";
import { pushOrgEvent } from "../services/orgPushFanout";
import { clock } from "../utils/clock";
import { thresholdAlertKey } from "../services/tax/redemptionAlerts";

export async function runRedemptionPush(): Promise<{ due: number; delivered: number }> {
  const todayIso = clock.now().toISOString().slice(0, 10);
  const open = await db
    .select({
      organizationId: taxCertificates.organizationId,
      certificateId: taxCertificates.id,
      county: taxCertificates.county,
      state: taxCertificates.state,
      apn: taxCertificates.apn,
      deadline: taxCertificates.redemptionDeadline,
      title: systemAlerts.title,
      key: systemAlerts.message,
    })
    .from(systemAlerts)
    .innerJoin(
      taxCertificates,
      and(
        eq(taxCertificates.organizationId, systemAlerts.organizationId),
        sql`${taxCertificates.id}::text = ${systemAlerts.metadata}->>'certificateId'`,
      ),
    )
    .where(
      and(
        eq(systemAlerts.type, "redemption_clock_threshold"),
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
        eq(taxCertificates.status, "active"),
      ),
    );

  const rows = open.filter((row) => row.key === thresholdAlertKey(row.certificateId, todayIso));
  let delivered = 0;
  for (const row of rows) {
    // Best effort: `pushOrgEvent` never throws, so one failure skips nobody.
    const sent = await pushOrgEvent(row.organizationId, {
      family: "redemption_alert",
      about: { kind: "payload", data: { certificateId: row.certificateId } },
      title: row.title,
      body: `${row.county} County, ${row.state} (APN ${row.apn}): redemption deadline ${row.deadline}.`,
      url: "/redemption-clock",
      tag: `redemption-${row.certificateId}`,
    });
    if (sent) delivered += 1;
  }
  return { due: rows.length, delivered };
}
