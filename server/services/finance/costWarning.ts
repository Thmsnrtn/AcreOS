/**
 * Tells the founder when running the platform costs more than subscriptions
 * bring in (founder decision 2026-12-28). It only tells: nothing is paused,
 * re-priced or spent.
 *
 * Silent until somebody pays. With no paying customer the answer is always
 * "yes", so a message would say nothing. The AI daily ceiling still guards
 * against runaway spending in that time.
 */
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { systemAlerts } from "@shared/schema";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { appOrigin } from "../../utils/appOrigin";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { raiseAlert } from "../alertSpine";
import { recordFinding, resolveFindingFor } from "../audit/domainAudit";
import { emailService } from "../emailService";
import { getFounderEmails } from "../founder";
import { platformCostsBetween, type PlatformCosts } from "./platformCosts";
import { liveMrrDetail } from "./runwayModel";

const COST_WARNING_TYPE = "running_costs_over_income";
const DEDUPE_KEY = "platform";
const CITED_REASON = "Subscriptions should pay for running the platform (founder decision 2026-12-28).";
const REASON = "founder finance: the platform's own running-costs alert, which belongs to no organization";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
/** While costs stay ahead, say so again at most this often. */
const REMIND_AFTER_MS = 30 * ONE_DAY_MS;

export type CostWarningOutcome = "nobody_pays_yet" | "covered" | "already_told" | "told";

const usd = (n: number) => `$${n.toFixed(2)}`;

function warningText(costs: PlatformCosts, incomeUsd: number, payingOrgs: number): { title: string; lines: string[] } {
  const customers = payingOrgs === 1 ? "1 paying customer" : `${payingOrgs} paying customers`;
  return {
    title: `Running costs are ahead of subscription income: ${usd(costs.totalUsd)} against ${usd(incomeUsd)} a month`,
    lines: [
      `The last 30 days cost ${usd(costs.totalUsd)} to run. Subscriptions from ${customers} come to ${usd(incomeUsd)} a month at list price.`,
      `AI: ${usd(costs.aiUsd)}`,
      `Outside services included in the plans: ${usd(costs.vendorUsd)}`,
      `Card fees: ${usd(costs.cardFeesUsd)}`,
      `Hosting and other monthly bills: ${usd(costs.fixedUsd)}${costs.fixedIsAssumed ? " (the hosting figure is an assumption; the real bill has not been entered)" : ""}`,
      "Bills that do not pass through the app are not counted, and list price is what customers are billed, not what has been collected.",
      "Nothing was paused or changed.",
    ],
  };
}

/** The daily check. A failed send throws, so the job shows as failed and tomorrow's run tries again. */
export async function checkRunningCosts(): Promise<CostWarningOutcome> {
  const now = clock.now();
  const { cents, payingOrgs } = await liveMrrDetail();
  if (payingOrgs === 0) return "nobody_pays_yet";

  const costs = await platformCostsBetween(new Date(now.getTime() - 30 * ONE_DAY_MS), now);
  if (costs.totalUsd <= cents / 100) {
    await unscopedForPlatformOps(REASON)
      .update(systemAlerts)
      .set({
        status: "resolved",
        resolvedAt: now,
        // Marks it as closed here, not by the founder: only then may it open again below.
        metadata: sql`coalesce(${systemAlerts.metadata}, '{}'::jsonb) || '{"closedByIncome": true}'::jsonb`,
      })
      .where(and(
        eq(systemAlerts.type, COST_WARNING_TYPE),
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
      ));
    await resolveFindingFor(COST_WARNING_TYPE, DEDUPE_KEY);
    return "covered";
  }

  const [last] = await unscopedForPlatformOps(REASON)
    .select({ createdAt: systemAlerts.createdAt })
    .from(systemAlerts)
    .where(eq(systemAlerts.type, COST_WARNING_TYPE))
    .orderBy(desc(systemAlerts.createdAt))
    .limit(1);
  const { title, lines } = warningText(costs, cents / 100, payingOrgs);
  const metadata = { costs, incomeUsd: cents / 100, payingOrgs };
  if (last?.createdAt && now.getTime() - last.createdAt.getTime() < REMIND_AFTER_MS) {
    // No second email this month, but what the founder can open must still say
    // it: an alert this check closed while income was ahead opens again (one
    // the founder closed does not), and the finding takes today's figures
    // (unseen for a week, it would go stale). Two of these alerts are never
    // less than REMIND_AFTER_MS apart, so the date picks out the latest one.
    await unscopedForPlatformOps(REASON)
      .update(systemAlerts)
      .set({ status: "new", resolvedAt: null, metadata: sql`${systemAlerts.metadata} - 'closedByIncome'` })
      .where(and(
        eq(systemAlerts.type, COST_WARNING_TYPE),
        gt(systemAlerts.createdAt, new Date(now.getTime() - REMIND_AFTER_MS)),
        eq(systemAlerts.status, "resolved"),
        sql`${systemAlerts.metadata} ->> 'closedByIncome' = 'true'`,
      ));
    await recordFinding({
      domain: "finance",
      detector: COST_WARNING_TYPE,
      severity: "warn",
      title,
      detail: lines.join("\n"),
      citedReason: CITED_REASON,
      dedupeKey: DEDUPE_KEY,
      metadata,
    });
    return "already_told";
  }

  const costsPage = `${appOrigin()}/founder/admin/costs`;
  const recipients = getFounderEmails();
  if (recipients.length === 0) logger.warn("[costWarning] no founder email is set, so the warning is only in the alerts list");
  // Sent before it is recorded: the record is what stops the next one.
  for (const to of recipients) {
    const sent = await emailService.sendEmail({
      to,
      subject: `[RangeMeridian] ${title}`,
      text: [...lines, costsPage].join("\n\n"),
      html: [...lines.map((line) => `<p>${line}</p>`), `<p><a href="${costsPage}">See the costs</a></p>`].join("\n"),
      // No organization owns this, so the key alone claims nothing (see EmailOptions):
      // the alert recorded below is what keeps it to one every 30 days.
      idempotencyKey: `${COST_WARNING_TYPE}:${now.toISOString().slice(0, 10)}`,
    });
    if (!sent.success) throw new Error(`The running-costs warning could not be emailed: ${sent.error ?? "unknown error"}`);
  }
  await raiseAlert({
    severity: "warning",
    source: COST_WARNING_TYPE,
    dedupeKey: DEDUPE_KEY,
    domain: "finance",
    title,
    detail: lines.join("\n"),
    citedReason: CITED_REASON,
    metadata,
  });
  return "told";
}
