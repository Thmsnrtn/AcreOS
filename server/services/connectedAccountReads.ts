/**
 * Reading back something that has ALREADY happened on a lender's or landlord's
 * own Stripe account: a payment, a refund, a dispute.
 *
 * `resolveOrgCardProcessor` answers a different question, whether a NEW charge
 * may be made, and refuses with "No card was charged" when it may not. An
 * account that is restricted, or was disconnected after the payment, can still
 * be read, and the payment is on it either way.
 *
 * Reads only. Nothing here may create a charge, a session or a link: some of
 * these accounts are no longer connected.
 */
import type Stripe from "stripe";
import { storage } from "../storage";
import { isCategorySimulated } from "../utils/simulationMode";
import { isResourceMissing } from "./borrower/cardCheckoutGuard";
import { customerMoneyReadOptions } from "./customerMoneyRouting";

/**
 * Run `read` on each Stripe account the organization has, or had, connected
 * (the current one first) until one holds the thing. Null when none does.
 * Throws when an account could not be asked and no other had it: "could not
 * look" is never "not there".
 */
export async function readFromOwnStripeAccounts<T>(
  organizationId: number,
  callLabel: string,
  read: (stripe: Stripe, options: Stripe.RequestOptions) => Promise<T | null>,
): Promise<T | null> {
  if (isCategorySimulated("stripe")) return null;
  const accounts = await storage.getStripeAccountsEverConnected(organizationId);
  if (accounts.length === 0) return null;
  const { getUncachableStripeClient } = await import("../stripeClient");
  const stripe = await getUncachableStripeClient();
  let unread: unknown = null;
  for (const accountId of accounts) {
    try {
      const found = await read(stripe, customerMoneyReadOptions({ accountId }, callLabel));
      if (found !== null) return found;
    } catch (err) {
      if (!isResourceMissing(err)) unread ??= err;
    }
  }
  if (unread !== null) throw unread;
  return null;
}

/** A Checkout Session the organization's customer came back from, wherever it was opened. */
export function readOwnCheckoutSession(organizationId: number, sessionId: string, callLabel: string): Promise<Stripe.Checkout.Session | null> {
  return readFromOwnStripeAccounts(organizationId, callLabel, (stripe, options) =>
    stripe.checkout.sessions.retrieve(sessionId, undefined, options),
  );
}
