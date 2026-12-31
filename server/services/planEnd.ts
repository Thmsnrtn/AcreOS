/**
 * What the end of an organization's plan means for the rest of the row.
 *
 * A plan can end while a payment is overdue. The dunning clock and the open
 * dunning events then used to stay behind, and the sweep, which works out the
 * stage from the clock alone, went on chasing a Free account: emails, a
 * read-only workspace, charges, and a second end date. Every writer that ends
 * a plan therefore applies `planEndedPatch` and closes the open events, and
 * the sweep settles organizations that still carry them (`dunning.ts`).
 */
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { dunningEvents, organizations, systemAlerts } from "@shared/schema";
import { db } from "../db";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { SUBSCRIPTION_ENDED_STATUSES, subscriptionEndedPatch, subscriptionHasEnded } from "./borrower/servicingPhase";

export interface PlanFacts {
  subscriptionStatus?: string | null;
  stripeSubscriptionId?: string | null;
  subscriptionEndedAt?: Date | null;
}

/**
 * True when the plan has ended. The second shape is an ended plan the old
 * sweep relabelled "suspended": the end date is stamped and no subscription is
 * named, which a plan that is only behind on payment never is.
 */
export function planHasEnded(org: PlanFacts): boolean {
  if (subscriptionHasEnded(org.subscriptionStatus)) return true;
  return org.subscriptionStatus === "suspended" && !org.stripeSubscriptionId && !!org.subscriptionEndedAt;
}

/** `planHasEnded`, for a query. */
export function planHasEndedFilter(): SQL {
  return or(
    inArray(organizations.subscriptionStatus, [...SUBSCRIPTION_ENDED_STATUSES]),
    and(
      eq(organizations.subscriptionStatus, "suspended"),
      isNull(organizations.stripeSubscriptionId),
      isNotNull(organizations.subscriptionEndedAt),
    ),
  ) as SQL;
}

/**
 * Set in the same write that ends a plan: out of dunning, and the 90-day
 * borrower wind-down starts (ruling #3, DEFECT-0106). A plan that had already
 * ended keeps its end date, because borrowers were told that date.
 */
export function planEndedPatch(org: PlanFacts): { dunningStage: "cancelled"; dunningStartedAt: null; subscriptionEndedAt?: Date } {
  return {
    dunningStage: "cancelled",
    dunningStartedAt: null,
    ...(planHasEnded(org) ? {} : subscriptionEndedPatch()),
  };
}

/**
 * Close the organization's open dunning events, or only those of one
 * subscription. The unpaid invoice itself is written off by `planEndWriteOff.ts`.
 */
export async function closeOpenDunningEvents(
  executor: Pick<typeof db, "update">,
  organizationId: number,
  resolutionType: "subscription_cancelled" | "auto_recovered" = "subscription_cancelled",
  subscriptionId?: string,
): Promise<void> {
  const now = clock.now();
  await executor
    .update(dunningEvents)
    .set({ status: "resolved", resolvedAt: now, resolutionType, nextRetryAt: null, updatedAt: now })
    .where(
      and(
        eq(dunningEvents.organizationId, organizationId),
        inArray(dunningEvents.status, ["pending", "scheduled_retry"]),
        ...(subscriptionId ? [eq(dunningEvents.stripeSubscriptionId, subscriptionId)] : []),
      ),
    );
}

/**
 * The payment trouble is over, one way or the other: close the alerts
 * `createRevenueAtRiskAlert` (dunning.ts) raised about it. Only those. Other
 * alerts on the organization share the "revenue_at_risk" label (its own
 * borrowers' loans, its stuck deals), and its bill with us says nothing about
 * them.
 *
 * Never throws: the callers have just taken money or ended a plan, and a
 * failure here must not be read as a failure of that.
 */
export async function closePaymentAlerts(organizationId: number): Promise<void> {
  try {
    await db
      .update(systemAlerts)
      .set({ status: "resolved", resolvedAt: clock.now() })
      .where(
        and(
          eq(systemAlerts.organizationId, organizationId),
          eq(systemAlerts.type, "revenue_at_risk"),
          eq(systemAlerts.autoResolveAction, "payment_received"),
          inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
        ),
      );
  } catch (error) {
    logger.error(`[Dunning] The payment alerts of org ${organizationId} could not be closed`, error);
  }
}

/**
 * Stripe is running a subscription this organization's plan ended on: a
 * guarantee refund whose cancellation did not go through. Tell the founder
 * once per subscription while the alert is open.
 */
export async function raiseEndedPlanStillBilling(org: { id: number; name: string }, subscriptionId: string): Promise<void> {
  const [open] = await db
    .select({ id: systemAlerts.id })
    .from(systemAlerts)
    .where(
      and(
        isNull(systemAlerts.organizationId), // a platform alert, for the founder only
        eq(systemAlerts.type, "ended_plan_still_billing"),
        sql`${systemAlerts.metadata}->>'organizationId' = ${String(org.id)}`,
        inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]),
        sql`${systemAlerts.metadata}->>'subscriptionId' = ${subscriptionId}`,
      ),
    )
    .limit(1);
  if (open) {
    // Seen again: an alert that was set aside is taken up again.
    await db
      .update(systemAlerts)
      .set({ metadata: sql`${systemAlerts.metadata} || '{"state":"to_settle"}'::jsonb` })
      .where(and(eq(systemAlerts.id, open.id), isNull(systemAlerts.organizationId)));
    return;
  }
  await db.insert(systemAlerts).values({
    organizationId: null,
    type: "ended_plan_still_billing",
    severity: "critical",
    title: `Stripe is still billing a plan that ended: ${org.name}`,
    message:
      `Subscription ${subscriptionId} is running in Stripe, but organization #${org.id} (${org.name}) was moved to Free when its plan ended. ` +
      `The customer was not put back on the paid plan. It is being cancelled, and a charge taken since then refunded; this alert will say how that went.`,
    metadata: { organizationId: org.id, subscriptionId, state: "to_settle" }, // worked on by refunds/openCorrections.ts
  });
}
