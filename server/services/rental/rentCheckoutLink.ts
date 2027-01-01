/**
 * One card page at a time for a lease's rent.
 *
 * "Get link" used to make a new page for the whole balance on every click and
 * forget the one before, so two tenants on one lease could each pay all of it.
 * The lease now names the page that is open (`rental_leases.
 * rent_checkout_session_id`). Before another is made the open one is used again
 * when it asks for the same amount, or closed; when it has just been paid, that
 * payment is recorded and no page is made. Recording a payment, voiding a
 * charge or waiving a late fee closes it, because Stripe cannot check the
 * amount again when the tenant pays.
 *
 * Every call here is on the landlord's own Stripe account.
 */
import type Stripe from "stripe";
import { and, eq, isNull } from "drizzle-orm";
import { rentalLeases } from "@shared/schema";
import { formatCents } from "@shared/finance/cents";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { isResourceMissing } from "../borrower/cardCheckoutGuard";
import {
  customerMoneyReadOptions,
  defaultCustomerMoneyRoutingDeps,
  prepareCustomerMoneyCall,
  type ConnectedProcessor,
} from "../customerMoneyRouting";
import { loadOpenRentCharges, postRentCheckoutPayment, totalOutstandingCents } from "./rentCollection";
import { loadTenantShare } from "./tenantShare";

/** A card page that was not made, and the sentence that says why. */
export class RentCheckoutRefused extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly reason:
      | "nothing_owed"
      | "amount_exceeds_outstanding"
      | "tenant_share_paid"
      | "tenant_share_unknown"
      | "payment_just_received"
      | "busy",
    message: string,
    readonly outstandingCents?: number,
  ) {
    super(message);
    this.name = "RentCheckoutRefused";
  }
}

type Client = { checkout: { sessions: Pick<Stripe.Checkout.SessionsResource, "create" | "retrieve" | "expire"> } };

const ownLease = (organizationId: number, leaseId: string) =>
  and(eq(rentalLeases.id, leaseId), eq(rentalLeases.organizationId, organizationId));

async function openPageOf(organizationId: number, leaseId: string): Promise<string | null> {
  const [row] = await db
    .select({ held: rentalLeases.rentCheckoutSessionId })
    .from(rentalLeases)
    .where(ownLease(organizationId, leaseId));
  return row?.held ?? null;
}

/** Name `to` as the open page, only while the lease still names `from`. */
async function moveSlot(organizationId: number, leaseId: string, from: string | null, to: string | null): Promise<boolean> {
  const moved = await db
    .update(rentalLeases)
    .set({ rentCheckoutSessionId: to })
    .where(and(ownLease(organizationId, leaseId), from === null ? isNull(rentalLeases.rentCheckoutSessionId) : eq(rentalLeases.rentCheckoutSessionId, from)))
    .returning({ id: rentalLeases.id });
  return moved.length > 0;
}

/** Close a page. Answers with the page as it ended up: it may have been paid first. Null when there is no such page. */
async function closePage(stripe: Client, sessionId: string, processor: ConnectedProcessor): Promise<Stripe.Checkout.Session | null> {
  const options = customerMoneyReadOptions(processor, "rent.card.checkout.expire");
  try {
    return await stripe.checkout.sessions.expire(sessionId, undefined, options);
  } catch (err) {
    if (isResourceMissing(err)) return null;
    const session = await stripe.checkout.sessions.retrieve(sessionId, undefined, options);
    if (session.status === "open") throw err;
    return session;
  }
}

/**
 * What the lease owes and what a card page would ask for. Throws
 * `RentCheckoutRefused` when it can ask for nothing.
 *
 * With no amount named, a page asks for the tenant's own part of the balance
 * and never the housing authority's (tenantShare.ts). The landlord may name any
 * amount up to the balance.
 */
export async function rentToCollect(
  organizationId: number,
  leaseId: string,
  askedCents?: number,
): Promise<{ amountCents: number; outstandingCents: number }> {
  const outstandingCents = totalOutstandingCents(await loadOpenRentCharges(organizationId, leaseId));
  if (outstandingCents <= 0) {
    throw new RentCheckoutRefused(400, "nothing_owed", "Nothing is owed on this lease — there is no rent to collect.");
  }
  if (askedCents !== undefined) {
    if (askedCents > outstandingCents) {
      throw new RentCheckoutRefused(400, "amount_exceeds_outstanding", "That amount is more than the lease currently owes.", outstandingCents);
    }
    return { amountCents: askedCents, outstandingCents };
  }
  const share = await loadTenantShare(organizationId, leaseId);
  if (share.tenantCents <= 0) {
    if (share.unassignedCents > 0) {
      throw new RentCheckoutRefused(
        400,
        "tenant_share_unknown",
        "Part of this rent is paid by a housing authority, but the tenant's share of what is owed isn't recorded. Enter the amount to ask the tenant for.",
        outstandingCents,
      );
    }
    throw new RentCheckoutRefused(
      400,
      "tenant_share_paid",
      `The tenant's own share is paid. The ${formatCents(outstandingCents)} still owed is the housing authority's. To ask the tenant for some of it anyway, enter the amount.`,
      outstandingCents,
    );
  }
  return { amountCents: Math.min(share.tenantCents, outstandingCents), outstandingCents };
}

const TRIES = 4;
/** A page lasts a day at Stripe. One with less than this left is replaced, so the tenant has time to pay. */
const REUSE_WITH_LEFT_MS = 12 * 60 * 60 * 1000;

/** Open the lease's card page, or hand back the one already open for the same amount. */
export async function openRentCheckout(p: {
  stripe: Client;
  processor: ConnectedProcessor;
  organizationId: number;
  leaseId: string;
  /** Part of the balance, when the landlord asked for part. */
  askedCents?: number;
  params: (amountCents: number) => Stripe.Checkout.SessionCreateParams;
}): Promise<{ url: string | null; sessionId: string; amountCents: number; outstandingCents: number; reused: boolean }> {
  const { stripe, processor, organizationId, leaseId } = p;

  const amounts = () => rentToCollect(organizationId, leaseId, p.askedCents);

  const stopIfJustPaid = async (session: Stripe.Checkout.Session | null) => {
    if (session?.payment_status !== "paid") return;
    const posted = await postRentCheckoutPayment({ organizationId, leaseId, stripeSession: session, source: "operator_verify" });
    if (posted.outcome !== "posted") return;
    throw new RentCheckoutRefused(
      409,
      "payment_just_received",
      `A card payment of ${formatCents(posted.amountCents)} for this lease has just come in and is recorded. No new link was made.`,
    );
  };

  for (let i = 0; i < TRIES; i++) {
    const held = await openPageOf(organizationId, leaseId);
    let owed: Awaited<ReturnType<typeof rentToCollect>>;
    if (held) {
      let session: Stripe.Checkout.Session | null = null;
      try {
        session = await stripe.checkout.sessions.retrieve(held, undefined, customerMoneyReadOptions(processor, "rent.card.checkout.retrieve"));
      } catch (err) {
        // Made on a Stripe account the landlord has since replaced.
        if (!isResourceMissing(err)) throw err;
      }
      await stopIfJustPaid(session);
      owed = await amounts();
      if (session?.status === "open") {
        const hasTime = session.expires_at * 1000 - clock.nowMs() > REUSE_WITH_LEFT_MS;
        if (session.amount_total === owed.amountCents && session.url && hasTime) {
          return { ...owed, url: session.url, sessionId: held, reused: true };
        }
        await stopIfJustPaid(await closePage(stripe, held, processor));
      }
    } else {
      owed = await amounts();
    }

    const { params, options } = prepareCustomerMoneyCall("rent.card.checkout.session", p.params(owed.amountCents), processor);
    const made = await stripe.checkout.sessions.create(params, options);
    if (!(await moveSlot(organizationId, leaseId, held, made.id))) {
      // Another click named its page first. This one has never been shown.
      await closePage(stripe, made.id, processor);
      continue;
    }
    // A payment recorded while the page was being made changes what is owed.
    try {
      if ((await amounts()).amountCents === owed.amountCents) {
        return { ...owed, url: made.url, sessionId: made.id, reused: false };
      }
    } catch (err) {
      await closePage(stripe, made.id, processor);
      await moveSlot(organizationId, leaseId, made.id, null);
      throw err;
    }
  }
  throw new RentCheckoutRefused(409, "busy", "This lease is being changed right now, so no link was made. Try again in a moment.");
}

/**
 * The lease owes less than it did, so close the page that asks for the old
 * amount. Runs after the ledger is saved and never throws. When Stripe cannot
 * be asked the lease keeps naming the page, so the next "Get link" closes it.
 *
 * `paidSessionId`: the page this payment came from. It is finished, not closed.
 */
export async function withdrawRentCheckout(organizationId: number, leaseId: string, paidSessionId?: string): Promise<void> {
  try {
    const held = await openPageOf(organizationId, leaseId);
    if (!held) return;
    if (held !== paidSessionId) {
      if (defaultCustomerMoneyRoutingDeps.isSimulated()) return;
      const accountId = await defaultCustomerMoneyRoutingDeps.getConnectedAccountId(organizationId);
      if (!accountId) return;
      const { getUncachableStripeClient } = await import("../../stripeClient");
      const ended = await closePage(await getUncachableStripeClient(), held, { accountId });
      // Paid just before it closed: the webhook records it, and clears this.
      if (ended?.payment_status === "paid") return;
    }
    await moveSlot(organizationId, leaseId, held, null);
  } catch (err) {
    logger.warn("[rentCheckoutLink] could not close a lease's card page", {
      metadata: { organizationId, leaseId, error: err instanceof Error ? err.message : String(err) },
    });
  }
}
