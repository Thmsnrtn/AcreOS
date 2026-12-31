/**
 * The Stripe steps that end or guard what an organization pays US, on the
 * platform account. Shared by the erasure, the guarantee refund, dunning and
 * the plan checkout, so "is it really cancelled" has one answer.
 */
import type Stripe from "stripe";

/**
 * The statuses that can never bill again. Everything else, including a status
 * Stripe adds later, is treated as able to bill.
 */
export const TERMINAL_SUBSCRIPTION_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

/** Stripe's definite "there is no such object". A timeout or a refusal is not one. */
export const isResourceMissing = (err: unknown): boolean => (err as { code?: string } | null)?.code === "resource_missing";

/** Every page of a Stripe list. A truncated read would leave a live object behind. */
export async function readAll<T extends { id: string }>(
  page: (after: { starting_after?: string }) => Promise<{ data: T[]; has_more: boolean }>,
): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const res = await page(out.length ? { starting_after: out[out.length - 1].id } : {});
    out.push(...res.data);
    if (!res.has_more || res.data.length === 0) return out;
  }
}

export interface CancelsSubscriptions {
  subscriptions: { cancel(id: string, params?: Stripe.SubscriptionCancelParams): Promise<{ status?: string }> };
}

/**
 * Cancel a subscription now. "already_ended" is Stripe's own "no such
 * subscription", which is what it answers for one already cancelled. Anything
 * else that is not a confirmed cancellation throws: after a timeout the
 * subscription may still bill.
 */
export async function cancelSubscriptionNow(
  stripe: CancelsSubscriptions,
  id: string,
  params?: Stripe.SubscriptionCancelParams,
): Promise<"cancelled" | "already_ended"> {
  try {
    const cancelled = params ? await stripe.subscriptions.cancel(id, params) : await stripe.subscriptions.cancel(id);
    if (!TERMINAL_SUBSCRIPTION_STATUSES.has(cancelled.status ?? "")) {
      throw new Error(`status is ${cancelled.status} after cancellation`);
    }
    return "cancelled";
  } catch (err) {
    if (isResourceMissing(err)) return "already_ended";
    throw err;
  }
}

/**
 * Expire one open checkout. Only an open session can be expired: one that
 * completed or expired in between is "settled". Throws when it is still open.
 */
export async function expireCheckout(
  stripe: Stripe,
  id: string,
  /** How to make the confirming read; the erasure names its own failures. */
  read: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): Promise<"expired" | "settled"> {
  try {
    const expired = await stripe.checkout.sessions.expire(id);
    if (expired.status !== "expired") throw new Error(`status is ${expired.status} after expiry`);
    return "expired";
  } catch (err) {
    const now = await read(() => stripe.checkout.sessions.retrieve(id));
    if (now.status === "open") throw err;
    return "settled";
  }
}

export async function openCheckouts(stripe: Stripe, customer: string): Promise<Stripe.Checkout.Session[]> {
  return readAll((after) => stripe.checkout.sessions.list({ customer, status: "open", limit: 100, ...after }));
}

/**
 * Leave the customer ONE plan checkout they can pay. Two open pages can both
 * be paid, and each opens a subscription that bills.
 *
 * Runs after `current` is created, not before: a double-click is folded onto
 * the same session, and expiring "everything open" first would kill the page
 * the first click just opened. Only OLDER sessions go, so of two created at
 * the same moment exactly one survives.
 */
export async function expireOlderPlanCheckouts(
  stripe: Stripe,
  customer: string,
  current: Pick<Stripe.Checkout.Session, "id" | "created">,
): Promise<void> {
  const older = (await openCheckouts(stripe, customer)).filter(
    (s) =>
      s.mode === "subscription" &&
      s.id !== current.id &&
      (s.created < current.created || (s.created === current.created && s.id < current.id)),
  );
  for (const s of older) await expireCheckout(stripe, s.id);
}

/**
 * Collect an invoice. One that was paid in the meantime is money received,
 * not a failed charge, though Stripe answers the attempt with an error. One
 * that was written off or voided is refused: Stripe would still charge the card for it.
 */
export async function payInvoice(stripe: Stripe, id: string): Promise<"paid_now" | "already_paid"> {
  const { status } = await stripe.invoices.retrieve(id);
  if (status === "paid") return "already_paid";
  if (status === "uncollectible" || status === "void") {
    throw new Error("This bill was written off or cancelled, so the card was not tried.");
  }
  try {
    await stripe.invoices.pay(id);
    return "paid_now";
  } catch (err) {
    const invoice = await stripe.invoices.retrieve(id).catch(() => null);
    if (invoice?.status === "paid") return "already_paid";
    throw err;
  }
}
