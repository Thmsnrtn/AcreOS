/**
 * The customer's side of `system_alerts`: the one type predicate every customer
 * read, dismiss and resolve uses, and what a customer is served of a row.
 * The list itself, and why it exists: `shared/alerts/customerAlertTypes.ts`.
 *
 * The predicate goes on the QUERY, beside the org predicate, so a customer
 * cannot act on an alert they cannot see.
 */
import { inArray, or, sql, type SQL } from "drizzle-orm";
import { systemAlerts, type SystemAlert } from "@shared/schema";
import {
  CUSTOMER_ALERT_TYPES,
  CUSTOMER_ALERT_TYPE_PATTERN,
  SUPPORT_CHAT_WARNING_TITLE_PREFIX,
} from "@shared/alerts/customerAlertTypes";
import { alertRecordCount } from "@shared/portfolio-health/alertRecords";

export function customerAlertOnly(): SQL | undefined {
  return or(
    inArray(systemAlerts.type, [...CUSTOMER_ALERT_TYPES]),
    sql`${systemAlerts.type} ~ ${CUSTOMER_ALERT_TYPE_PATTERN}`,
    sql`starts_with(${systemAlerts.title}, ${SUPPORT_CHAT_WARNING_TITLE_PREFIX})`,
  );
}

/**
 * The row as a customer is served it:
 *  - `metadata` carries only the record count and its bounded id sample (all
 *    the alert page reads) and, for matured notes, the newest maturity date
 *    (Today's row is tied to it); whatever else a writer put there stays on the
 *    server;
 *  - the tax-certificate alerts keep a dedupe marker in `message` and their
 *    words in `metadata.summary`, so the words are served;
 *  - the blocked-statement alert is written for the founder (rule numbers, a
 *    function name), so the customer gets the same fact and its fix.
 */
export function toCustomerAlert(row: SystemAlert): SystemAlert {
  const meta: Record<string, unknown> = row.metadata ?? {};
  const count = alertRecordCount(meta);
  const served: SystemAlert = {
    ...row,
    message: typeof meta.summary === "string" && meta.summary.trim() !== "" ? meta.summary : row.message,
    metadata: count > 0
      ? {
          count,
          sampleIds: Array.isArray(meta.sampleIds) ? meta.sampleIds : [],
          ...(typeof meta.latest === "string" ? { latest: meta.latest } : {}),
        }
      : null,
  };
  if (row.type === "periodic_statement_blocked_no_org_identity") {
    const n = typeof meta.statementsBlocked === "number" ? meta.statementsBlocked : null;
    served.title = "Borrower statements are not being emailed";
    served.message =
      `${n === null ? "Some borrower statements" : `${n} borrower statement${n === 1 ? "" : "s"}`} could not be emailed ` +
      `because your account has no email connected. Borrowers can still read them in the borrower portal. ` +
      `Connect your email in Settings → Connections so statements can be emailed.`;
  }
  return served;
}
