/**
 * The two ways a customer pays US for something they should not (founder
 * decision 2026-12-30), and how each is put right:
 *
 *   second_subscription        two paid plans at once: the newer one is kept,
 *                              the older one is ended, and what the older one
 *                              charged for the time after the newer one
 *                              started is refunded;
 *   ended_plan_still_billing   Stripe charged again after a guarantee refund
 *                              had ended the plan: the subscription is ended
 *                              and that charge is refunded.
 *
 * The founder's alert IS the work item. It is written together with the change
 * that found the problem, and holds `metadata.state`:
 *
 *   to_settle      still to do. The webhook works on it right away, and the
 *                  refund sweep every 10 minutes takes up whatever a crash, a
 *                  Stripe outage or a wait left behind.
 *   settled        done; the text says what was done.
 *   needs_founder  Stripe's records do not say enough. Nothing is guessed.
 *
 * Every step can be repeated: ending an ended subscription does nothing, and a
 * charge is given back once (correctionRefund.ts). No Stripe call runs inside
 * a database transaction. Payments on a lender's own Stripe account never come
 * here.
 */
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { limitsTierFor } from "@shared/billing/tier-limits";
import { refundRequests, systemAlerts, type Organization } from "@shared/schema";
import { db, type PrimaryDb } from "../../db";
import { storage } from "../../storage";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { planHasEnded, raiseEndedPlanStillBilling } from "../planEnd";
import { cancelSubscriptionNow, isResourceMissing, readAll } from "../platformBilling";
import { subscriptionIsPaidUp, subscriptionIsRunning, tierForStripePrice } from "../stripeSubscriptionState";
import { isGuaranteeRefund } from "./correctionKind";
import { refundUnowedCharge, type CorrectionOutcome } from "./correctionRefund";
import { chargeOfInvoice, type GuaranteeStripe, type StripeChargeLike } from "./guaranteeFacts";
import { paidForTimeFrom } from "./planOverlap";
import { ON_DECISIONS } from "./refundAlerts";

const REASON = "refunds nobody asked for: the founder's platform alerts are the work list, across every org";
const MINUTE = 60 * 1000;
/** Longer than one pass takes; a pass that died is taken up again after this. */
const LEASE_MS = 5 * MINUTE;
const RETRY_MS = 10 * MINUTE;
const RETRY_MAX_MS = 6 * 60 * MINUTE;

type Alert = typeof systemAlerts.$inferSelect;

interface Result {
  state: "to_settle" | "settled" | "needs_founder";
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  /** Close the alert: nothing in it needs to be read. */
  resolve?: boolean;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const unresolved = () => inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ]);
const alertOrg = (organizationId: number) => sql`${systemAlerts.metadata}->>'organizationId' = ${String(organizationId)}`;
const mergeMetadata = (patch: Record<string, unknown>) => sql`coalesce(${systemAlerts.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;

// ── Finding it ──────────────────────────────────────────────────────────────

/**
 * Write the work item for two plans running at once, inside the transaction
 * that changes the organization. One per set of subscriptions: both the
 * checkout's event and the subscription's own event see the same pair.
 */
export async function recordSecondSubscription(
  tx: PrimaryDb,
  args: { organizationId: number; subscriptionId: string; otherSubscriptionIds: string[]; checkoutSessionId?: string },
): Promise<void> {
  const { organizationId, subscriptionId, otherSubscriptionIds } = args;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`second_subscription:${organizationId}`}))`);
  const open = await tx
    .select({ metadata: systemAlerts.metadata })
    .from(systemAlerts)
    .where(and(isNull(systemAlerts.organizationId), eq(systemAlerts.type, "second_subscription"), alertOrg(organizationId), unresolved()));
  const pair = [subscriptionId, ...otherSubscriptionIds];
  if (open.some((a) => pair.every((id) => [a.metadata?.subscriptionId, ...(a.metadata?.otherSubscriptionIds ?? [])].includes(id)))) return;
  await tx.insert(systemAlerts).values({
    organizationId: null,
    type: "second_subscription",
    severity: "critical",
    title: `Two subscriptions for one organization (#${organizationId})`,
    message:
      `${args.checkoutSessionId ? `Checkout ${args.checkoutSessionId} opened subscription ${subscriptionId}` : `Subscription ${subscriptionId} is running`} for organization #${organizationId}, ` +
      `which also has ${otherSubscriptionIds.join(" and ")} running. Both charge the customer. ` +
      `The older one is being ended and what it charged for the overlap refunded. This alert will say how that went.`,
    metadata: { organizationId, subscriptionId, otherSubscriptionIds, checkoutSessionId: args.checkoutSessionId ?? null, state: "to_settle" },
  });
}

/** The charge of each paid invoice of a subscription. An invoice whose charge cannot be found is named instead. */
async function paidInvoices(stripe: Stripe, subscriptionId: string): Promise<Array<{ invoice: Stripe.Invoice; charge: StripeChargeLike | null }>> {
  const invoices = (await readAll((after) => stripe.invoices.list({ subscription: subscriptionId, status: "paid", limit: 100, ...after }))).filter(
    (i) => i.status === "paid" && (i.amount_paid ?? 0) > 0,
  );
  const out: Array<{ invoice: Stripe.Invoice; charge: StripeChargeLike | null }> = [];
  for (const invoice of invoices) {
    out.push({ invoice, charge: await chargeOfInvoice(stripe as unknown as GuaranteeStripe, invoice) });
  }
  return out;
}

interface AfterRefund {
  /** This subscription's plan was ended by a guarantee refund. */
  refunded: boolean;
  /** Taken after that refund: owed back whole, also when some or all of it has gone back since. */
  late: Array<{ invoiceId: string; charge: StripeChargeLike }>;
  unreadable: string[];
}

/** What Stripe took on a subscription after a guarantee refund ended its plan. */
async function chargesAfterGuaranteeRefund(stripe: Stripe, org: Organization, subscriptionId: string): Promise<AfterRefund> {
  const none: AfterRefund = { refunded: false, late: [], unreadable: [] };
  const refunds = await db
    .select({ chargeId: refundRequests.stripeChargeId, processedAt: refundRequests.processedAt })
    .from(refundRequests)
    .where(
      and(eq(refundRequests.organizationId, org.id), eq(refundRequests.status, "processed"), isNotNull(refundRequests.processedAt), isGuaranteeRefund()),
    )
    .orderBy(desc(refundRequests.processedAt));
  if (refunds.length === 0) return none;
  const paid = await paidInvoices(stripe, subscriptionId);
  // The refund was of this subscription's charge, or the plan it ended is still
  // named on the row. A plan bought after that refund is not the one it ended.
  let refund = refunds.find((r) => paid.some((p) => p.charge?.id === r.chargeId));
  if (!refund && org.stripeSubscriptionId === subscriptionId && planHasEnded(org)) {
    const { created } = await stripe.subscriptions.retrieve(subscriptionId);
    if (created * 1000 <= (refunds[0].processedAt?.getTime() ?? 0)) refund = refunds[0];
  }
  if (!refund?.processedAt) return none;
  const endedMs = refund.processedAt.getTime();
  const out: AfterRefund = { refunded: true, late: [], unreadable: [] };
  for (const { invoice, charge } of paid) {
    if (!charge) {
      const paidAt = invoice.status_transitions?.paid_at ?? invoice.created;
      if (paidAt * 1000 > endedMs) out.unreadable.push(invoice.id ?? "(no id)");
    } else if (charge.id !== refund.chargeId && charge.status === "succeeded" && charge.created * 1000 > endedMs) {
      out.late.push({ invoiceId: invoice.id ?? "", charge });
    }
  }
  return out;
}

/**
 * A subscription was paid, or was just ended by the dunning sweep. If a
 * guarantee refund had already ended that plan, write the work item. Throws
 * when Stripe cannot be read, so that the event is delivered again.
 *
 * True when there is such a charge: it is refunded, so nobody has to decide.
 */
export async function noticeChargeAfterGuaranteeRefund(org: Organization, subscriptionId: string): Promise<boolean> {
  if (org.stripeSubscriptionId === subscriptionId && !planHasEnded(org)) return false; // the plan they are on
  const [refund] = await db
    .select({ id: refundRequests.id })
    .from(refundRequests)
    .where(and(eq(refundRequests.organizationId, org.id), eq(refundRequests.status, "processed"), isGuaranteeRefund()))
    .limit(1);
  if (!refund) return false;
  const { getUncachableStripeClient } = await import("../../stripeClient");
  const after = await chargesAfterGuaranteeRefund(await getUncachableStripeClient(), org, subscriptionId);
  const toGiveBack = after.late.filter(({ charge }) => (charge.amount_refunded ?? 0) < charge.amount);
  if (toGiveBack.length + after.unreadable.length === 0) return false;
  await raiseEndedPlanStillBilling(org, subscriptionId);
  return true;
}

// ── Putting it right ────────────────────────────────────────────────────────

/** How a set of refunds went, in one line each. */
function told(outcomes: CorrectionOutcome[]): string {
  const say: Record<CorrectionOutcome["state"], string> = {
    refunded: "was refunded",
    waiting: `is NOT refunded yet: it waits for you ${ON_DECISIONS}`,
    retrying: "is on its way: it is tried again on its own",
    unknown: `may or may not have gone out: Stripe did not say. See it ${ON_DECISIONS}`,
    denied: "was not sent from here: you denied it",
    by_hand: "is still owed, and cannot be sent from here: part of that charge was refunded already, and a charge gets one refund. Refund the rest in Stripe; this is checked again on its own",
    nothing_left: "had already been refunded",
  };
  return outcomes.map((o) => (o.state === "nothing_left" ? `Charge ${o.chargeId} ${say[o.state]}.` : `${dollars(o.amountCents)} of charge ${o.chargeId} ${say[o.state]}.`)).join(" ");
}

const moving = (outcomes: CorrectionOutcome[]) => outcomes.some((o) => ["waiting", "retrying", "unknown", "by_hand"].includes(o.state));
const severityOf = (outcomes: CorrectionOutcome[]): Result["severity"] =>
  outcomes.some((o) => ["waiting", "unknown", "by_hand"].includes(o.state)) ? "critical" : outcomes.some((o) => o.state === "retrying") ? "warning" : "info";

/** The Stripe account is shared with other products: only a subscription to one of our plans is ours to end. */
async function isOurPlan(stripe: Stripe, subscription: Stripe.Subscription): Promise<boolean> {
  for (const item of subscription.items?.data ?? []) {
    if (item.price?.id && limitsTierFor((await tierForStripePrice(stripe, item.price.id)).tier) !== "free") return true;
  }
  return false;
}

const extraSeats = (s: Stripe.Subscription): number =>
  (s.items?.data ?? []).filter((i) => i.price?.metadata?.type === "seat_addon").reduce((n, i) => n + (i.quantity ?? 0), 0);

/** Every line of an invoice; the invoice itself carries only the first few. */
async function linesOf(stripe: Stripe, invoice: Stripe.Invoice): Promise<Stripe.InvoiceLineItem[]> {
  if (!invoice.lines?.has_more || !invoice.id) return invoice.lines?.data ?? [];
  const id = invoice.id;
  return readAll((after) => stripe.invoices.listLineItems(id, { limit: 100, ...after }));
}

const refundLateCharge = (org: Organization, subscriptionId: string, invoiceId: string, charge: StripeChargeLike): Promise<CorrectionOutcome> =>
  refundUnowedCharge({ organization: org, charge, owedCents: charge.amount, correction: { kind: "charged_after_refund", subscriptionId, invoiceId } });

async function settleSecondSubscription(stripe: Stripe, alert: Alert, org: Organization): Promise<Result> {
  const title = `Two subscriptions for ${org.name}`;
  const founder = (why: string): Result => ({
    state: "needs_founder",
    severity: "critical",
    title,
    message: `Organization #${org.id} has more than one subscription in Stripe, and ${why} Decide in Stripe which one to cancel and whether to refund a charge.`,
  });
  const waiting = (why: string): Result => ({ state: "to_settle", severity: "critical", title, message: `Organization #${org.id} has more than one subscription in Stripe. ${why}` });

  const customer = org.stripeCustomerId;
  if (!customer) return founder("our record names no Stripe customer, so nothing was cancelled or refunded.");
  const { stripeService } = await import("../../stripeService");
  const subs = new Map<string, Stripe.Subscription>((await stripeService.liveSubscriptions(customer)).map((s) => [s.id, s]));
  // One that was already ended, by an earlier pass or by the customer, is not in that list.
  for (const id of [alert.metadata?.subscriptionId, ...(alert.metadata?.otherSubscriptionIds ?? [])] as string[]) {
    if (!id || subs.has(id)) continue;
    try {
      const s = await stripe.subscriptions.retrieve(id);
      if ((typeof s.customer === "string" ? s.customer : s.customer?.id) === customer) subs.set(id, s);
    } catch (err) {
      if (!isResourceMissing(err)) throw err;
    }
  }
  const all = [...subs.values()];
  const names = all.map((s) => s.id).join(", ");
  if (all.some((s) => typeof s.created !== "number")) return founder(`Stripe does not say which is newer (${names}), so nothing was cancelled or refunded.`);
  for (const s of all) {
    if (!(await isOurPlan(stripe, s))) return founder(`${s.id} is not for a plan we know, so nothing was cancelled or refunded (${names}).`);
  }

  const newestFirst = all.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const kept = newestFirst.find((s) => subscriptionIsRunning(s.status));
  const startSec = kept ? (kept.start_date ?? kept.created) : 0;
  const older = kept ? newestFirst.slice(newestFirst.indexOf(kept) + 1).filter((s) => subscriptionIsRunning(s.status) || (s.ended_at ?? Infinity) > startSec) : [];
  if (!kept || older.length === 0) {
    return { state: "settled", severity: "info", title, message: `Only one subscription ever ran at a time${kept ? ` (${kept.id})` : ""}. Nothing was ended or refunded.`, resolve: true };
  }
  if (kept.status !== "active") return waiting(`The newer one (${kept.id}) is ${kept.status}, so it is not paid yet. Nothing was ended or refunded; this is looked at again on its own.`);
  const behind = older.find((s) => subscriptionIsRunning(s.status) && !subscriptionIsPaidUp(s.status));
  if (behind) return waiting(`The older one (${behind.id}) is ${behind.status}: it has a bill that is not paid. Nothing was ended or refunded. Decide in Stripe whether to cancel it.`);

  if ((await chargesAfterGuaranteeRefund(stripe, org, kept.id)).refunded) {
    return founder(`the newer one (${kept.id}) was already given back under the guarantee, so nothing was cancelled or refunded.`);
  }

  // The plan first: once the older one ends, its deletion must find the
  // organization on the newer one, or it would move a paying customer to Free.
  // Also when the row names it already: a checkout writes the id, not the plan.
  const { WebhookHandlers } = await import("../../webhookHandlers");
  await WebhookHandlers.processSubscriptionUpdated(kept);
  const now = await storage.getOrganization(org.id);
  if (!now || now.stripeSubscriptionId !== kept.id || planHasEnded(now)) {
    return founder(`the newer one (${kept.id}) is not the plan our record has them on, so nothing was cancelled or refunded.`);
  }

  for (const s of older) {
    if (subscriptionIsRunning(s.status)) logger.info(`[refund] older subscription ${s.id} of org ${org.id}: ${await cancelSubscriptionNow(stripe, s.id)}`);
  }

  const outcomes: CorrectionOutcome[] = [];
  const unreadable: string[] = [];
  for (const s of older) {
    // A charge taken after a guarantee refund ended that plan is owed back
    // whole. It gets one refund, so it is asked for as that, not as its part
    // of the overlap: settleEndedPlanStillBilling asks for the same one.
    const { late } = await chargesAfterGuaranteeRefund(stripe, org, s.id);
    for (const { invoice, charge } of await paidInvoices(stripe, s.id)) {
      if (charge && late.some((l) => l.charge.id === charge.id)) {
        outcomes.push(await refundLateCharge(org, s.id, invoice.id ?? "", charge));
        continue;
      }
      const owedCents = paidForTimeFrom(invoice.amount_paid, await linesOf(stripe, invoice), startSec);
      if (owedCents === 0) continue;
      if (owedCents === null || !charge || charge.amount < invoice.amount_paid) {
        unreadable.push(invoice.id ?? "(no id)");
        continue;
      }
      outcomes.push(await refundUnowedCharge({ organization: org, charge, owedCents, correction: { kind: "plan_overlap", subscriptionId: s.id, invoiceId: invoice.id ?? "" } }));
    }
  }

  const seats = older.reduce((n, s) => n + extraSeats(s), 0);
  const message = [
    `They were paying for two plans. The newer one (${kept.id}) was kept and the older one (${older.map((s) => s.id).join(" and ")}) was ended.`,
    outcomes.length > 0 ? told(outcomes) : "",
    outcomes.length === 0 && unreadable.length === 0 ? "The older one had charged nothing for the time after the newer one started, so nothing was refunded." : "",
    unreadable.length > 0
      ? `What invoice ${unreadable.join(" and ")} charged for the overlap could not be worked out from Stripe, so it was NOT refunded. Decide in Stripe whether to refund it.`
      : "",
    seats > 0 ? `The older one also paid for ${seats} extra seat${seats === 1 ? "" : "s"}. The team keeps its seats, but the newer plan does not charge for them.` : "",
  ];
  return {
    state: moving(outcomes) ? "to_settle" : unreadable.length > 0 ? "needs_founder" : "settled",
    severity: unreadable.length > 0 ? "critical" : seats > 0 && severityOf(outcomes) === "info" ? "warning" : severityOf(outcomes),
    title,
    message: message.filter(Boolean).join(" "),
  };
}

async function settleEndedPlanStillBilling(stripe: Stripe, alert: Alert, org: Organization): Promise<Result> {
  const id = String(alert.metadata?.subscriptionId ?? "");
  const title = `Stripe is still billing a plan that ended: ${org.name}`;
  if (!planHasEnded(org) && org.stripeSubscriptionId === id) {
    return { state: "settled", severity: "info", title, message: `${id} is the plan organization #${org.id} is on again. Nothing was ended or refunded.`, resolve: true };
  }
  if (!(await chargesAfterGuaranteeRefund(stripe, org, id)).refunded) {
    return { state: "needs_founder", severity: "critical", title, message: `${alert.message} We have no guarantee refund on record for it, so nothing was ended or refunded.` };
  }
  let running = "";
  try {
    await cancelSubscriptionNow(stripe, id);
  } catch (err) {
    running = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
  }
  // Read after the cancellation, so a charge taken just before it is seen.
  const after = await chargesAfterGuaranteeRefund(stripe, org, id);
  const outcomes: CorrectionOutcome[] = [];
  for (const { invoiceId, charge } of after.late) {
    outcomes.push(await refundLateCharge(org, id, invoiceId, charge));
  }
  const open = Boolean(running) || moving(outcomes);
  const message = [
    `Organization #${org.id} (${org.name}) was moved to Free by a guarantee refund, but subscription ${id} went on in Stripe.`,
    running ? `Stripe has not confirmed that it is cancelled (${running}), so it may charge again. The cancellation is tried again on its own.` : "It is cancelled now.",
    outcomes.length > 0 ? told(outcomes) : "",
    after.unreadable.length > 0 ? `Which charge paid invoice ${after.unreadable.join(" and ")} could not be read from Stripe, so it was NOT refunded. Refund it in Stripe.` : "",
    outcomes.length + after.unreadable.length === 0 ? "No charge since the refund is left to give back." : "",
  ];
  return {
    state: open ? "to_settle" : after.unreadable.length > 0 ? "needs_founder" : "settled",
    severity: open || after.unreadable.length > 0 ? "critical" : "info",
    title,
    message: message.filter(Boolean).join(" "),
    resolve: !open && after.unreadable.length === 0,
  };
}

/** Take an alert for one pass. Null when another process has it, or it is not time yet. */
async function take(alert: Alert, dueOnly: boolean): Promise<Alert | null> {
  const now = clock.now().toISOString();
  const [mine] = await unscopedForPlatformOps(REASON)
    .update(systemAlerts)
    .set({ metadata: mergeMetadata({ leaseUntil: new Date(clock.nowMs() + LEASE_MS).toISOString() }) })
    .where(
      and(
        eq(systemAlerts.id, alert.id),
        isNull(systemAlerts.organizationId),
        unresolved(),
        sql`${systemAlerts.metadata}->>'state' = 'to_settle'`,
        sql`coalesce(${systemAlerts.metadata}->>'leaseUntil', '') <= ${now}`,
        ...(dueOnly ? [sql`coalesce(${systemAlerts.metadata}->>'notBefore', '') <= ${now}`] : []),
      ),
    )
    .returning();
  return mine ?? null;
}

/**
 * Work through the open items: one organization's, straight after an event
 * about it, or every one that is due, from the refund sweep. Never throws: an
 * item that fails stays open, says why, and is taken up again.
 */
export async function settleOpenCorrections({ organizationId, dueOnly = false }: { organizationId?: number; dueOnly?: boolean }): Promise<{ settled: number; open: number }> {
  const count = { settled: 0, open: 0 };
  const platform = unscopedForPlatformOps(REASON);
  let alerts: Alert[];
  try {
    alerts = await platform
      .select()
      .from(systemAlerts)
      .where(
        and(
          isNull(systemAlerts.organizationId),
          inArray(systemAlerts.type, ["second_subscription", "ended_plan_still_billing"]),
          unresolved(),
          sql`${systemAlerts.metadata}->>'state' = 'to_settle'`,
          ...(organizationId === undefined ? [] : [alertOrg(organizationId)]),
        ),
      )
      .orderBy(systemAlerts.id)
      .limit(200);
  } catch (err) {
    logger.error("[refund] could not read the double and late charges still to put right; the next sweep does", err instanceof Error ? err : undefined);
    return count;
  }
  for (const seen of alerts) {
    try {
      const alert = await take(seen, dueOnly);
      if (!alert) continue;
      const tries = Number(alert.metadata?.tries ?? 0) + 1;
      let result: Result;
      try {
        const org = await storage.getOrganization(Number(alert.metadata?.organizationId));
        if (!org) {
          result = { state: "needs_founder", severity: "critical", title: alert.title, message: `${alert.message} That organization no longer exists here, so nothing more is done on its own.` };
        } else {
          const { getUncachableStripeClient } = await import("../../stripeClient");
          const stripe = await getUncachableStripeClient();
          result = alert.type === "second_subscription" ? await settleSecondSubscription(stripe, alert, org) : await settleEndedPlanStillBilling(stripe, alert, org);
        }
      } catch (err) {
        logger.error(`[refund] could not finish alert #${alert.id} (${alert.type})`, err instanceof Error ? err : undefined);
        const why = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        const said = alert.message.split(" Not finished yet: ")[0];
        result = { state: "to_settle", severity: "critical", title: alert.title, message: `${said} Not finished yet: ${why}. It is tried again on its own.` };
      }
      await platform
        .update(systemAlerts)
        .set({
          severity: result.severity,
          title: result.title,
          message: result.message,
          ...(result.resolve ? { status: "resolved", resolvedAt: clock.now() } : {}),
          metadata: mergeMetadata({ state: result.state, tries, leaseUntil: null, notBefore: new Date(clock.nowMs() + Math.min(RETRY_MS * tries, RETRY_MAX_MS)).toISOString() }),
        })
        .where(and(eq(systemAlerts.id, alert.id), isNull(systemAlerts.organizationId)));
      if (result.state === "to_settle") count.open += 1;
      else count.settled += 1;
    } catch (err) {
      logger.error(`[refund] alert #${seen.id} could not be worked on; the sweep takes it up again`, err instanceof Error ? err : undefined);
    }
  }
  return count;
}
