/**
 * How a Stripe subscription becomes the plan and status we store.
 *
 * Two writers put these on `organizations`: the subscription webhook and
 * support's billing re-sync. They each had their own reading. The re-sync
 * stored the price's `lookup_key` (e.g. "acreos_pro_monthly") as the plan,
 * which no plan table knows, so `limitsTierFor` folded it to "free": the
 * remedy for a billing problem took a paying customer's plan away. One
 * reading, used by both.
 */
import type Stripe from "stripe";
import { tierForStripePriceId } from "@shared/billing/tier-pricing";

/** Stripe's status → the spelling `organizations.subscription_status` holds. */
const STORED_STATUS: Record<string, string> = {
  active: "active",
  past_due: "past_due",
  unpaid: "unpaid",
  trialing: "trialing",
  canceled: "cancelled",
  incomplete: "incomplete",
  incomplete_expired: "expired",
  paused: "paused",
};

export function storedSubscriptionStatus(stripeStatus: string): string {
  return STORED_STATUS[stripeStatus] || stripeStatus;
}

export interface PriceTier {
  /** Null when neither the product nor the price-ID mapping names a plan. */
  tier: string | null;
  source: "product_metadata" | "price_id" | "none";
}

/**
 * The plan a price buys: `product.metadata.tier` first, then the
 * STRIPE_PRICE_* mapping checkout uses (roadmap W1.2). Callers leave the
 * stored plan alone on a null tier.
 */
export async function tierForStripePrice(stripe: Stripe, priceId: string): Promise<PriceTier> {
  const price = await stripe.prices.retrieve(priceId, { expand: ["product"] });
  const fromProduct = (price.product as Stripe.Product | undefined)?.metadata?.tier;
  if (fromProduct) return { tier: fromProduct, source: "product_metadata" };
  const mapped = tierForStripePriceId(priceId);
  return mapped ? { tier: mapped, source: "price_id" } : { tier: null, source: "none" };
}

/** An attempt that never became a plan, or one that is over. */
const NOT_RUNNING = ["canceled", "incomplete_expired", "incomplete"];

export function subscriptionIsRunning(stripeStatus: string): boolean {
  return !NOT_RUNNING.includes(stripeStatus);
}

/** Running with nothing overdue. `past_due` and `unpaid` run, but are not this. */
export function subscriptionIsPaidUp(stripeStatus: string): boolean {
  return stripeStatus === "active" || stripeStatus === "trialing";
}

/** Running, with its last invoice unpaid. */
export function subscriptionIsBehind(stripeStatus: string | null | undefined): boolean {
  return stripeStatus === "past_due" || stripeStatus === "unpaid";
}

/**
 * The subscription a customer runs on, from Stripe's newest-first list. An
 * unfinished second checkout must not stand in for the plan already running
 * (the webhook has the same rule, risk-money audit M1).
 */
export function runningSubscription<T extends { status: string }>(newestFirst: readonly T[]): T | undefined {
  return newestFirst.find((s) => subscriptionIsRunning(s.status)) ?? newestFirst[0];
}
