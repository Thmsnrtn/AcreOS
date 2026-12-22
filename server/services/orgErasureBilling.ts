/**
 * Ending an organization's AcreOS billing before it is erased (founder ruling
 * 17, 2026-12-21): "Erasing an organization cancels its Stripe subscription as
 * the first step; if the cancellation fails, the erasure FAILS CLOSED. An
 * erased org must never be billed again."
 *
 * Everything here is on the PLATFORM Stripe account and concerns what the
 * organization pays AcreOS. No call carries a `stripeAccount`, so a customer's
 * own connected account (their borrowers' and tenants' money) is never touched.
 *
 * What is read is Stripe's live state for the org's stored customer, never the
 * org row's single `stripe_subscription_id` alone: that column names at most
 * one subscription and can be stale.
 *
 * Every step is idempotent, so a run that stopped part-way is simply run again.
 *
 * Deliberately NOT done, because each is the founder's call: no refund, no
 * proration credit, no voided invoice (automatic collection is switched off,
 * the debt is not forgiven), and the Stripe customer record is kept.
 */
import type Stripe from "stripe";
import { and, eq, ne } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { db } from "../db";
import { getUncachableStripeClient, invoiceSubscriptionId } from "../stripeClient";
import { logger } from "../utils/logger";

/**
 * Stamped on every cancellation an erasure makes, and read by the
 * `customer.subscription.deleted` webhook: the org is being erased, so that
 * event must not write new rows into it or email its owner that their data is
 * preserved.
 */
export const ORG_ERASURE_CANCELLATION_COMMENT = "acreos:org_erasure";

/**
 * The statuses that can never bill again. Everything else, including a status
 * Stripe adds later, is treated as able to bill.
 */
const TERMINAL_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);
const LIVE_SCHEDULE_STATUSES: ReadonlySet<string> = new Set(["active", "not_started"]);

export interface OrgBillingRef {
  orgId: number;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
}

export type OrgErasureBillingReason =
  /** STRIPE_SECRET_KEY is missing, so nothing could be checked. */
  | "STRIPE_NOT_CONFIGURED"
  /** Stripe did not answer, or answered something that is not a clean read. */
  | "STRIPE_UNREADABLE"
  /** Another organization is billed through the same Stripe customer. */
  | "STRIPE_CUSTOMER_SHARED"
  /** Stripe refused a cancellation, or something is still live afterwards. */
  | "BILLING_NOT_ENDED";

/** What an erasure ended on Stripe. Ids and amounts only. */
export interface EndedBilling {
  customerId: string | null;
  subscriptionsCancelled: string[];
  schedulesCancelled: string[];
  checkoutSessionsExpired: string[];
  /** Pending charges removed so they cannot be collected later. */
  pendingChargesRemoved: Array<{ id: string; amountCents: number; currency: string }>;
  /** Unpaid invoices whose automatic collection was switched off (not voided). */
  invoiceCollectionStopped: Array<{ id: string; amountDueCents: number; currency: string }>;
}

/** The erasure cannot start: the org's billing could not be shown to have ended. */
export class OrgErasureBillingError extends Error {
  public readonly code = "ORG_ERASURE_BILLING_NOT_ENDED";
  /** Set when this stopped a run whose rows were already swept (a checkout finished mid-erasure). */
  public dataAlreadyDeleted = false;
  constructor(
    public readonly organizationId: number,
    public readonly reason: OrgErasureBillingReason,
    /** The step that stopped, and the Stripe object it stopped on. */
    public readonly step: string,
    public readonly stripeObjectId: string | null,
    /** Stripe's own words, for the log and the audit row; never the response body. */
    public readonly stripeMessage: string,
    /** What had already been ended when it stopped. */
    public readonly endedSoFar: EndedBilling,
  ) {
    super(`org ${organizationId}: billing not ended (${reason}) at ${step}${stripeObjectId ? ` ${stripeObjectId}` : ""}: ${stripeMessage}`);
    this.name = "OrgErasureBillingError";
  }
}

const REFUSAL_COPY: Record<OrgErasureBillingReason, string> = {
  STRIPE_NOT_CONFIGURED:
    "This organization has a Stripe billing account, but Stripe is not configured on this server, so its subscription can't be cancelled. The organization was not erased and none of its data was deleted.",
  STRIPE_UNREADABLE:
    "Stripe could not be read, so there is no proof this organization's subscription has ended. The organization was not erased and none of its data was deleted. Try again when Stripe is reachable.",
  STRIPE_CUSTOMER_SHARED:
    "This organization shares its Stripe customer with another organization, so cancelling here could end the wrong subscription. Give each organization its own Stripe customer, then run the erasure again. The organization was not erased and none of its data was deleted.",
  BILLING_NOT_ENDED:
    "This organization's billing could not be fully ended in Stripe. The organization was not erased and none of its data was deleted. Anything already cancelled stays cancelled; it is safe to run the erasure again.",
};

export function orgErasureBillingRefusalCopy(err: OrgErasureBillingError): string {
  if (err.dataAlreadyDeleted) {
    return "A new subscription was started while this organization was being erased, and it could not be cancelled. The organization's data was already deleted, but its record was kept so the subscription is not lost. Run the erasure again to finish.";
  }
  return REFUSAL_COPY[err.reason];
}

export function orgErasureBillingRefusalDetails(err: OrgErasureBillingError) {
  return {
    code: err.code,
    reason: err.reason,
    organizationId: err.organizationId,
    step: err.step,
    stripeObjectId: err.stripeObjectId,
    dataAlreadyDeleted: err.dataAlreadyDeleted,
    endedSoFar: err.endedSoFar,
  };
}

/** Two rounds of the same erasure, as one record. */
export function mergeEndedBilling(first: EndedBilling | null, second: EndedBilling | null): EndedBilling | null {
  if (!first || !second) return second ?? first;
  return {
    customerId: second.customerId ?? first.customerId,
    subscriptionsCancelled: [...first.subscriptionsCancelled, ...second.subscriptionsCancelled],
    schedulesCancelled: [...first.schedulesCancelled, ...second.schedulesCancelled],
    checkoutSessionsExpired: [...first.checkoutSessionsExpired, ...second.checkoutSessionsExpired],
    pendingChargesRemoved: [...first.pendingChargesRemoved, ...second.pendingChargesRemoved],
    invoiceCollectionStopped: [...first.invoiceCollectionStopped, ...second.invoiceCollectionStopped],
  };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isResourceMissing = (err: unknown): boolean => (err as { code?: string } | null)?.code === "resource_missing";
const idOf = (ref: string | { id: string } | null | undefined): string | null =>
  typeof ref === "string" ? ref : (ref?.id ?? null);

/** Every page of a Stripe list. A truncated read would leave a live object behind. */
async function readAll<T extends { id: string }>(
  page: (after: { starting_after?: string }) => Promise<{ data: T[]; has_more: boolean }>,
): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const res = await page(out.length ? { starting_after: out[out.length - 1].id } : {});
    out.push(...res.data);
    if (!res.has_more || res.data.length === 0) return out;
  }
}

const nothingEnded = (customerId: string | null): EndedBilling => ({
  customerId,
  subscriptionsCancelled: [],
  schedulesCancelled: [],
  checkoutSessionsExpired: [],
  pendingChargesRemoved: [],
  invoiceCollectionStopped: [],
});

/** One erasure's conversation with Stripe: the client, and what it has ended so far. */
class OrgBilling {
  readonly ended: EndedBilling;
  private constructor(
    private readonly ref: OrgBillingRef,
    private readonly stripe: Stripe,
  ) {
    this.ended = nothingEnded(ref.stripeCustomerId);
  }

  static async open(ref: OrgBillingRef): Promise<OrgBilling> {
    try {
      return new OrgBilling(ref, await getUncachableStripeClient());
    } catch (err) {
      throw new OrgErasureBillingError(ref.orgId, "STRIPE_NOT_CONFIGURED", "open Stripe", null, errorText(err), nothingEnded(ref.stripeCustomerId));
    }
  }

  stop(reason: OrgErasureBillingReason, step: string, objectId: string | null, message: string): OrgErasureBillingError {
    return new OrgErasureBillingError(this.ref.orgId, reason, step, objectId, message, this.ended);
  }

  private async read<T>(step: string, objectId: string | null, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.stop("STRIPE_UNREADABLE", step, objectId, errorText(err));
    }
  }

  /**
   * The customer to read lists for, or null when there is none to read.
   * "No such customer" is NOT "nothing to cancel": it is also what a server
   * holding the wrong Stripe key is told. A customer Stripe reports as DELETED
   * is an answer: deleting one cancels its subscriptions. An org row that
   * names a subscription but no customer: the subscription says whose it is.
   */
  async readableCustomer(): Promise<string | null> {
    const id = this.ref.stripeCustomerId ?? idOf((await this.storedSubscription())?.customer);
    if (!id) return null;
    this.ended.customerId = id;
    const customer = await this.read("read customer", id, () => this.stripe.customers.retrieve(id));
    return customer.deleted ? null : id;
  }

  /** The subscription the org row names, or null when Stripe has no such subscription. */
  private async storedSubscription(): Promise<Stripe.Subscription | null> {
    const id = this.ref.stripeSubscriptionId;
    if (!id) return null;
    try {
      return await this.stripe.subscriptions.retrieve(id);
    } catch (err) {
      if (isResourceMissing(err)) return null;
      throw this.stop("STRIPE_UNREADABLE", "read subscription", id, errorText(err));
    }
  }

  /** Every subscription that can still bill the org: the customer's, plus the one the org row names. */
  async liveSubscriptions(customer: string | null): Promise<Stripe.Subscription[]> {
    const found = customer
      ? await this.read("list subscriptions", customer, () =>
          readAll((after) => this.stripe.subscriptions.list({ customer, status: "all", limit: 100, ...after })),
        )
      : [];
    if (!found.some((s) => s.id === this.ref.stripeSubscriptionId)) {
      const stored = await this.storedSubscription();
      if (stored) found.push(stored);
    }
    return found.filter((s) => !TERMINAL_SUBSCRIPTION_STATUSES.has(s.status));
  }

  async liveSchedules(customer: string | null): Promise<Stripe.SubscriptionSchedule[]> {
    if (!customer) return [];
    const all = await this.read("list subscription schedules", customer, () =>
      readAll((after) => this.stripe.subscriptionSchedules.list({ customer, limit: 100, ...after })),
    );
    return all.filter((s) => LIVE_SCHEDULE_STATUSES.has(s.status));
  }

  private async openCheckouts(customer: string): Promise<Stripe.Checkout.Session[]> {
    return this.read("list checkout sessions", customer, () =>
      readAll((after) => this.stripe.checkout.sessions.list({ customer, status: "open", limit: 100, ...after })),
    );
  }

  /**
   * Two orgs on one Stripe customer cannot be told apart from Stripe's side, so
   * ending "the customer's" billing could end a paying organization's.
   */
  private async refuseIfShared(customerIds: string[]): Promise<void> {
    for (const customerId of new Set(customerIds)) {
      const others = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.stripeCustomerId, customerId), ne(organizations.id, this.ref.orgId)));
      if (others.length > 0) {
        throw this.stop("STRIPE_CUSTOMER_SHARED", "check customer", customerId, `also the Stripe customer of organization(s) ${others.map((o) => `#${o.id}`).join(", ")}`);
      }
    }
  }

  /** End everything that could still charge the org. Resolves only when Stripe shows nothing live. */
  async end(): Promise<EndedBilling> {
    const customer = await this.readableCustomer();
    const before = await this.liveSubscriptions(customer);
    await this.refuseIfShared([
      ...(customer ? [customer] : []),
      ...before.map((s) => idOf(s.customer)).filter((c): c is string => c !== null),
    ]);

    // Checkouts first: one completed a second from now would open a new
    // subscription, and the subscription list is read again after this.
    if (customer) {
      for (const session of await this.openCheckouts(customer)) await this.expireCheckout(session.id);
    }
    for (const sub of await this.liveSubscriptions(customer)) await this.cancelSubscription(sub.id);
    for (const schedule of await this.liveSchedules(customer)) await this.cancelSchedule(schedule.id);
    if (customer) {
      await this.removePendingCharges(customer);
      await this.stopInvoiceCollection(customer);
    }

    // The proof is Stripe's state afterwards, not our requests' answers.
    const subsLeft = await this.liveSubscriptions(customer);
    if (subsLeft.length > 0) {
      throw this.stop("BILLING_NOT_ENDED", "confirm subscriptions ended", subsLeft[0].id, `still ${subsLeft[0].status} after cancellation`);
    }
    const schedulesLeft = await this.liveSchedules(customer);
    if (schedulesLeft.length > 0) {
      throw this.stop("BILLING_NOT_ENDED", "confirm schedules ended", schedulesLeft[0].id, `still ${schedulesLeft[0].status} after cancellation`);
    }
    return this.ended;
  }

  private async expireCheckout(id: string): Promise<void> {
    try {
      const expired = await this.stripe.checkout.sessions.expire(id);
      if (expired.status !== "expired") throw new Error(`status is ${expired.status} after expiry`);
      this.ended.checkoutSessionsExpired.push(id);
    } catch (err) {
      // Only an open session can be expired. One that completed or expired in
      // between is settled; what it opened is in the subscription list below.
      const now = await this.read("read checkout session", id, () => this.stripe.checkout.sessions.retrieve(id));
      if (now.status === "open") throw this.stop("BILLING_NOT_ENDED", "expire checkout session", id, errorText(err));
    }
  }

  private async cancelSubscription(id: string): Promise<void> {
    try {
      const cancelled = await this.stripe.subscriptions.cancel(id, {
        // Explicit: no final invoice, no proration credit. Money back is the founder's call.
        invoice_now: false,
        prorate: false,
        cancellation_details: { comment: ORG_ERASURE_CANCELLATION_COMMENT },
      });
      if (!TERMINAL_SUBSCRIPTION_STATUSES.has(cancelled.status)) throw new Error(`status is ${cancelled.status} after cancellation`);
      this.ended.subscriptionsCancelled.push(id);
    } catch (err) {
      // Stripe answers "no such subscription" for one already cancelled; the
      // confirming read at the end decides whether it really is.
      if (!isResourceMissing(err)) throw this.stop("BILLING_NOT_ENDED", "cancel subscription", id, errorText(err));
    }
  }

  private async cancelSchedule(id: string): Promise<void> {
    try {
      // Both default to TRUE on a schedule, unlike on a subscription.
      const cancelled = await this.stripe.subscriptionSchedules.cancel(id, { invoice_now: false, prorate: false });
      if (LIVE_SCHEDULE_STATUSES.has(cancelled.status)) throw new Error(`status is ${cancelled.status} after cancellation`);
      this.ended.schedulesCancelled.push(id);
    } catch (err) {
      if (!isResourceMissing(err)) throw this.stop("BILLING_NOT_ENDED", "cancel subscription schedule", id, errorText(err));
    }
  }

  /**
   * Stripe: pending invoice items "are still charged … unless manually
   * deleted" after a cancellation (a seat added mid-period leaves one). A
   * pending CREDIT charges no one and is evidence for a refund decision, so it
   * is left alone.
   */
  private async removePendingCharges(customer: string): Promise<void> {
    const pending = await this.read("list pending charges", customer, () =>
      readAll((after) => this.stripe.invoiceItems.list({ customer, pending: true, limit: 100, ...after })),
    );
    for (const item of pending.filter((i) => i.amount > 0)) {
      try {
        const removed = await this.stripe.invoiceItems.del(item.id);
        if (!removed.deleted) throw new Error("not reported as deleted");
        this.ended.pendingChargesRemoved.push({ id: item.id, amountCents: item.amount, currency: item.currency });
      } catch (err) {
        if (!isResourceMissing(err)) throw this.stop("BILLING_NOT_ENDED", "remove pending charge", item.id, errorText(err));
      }
    }
  }

  /**
   * Switch off automatic collection on every unpaid invoice (a paused
   * subscription leaves drafts; a failed renewal leaves an open one). The
   * invoice is not voided: writing the amount off is the founder's call.
   */
  private async stopInvoiceCollection(customer: string): Promise<void> {
    for (const status of ["draft", "open"] as const) {
      const invoices = await this.read(`list ${status} invoices`, customer, () =>
        readAll((after) => this.stripe.invoices.list({ customer, status, limit: 100, ...after })),
      );
      for (const invoice of invoices.filter((i) => i.auto_advance !== false)) {
        try {
          const stopped = await this.stripe.invoices.update(invoice.id, { auto_advance: false });
          if (stopped.auto_advance !== false) throw new Error("automatic collection is still on");
          this.ended.invoiceCollectionStopped.push({ id: invoice.id, amountDueCents: invoice.amount_due, currency: invoice.currency });
        } catch (err) {
          const sub = invoiceSubscriptionId(invoice);
          throw this.stop("BILLING_NOT_ENDED", "stop invoice collection", invoice.id, `${errorText(err)}${sub ? ` (subscription ${sub})` : ""}`);
        }
      }
    }
  }
}

/**
 * End all of an organization's AcreOS billing on Stripe, or throw
 * OrgErasureBillingError. An org with no Stripe customer and no subscription
 * needs no Stripe call at all, so it returns null even where Stripe is not
 * configured.
 */
export async function endOrgBilling(ref: OrgBillingRef): Promise<EndedBilling | null> {
  if (!ref.stripeCustomerId && !ref.stripeSubscriptionId) return null;
  const billing = await OrgBilling.open(ref);
  const ended = await billing.end();
  logger.info(`[org-erasure-billing] org ${ref.orgId}: Stripe billing ended`, { metadata: { ...ended } });
  return ended;
}

/**
 * Read-only: the subscriptions and schedules that can still bill this org.
 * Throws OrgErasureBillingError when Stripe cannot say.
 */
export async function liveOrgBilling(ref: OrgBillingRef): Promise<string[]> {
  if (!ref.stripeCustomerId && !ref.stripeSubscriptionId) return [];
  const billing = await OrgBilling.open(ref);
  const customer = await billing.readableCustomer();
  const subs = await billing.liveSubscriptions(customer);
  const schedules = await billing.liveSchedules(customer);
  return [...subs.map((s) => s.id), ...schedules.map((s) => s.id)];
}
