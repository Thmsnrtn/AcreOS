/**
 * The unpaid bill of a plan that has ended (founder decision 2026-12-30): it
 * is written off, the card is not tried again, and the customer is on Free
 * with their data kept.
 *
 * This is what customers pay US, on the platform Stripe account. Only OPEN
 * invoices of the subscription that ended are touched.
 *
 * Order, and why:
 *  1. The subscription is cancelled at Stripe. Not the other way round: a
 *     written-off invoice makes Stripe call a past-due subscription "active"
 *     again.
 *  2. Our row moves to Free, and in the same transaction one `dunning_events`
 *     row says which bills are still to be written off. Step 3 can fail
 *     without holding this up.
 *  3. The invoices are written off, outside any transaction. If Stripe does
 *     not confirm, that row stays pending and the dunning sweep tries again.
 *
 * The card can still clear in between. The bills that were unpaid when the
 * plan ended are kept on the row, so a payment of one of them is recognised
 * whichever side hears of it first, and the founder is told: a refund or the
 * plan back is their decision. Nothing is booked for a write-off: income is
 * recorded only when an invoice is paid, so there is no entry to reverse.
 */
import type Stripe from "stripe";
import { and, eq, isNull, sql } from "drizzle-orm";
import { dunningEvents, organizations, systemAlerts, type DunningEvent } from "@shared/schema";
import { db, withTransaction } from "../db";
import { getUncachableStripeClient, invoiceSubscriptionId, subscriptionPeriod } from "../stripeClient";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import { closeOpenDunningEvents } from "./planEnd";
import { cancelSubscriptionNow, isResourceMissing, readAll, TERMINAL_SUBSCRIPTION_STATUSES } from "./platformBilling";
import { subscriptionIsBehind } from "./stripeSubscriptionState";
import { logActivity } from "./systemActivityLogger";

const PLAN_END_WRITE_OFF_EVENT = "plan_end_write_off";
/** Not one of the statuses dunning chases ("pending", "scheduled_retry"). */
const WRITE_OFF_PENDING = "write_off_pending";

interface Bill {
  id: string;
  amountCents: number;
  currency: string;
}

/** `dunning_events.metadata` of a write-off row. */
interface WriteOffFacts {
  endedAt: string;
  /** Bills known to be unpaid when the plan ended. */
  unpaidInvoiceIds: string[];
  writtenOff?: Bill[];
  /** Bills that were paid although the plan had ended. */
  collected?: Bill[];
}

interface WriteOffResult {
  /** False while Stripe has still to confirm; the sweep tries again. */
  settled: boolean;
  /** US cents. Null when it is not a dollar amount we can state. */
  writtenOffCents: number | null;
  collectedCents: number | null;
}

const NOTHING: WriteOffResult = { settled: true, writtenOffCents: 0, collectedCents: 0 };

const remaining = (i: Stripe.Invoice): number => i.amount_remaining ?? i.amount_due;
const usdTotal = (bills: Bill[]): number | null =>
  bills.every((b) => b.currency === "usd") ? bills.reduce((sum, b) => sum + b.amountCents, 0) : null;
const money = (bills: Bill[]): string =>
  bills.map((b) => (b.amountCents / 100).toLocaleString("en-US", { style: "currency", currency: b.currency })).join(" + ");

/** The invoice for a billing period itself, not one for a change in the middle of it. */
const isPeriodBill = (i: Pick<Stripe.Invoice, "billing_reason">): boolean =>
  i.billing_reason === "subscription_cycle" || i.billing_reason === "subscription_create";

/** Every invoice of one subscription, newest first. */
async function invoicesOf(stripe: Stripe, subscriptionId: string): Promise<Stripe.Invoice[]> {
  const all = await readAll((after) => stripe.invoices.list({ subscription: subscriptionId, limit: 100, ...after }));
  return all.sort((a, b) => b.created - a.created);
}

/** Bills of this subscription that are unpaid now. Never throws: [] when Stripe cannot say. */
export async function unpaidInvoiceIds(stripe: Stripe, subscriptionId: string): Promise<string[]> {
  try {
    return (await invoicesOf(stripe, subscriptionId)).filter((i) => i.status === "open").map((i) => i.id);
  } catch (err) {
    logger.warn(`[plan-end] could not list the unpaid bills of ${subscriptionId} before it was cancelled`, err instanceof Error ? err : undefined);
    return [];
  }
}

/**
 * True when the period the customer is in was never paid for. A failed charge
 * for a change in the middle of a paid period is not that: they keep what they
 * paid for, and the bill is written off when the period ends.
 */
const currentPeriodIsUnpaid = (newestFirst: Stripe.Invoice[]): boolean => {
  const period = newestFirst.find(isPeriodBill);
  return !!period && period.status !== "paid" && period.status !== "void";
};

/**
 * True for a subscription that was told to stop at the end of its period.
 * Stripe says so with the flag, or with the date alone.
 */
export function cancelsAtPeriodEnd(subscription: Stripe.Subscription): boolean {
  if (subscription.cancel_at_period_end) return true;
  const period = subscriptionPeriod(subscription);
  return !!subscription.cancel_at && !!period && subscription.cancel_at <= period.end;
}

interface CancellationOutlook {
  when: "now" | "period_end";
  /** US cents still unpaid on this plan; null when nothing is, or it is not a dollar amount. */
  unpaidCents: number | null;
}

/** What cancelling would do, for the customer to read first. Throws when Stripe cannot say. */
export async function cancellationOutlook(subscriptionId: string): Promise<CancellationOutlook> {
  const stripe = await getUncachableStripeClient();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (!subscriptionIsBehind(subscription.status)) return { when: "period_end", unpaidCents: null };
  const bills = await invoicesOf(stripe, subscriptionId);
  const open = bills.filter((i) => i.status === "open").map((i) => ({ id: i.id, amountCents: remaining(i), currency: i.currency }));
  return { when: currentPeriodIsUnpaid(bills) ? "now" : "period_end", unpaidCents: usdTotal(open) || null };
}

/**
 * The customer cancelled while behind on payment: end the plan now. Answers
 * null, changing nothing, when the period they are in was paid for.
 *
 * Throws when Stripe or our database fails. Every step can be repeated, and
 * Stripe's own deletion event finishes a run that stopped after the
 * cancellation.
 */
export async function endUnpaidPlanNow(organizationId: number, subscription: Stripe.Subscription): Promise<WriteOffResult | null> {
  const stripe = await getUncachableStripeClient();
  const bills = await invoicesOf(stripe, subscription.id);
  if (!currentPeriodIsUnpaid(bills)) return null;
  await cancelSubscriptionNow(stripe, subscription.id);
  await withTransaction((tx) =>
    recordBillsOfEndedPlan(tx, {
      organizationId,
      subscriptionId: subscription.id,
      unpaidInvoiceIds: bills.filter((i) => i.status === "open").map((i) => i.id),
    }),
  );
  // The same code Stripe's deletion event runs, so whichever is first, it is recorded once.
  const { WebhookHandlers } = await import("../webhookHandlers");
  await WebhookHandlers.processSubscriptionCancelled({ ...subscription, status: "canceled" });
  return writeOffUnpaidBills(organizationId, subscription.id);
}

async function writeOffRow(executor: Pick<typeof db, "select">, organizationId: number, subscriptionId: string): Promise<DunningEvent | undefined> {
  const [row] = await executor
    .select()
    .from(dunningEvents)
    .where(
      and(
        eq(dunningEvents.organizationId, organizationId),
        eq(dunningEvents.stripeSubscriptionId, subscriptionId),
        eq(dunningEvents.eventType, PLAN_END_WRITE_OFF_EVENT),
      ),
    )
    .limit(1);
  return row;
}

const factsOf = (row: DunningEvent): WriteOffFacts => row.metadata as WriteOffFacts;

/**
 * Leave the write-off to do, in the transaction that ends the plan. One row
 * per subscription: a second caller only adds bills the first did not know of.
 */
export async function recordBillsOfEndedPlan(
  tx: Pick<typeof db, "select" | "insert" | "update">,
  ended: { organizationId: number; subscriptionId: string; endedAt?: Date; unpaidInvoiceIds?: string[] },
): Promise<void> {
  const { organizationId, subscriptionId, unpaidInvoiceIds: unpaid = [] } = ended;
  // Two callers at once (the customer's click and Stripe's event) take turns.
  await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for("update");
  await closeOpenDunningEvents(tx, organizationId, "subscription_cancelled", subscriptionId);
  const now = clock.now();
  const existing = await writeOffRow(tx, organizationId, subscriptionId);
  if (!existing) {
    const facts: WriteOffFacts = { endedAt: (ended.endedAt ?? now).toISOString(), unpaidInvoiceIds: unpaid };
    await tx.insert(dunningEvents).values({
      organizationId,
      stripeSubscriptionId: subscriptionId,
      eventType: PLAN_END_WRITE_OFF_EVENT,
      status: WRITE_OFF_PENDING,
      dunningStage: "cancelled",
      notificationsSent: [],
      metadata: facts,
      createdAt: now,
      updatedAt: now,
    });
    return;
  }
  const facts = factsOf(existing);
  const added = unpaid.filter((id) => !facts.unpaidInvoiceIds.includes(id));
  if (added.length === 0) return;
  await tx
    .update(dunningEvents)
    .set({
      status: WRITE_OFF_PENDING,
      resolvedAt: null,
      resolutionType: null,
      metadata: { ...facts, unpaidInvoiceIds: [...facts.unpaidInvoiceIds, ...added] },
      updatedAt: now,
    })
    .where(and(eq(dunningEvents.id, existing.id), eq(dunningEvents.organizationId, organizationId)));
}

/**
 * Write one open invoice off. Answers the invoice as it is afterwards, which
 * is "paid" when the card cleared first.
 */
async function writeOffInvoice(stripe: Stripe, bill: Stripe.Invoice, attempt: number): Promise<Stripe.Invoice> {
  try {
    if (bill.auto_advance !== false) {
      await stripe.invoices.update(bill.id, { auto_advance: false }, { idempotencyKey: `plan_end_stop_collecting:${bill.id}:${attempt}` });
    }
    const written = await stripe.invoices.markUncollectible(bill.id, {}, { idempotencyKey: `plan_end_write_off:${bill.id}:${attempt}` });
    if (written.status !== "uncollectible") throw new Error(`status is ${written.status} after the write-off`);
    return written;
  } catch (err) {
    const now = await stripe.invoices.retrieve(bill.id);
    if (now.status !== "open") return now;
    throw err;
  }
}

/**
 * Write off what is unpaid on a subscription that has ended, and stop its
 * automatic collection. Safe to repeat and to run twice at once. Never throws:
 * the plan has already ended, and what Stripe did not confirm is tried again
 * by the dunning sweep.
 */
export async function writeOffUnpaidBills(organizationId: number, subscriptionId: string): Promise<WriteOffResult> {
  const unsettled: WriteOffResult = { settled: false, writtenOffCents: null, collectedCents: null };
  try {
    const row = await writeOffRow(db, organizationId, subscriptionId);
    if (!row) return NOTHING;
    const facts = factsOf(row);
    if (row.status !== WRITE_OFF_PENDING) {
      return { settled: true, writtenOffCents: usdTotal(facts.writtenOff ?? []), collectedCents: usdTotal(facts.collected ?? []) };
    }

    const stripe = await getUncachableStripeClient();
    const subscription = await stripe.subscriptions.retrieve(subscriptionId).catch((err: unknown) => {
      if (isResourceMissing(err)) return null;
      throw err;
    });
    if (subscription && !TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status)) {
      logger.info(`[plan-end] ${subscriptionId} of org ${organizationId} is still ${subscription.status} at Stripe — its bills are not written off yet`);
      return unsettled;
    }
    const endedAtSec = subscription?.ended_at ?? Math.floor(Date.parse(facts.endedAt) / 1000);
    const known = new Set(facts.unpaidInvoiceIds);
    const attempt = row.retryCount ?? 0;

    const bills = await invoicesOf(stripe, subscriptionId);
    const writtenOff: Bill[] = [];
    const collected: Bill[] = [];
    let failure: unknown = null;
    for (const bill of bills) {
      try {
        const wasUnpaid = bill.status === "open" || known.has(bill.id);
        const now = bill.status === "open" ? await writeOffInvoice(stripe, bill, attempt) : bill;
        const { marked_uncollectible_at: markedAt, paid_at: paidAt } = now.status_transitions ?? {};
        if (now.status === "uncollectible" && (wasUnpaid || (markedAt ?? 0) >= endedAtSec)) {
          writtenOff.push({ id: now.id, amountCents: remaining(now), currency: now.currency });
        } else if (now.status === "paid" && now.amount_paid > 0 && (wasUnpaid || (isPeriodBill(now) && (paidAt ?? 0) > endedAtSec))) {
          collected.push({ id: now.id, amountCents: now.amount_paid, currency: now.currency });
        }
      } catch (err) {
        failure = err;
      }
    }
    if (writtenOff.length + collected.length + known.size > 0) {
      // A bill Stripe had only drafted would otherwise be finalised and charged.
      for (const draft of bills.filter((i) => i.status === "draft" && i.auto_advance !== false)) {
        await stripe.invoices.update(draft.id, { auto_advance: false }, { idempotencyKey: `plan_end_stop_collecting:${draft.id}:${attempt}` });
      }
    }
    for (const bill of collected) await raisePaidAfterPlanEnded(organizationId, subscriptionId, bill);
    if (failure) throw failure;

    if (!(await settleRow(row, { ...facts, writtenOff, collected }))) return unsettled;
    const fresh = writtenOff.filter((b) => !facts.writtenOff?.some((w) => w.id === b.id));
    if (fresh.length > 0) {
      logger.info(`[plan-end] org ${organizationId}: wrote off ${fresh.map((b) => b.id).join(", ")} of ${subscriptionId}`);
      await logActivity({
        orgId: organizationId,
        job: "dunning",
        action: "bill_written_off",
        summary: `Unpaid plan bill of ${money(fresh)} written off: the plan ended before it was paid`,
        entityType: "organization",
        entityId: organizationId,
        metadata: { subscriptionId, invoices: fresh },
      });
    }
    return { settled: true, writtenOffCents: usdTotal(writtenOff), collectedCents: usdTotal(collected) };
  } catch (err) {
    logger.error(`[plan-end] the unpaid bills of ${subscriptionId} (org ${organizationId}) are not written off yet — trying again at the next sweep`, err instanceof Error ? err : undefined);
    await noteFailedAttempt(organizationId, subscriptionId);
    return unsettled;
  }
}

/**
 * Close the row, or drop it when nothing was unpaid. False when it changed
 * since it was read: another caller settled it, or added a bill.
 */
async function settleRow(row: DunningEvent, facts: WriteOffFacts): Promise<boolean> {
  const { writtenOff = [], collected = [] } = facts;
  const asRead = and(
    eq(dunningEvents.id, row.id),
    eq(dunningEvents.organizationId, row.organizationId),
    eq(dunningEvents.status, WRITE_OFF_PENDING),
    sql`${dunningEvents.metadata}->'unpaidInvoiceIds' = ${JSON.stringify(facts.unpaidInvoiceIds)}::jsonb`,
  );
  if (writtenOff.length + collected.length === 0 && facts.unpaidInvoiceIds.length === 0) {
    return (await db.delete(dunningEvents).where(asRead).returning({ id: dunningEvents.id })).length > 0;
  }
  const now = clock.now();
  const settled = await db
    .update(dunningEvents)
    .set({
      status: "resolved",
      resolvedAt: now,
      resolutionType: writtenOff.length > 0 ? "written_off" : "subscription_cancelled",
      stripeInvoiceId: (writtenOff[0] ?? collected[0])?.id ?? facts.unpaidInvoiceIds[0],
      amountDueCents: usdTotal(writtenOff),
      amountPaidCents: usdTotal(collected),
      metadata: facts,
      updatedAt: now,
    })
    .where(asRead)
    .returning({ id: dunningEvents.id });
  return settled.length > 0;
}

/** Counted, because Stripe answers a repeated idempotency key with its first answer, a failure included. */
async function noteFailedAttempt(organizationId: number, subscriptionId: string): Promise<void> {
  try {
    await db
      .update(dunningEvents)
      .set({ retryCount: sql`coalesce(${dunningEvents.retryCount}, 0) + 1`, updatedAt: clock.now() })
      .where(
        and(
          eq(dunningEvents.organizationId, organizationId),
          eq(dunningEvents.stripeSubscriptionId, subscriptionId),
          eq(dunningEvents.eventType, PLAN_END_WRITE_OFF_EVENT),
          eq(dunningEvents.status, WRITE_OFF_PENDING),
        ),
      );
  } catch (err) {
    logger.warn(`[plan-end] could not count the failed write-off of ${subscriptionId}`, err instanceof Error ? err : undefined);
  }
}

/** Write-offs Stripe has not confirmed yet, across every organization. */
export async function pendingWriteOffs(): Promise<Array<{ organizationId: number; subscriptionId: string }>> {
  const rows = await unscopedForPlatformOps("dunning sweep: write-offs of ended plans that Stripe has not confirmed")
    .select({ organizationId: dunningEvents.organizationId, subscriptionId: dunningEvents.stripeSubscriptionId })
    .from(dunningEvents)
    .where(and(eq(dunningEvents.eventType, PLAN_END_WRITE_OFF_EVENT), eq(dunningEvents.status, WRITE_OFF_PENDING)));
  return rows.flatMap((r) => (r.subscriptionId ? [{ organizationId: r.organizationId, subscriptionId: r.subscriptionId }] : []));
}

/**
 * An invoice was paid. When it is a bill of a plan that had already ended, the
 * customer paid and is on Free: tell the founder. Throws when it cannot, so
 * Stripe sends the event again.
 */
export async function notePaymentAfterPlanEnd(organizationId: number, invoice: Stripe.Invoice): Promise<void> {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId || !invoice.id || !(invoice.amount_paid > 0)) return;
  const row = await writeOffRow(db, organizationId, subscriptionId);
  if (!row) return;
  const facts = factsOf(row);
  const paidAt = invoice.status_transitions?.paid_at;
  const late =
    facts.unpaidInvoiceIds.includes(invoice.id) ||
    !!facts.writtenOff?.some((b) => b.id === invoice.id) ||
    (isPeriodBill(invoice) && !!paidAt && paidAt * 1000 > Date.parse(facts.endedAt));
  if (late) await raisePaidAfterPlanEnded(organizationId, subscriptionId, { id: invoice.id, amountCents: invoice.amount_paid, currency: invoice.currency });
}

/** One founder alert per invoice, ever: Stripe reports one payment in two events, and may repeat each. */
async function raisePaidAfterPlanEnded(organizationId: number, subscriptionId: string, bill: Bill): Promise<void> {
  // After a guarantee refund the payment is given back on its own, and that alert says how it went.
  const { storage } = await import("../storage");
  const { noticeChargeAfterGuaranteeRefund } = await import("./refunds/openCorrections");
  const customer = await storage.getOrganization(organizationId);
  if (customer && (await noticeChargeAfterGuaranteeRefund(customer, subscriptionId))) return;
  await withTransaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`paid_after_plan_ended:${bill.id}`}))`);
    const [told] = await tx
      .select({ id: systemAlerts.id })
      .from(systemAlerts)
      .where(and(isNull(systemAlerts.organizationId), eq(systemAlerts.type, "paid_after_plan_ended"), sql`${systemAlerts.metadata}->>'invoiceId' = ${bill.id}`))
      .limit(1);
    if (told) return;
    const [org] = await tx.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, organizationId));
    await tx.insert(systemAlerts).values({
      organizationId: null, // for the founder only
      type: "paid_after_plan_ended",
      severity: "critical",
      title: `Paid for a plan that had ended: ${org?.name ?? `#${organizationId}`}`,
      message:
        `${money([bill])} was collected on invoice ${bill.id} from organization #${organizationId}, but the plan it was for (${subscriptionId}) had already ended. ` +
        `The payment did not bring the plan back, and nothing was refunded. Decide in Stripe whether to refund it, or agree with the customer to start the plan again.`,
      metadata: { organizationId, subscriptionId, invoiceId: bill.id, amountCents: bill.amountCents, currency: bill.currency },
    });
  });
}
