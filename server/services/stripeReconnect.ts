/**
 * A lender or landlord connecting Stripe again after disconnecting it: the
 * account they had before is offered first (founder decision 2026-12-30).
 *
 * A new account leaves the past payments and every borrower's autopay
 * authorization on the old one. Disconnecting only ever removed our record of
 * the connection, so putting the same account back is all it takes.
 *
 * Which accounts an organization had is read from its own record
 * (`getFormerStripeAccounts`). An account disconnected before that record
 * began, 2026-12-28, is not known and is not guessed at.
 *
 * Autopay follows the rule already in place (2026-12-28): a borrower's
 * authorization names one Stripe account, so autopay runs again when that
 * account is back, and stays off on a note authorized for another. The lender
 * is told both numbers before and after. Payment links stay off.
 */
import { storage } from "../storage";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { autopayNotesOnStripe, closeAutopayStoppedNotice, type AutopayNoteOnStripe } from "./lenderStripeNotices";
import { stripeConnectService, type StripeConnectStatus } from "./stripeConnect";

/** What autopay does with this account connected, in notes. */
interface AutopayWithAccount {
  on: number;
  /** Of those, how many have a payment due already: it can be taken within the hour. */
  dueNow: number;
  /** Autopay set up, but authorized for some other Stripe account. */
  staysOff: number;
}

interface FormerStripeAccountOffer {
  id: number;
  /** As Stripe names it. Null when it has no name, or Stripe could not be asked. */
  name: string | null;
  last4: string;
  state: "available" | "gone" | "connected_elsewhere" | "unknown";
  /** Stripe will ask for more before it can take payments. */
  needsInformation: boolean;
  autopay: AutopayWithAccount;
}

const last4Of = (accountId: string) => accountId.slice(-4);

const needsInformation = (status: StripeConnectStatus) =>
  !status.detailsSubmitted || !!status.requirements?.currentlyDue.length || !!status.requirements?.pastDue.length;

function autopayWith(accountId: string, onStripe: AutopayNoteOnStripe[]): AutopayWithAccount {
  const mine = onStripe.filter((n) => n.accountId === accountId);
  const on = new Set(mine.map((n) => n.id));
  const now = clock.nowMs();
  return {
    on: on.size,
    dueNow: new Set(mine.filter((n) => n.nextPaymentDate && n.nextPaymentDate.getTime() <= now).map((n) => n.id)).size,
    staysOff: new Set(onStripe.filter((n) => !on.has(n.id)).map((n) => n.id)).size,
  };
}

/** The accounts this organization can be offered back, the last one disconnected first. None while one is connected. */
export async function formerStripeAccountOffers(organizationId: number): Promise<FormerStripeAccountOffer[]> {
  if ((await storage.getOrganizationIntegration(organizationId, "stripe_connect"))?.credentials?.stripeConnectAccountId) return [];
  const former = await storage.getFormerStripeAccounts(organizationId);
  if (former.length === 0) return [];
  const onStripe = await autopayNotesOnStripe(organizationId);
  return Promise.all(
    former.map(async ({ id, accountId }): Promise<FormerStripeAccountOffer> => {
      const base = { id, last4: last4Of(accountId), name: null, needsInformation: false, autopay: autopayWith(accountId, onStripe) };
      // Asked first: another organization's account is not looked up for this one.
      if (await storage.isStripeAccountConnectedElsewhere(organizationId, accountId)) return { ...base, state: "connected_elsewhere" };
      const seen = await stripeConnectService.lookUpAccount(accountId);
      if (seen.found !== "yes") return { ...base, state: seen.found };
      return { ...base, state: "available", name: seen.name, needsInformation: needsInformation(seen.status) };
    }),
  );
}

type StripeReconnectRefusal = "not_found" | "gone" | "unknown" | "connected_elsewhere" | "other_account_connected";

const REFUSED: Record<Exclude<StripeReconnectRefusal, "not_found">, string> = {
  gone: "Stripe says this account no longer exists, or no longer lets RangeMeridian use it. Connect a different Stripe account instead.",
  unknown: "We couldn't reach Stripe to check this account, so nothing was changed. Try again in a few minutes.",
  connected_elsewhere:
    "This Stripe account is connected to another organization on RangeMeridian, so it can't be connected here too. Disconnect it there first, or connect a different Stripe account.",
  other_account_connected: "A different Stripe account is connected now. Disconnect it first, then reconnect this one.",
};

type StripeReconnectResult =
  | {
      ok: true;
      accountId: string;
      last4: string;
      /** False when it was connected already: a second click. */
      changed: boolean;
      autopay: AutopayWithAccount;
      needsInformation: boolean;
      /** Stripe's own page for what it still needs. Null when nothing is, or it could not be opened now. */
      onboardingUrl: string | null;
    }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: Exclude<StripeReconnectRefusal, "not_found">; message: string };

/** Connect `formerId`, one of this organization's own former accounts, again. */
export async function reconnectStripeAccount(organizationId: number, formerId: number): Promise<StripeReconnectResult> {
  const refuse = (reason: Exclude<StripeReconnectRefusal, "not_found">): StripeReconnectResult => ({ ok: false, reason, message: REFUSED[reason] });

  const accountId = await storage.getFormerStripeAccountId(organizationId, formerId);
  if (!accountId) return { ok: false, reason: "not_found" };
  if (await storage.isStripeAccountConnectedElsewhere(organizationId, accountId)) return refuse("connected_elsewhere");
  const seen = await stripeConnectService.lookUpAccount(accountId);
  if (seen.found !== "yes") return refuse(seen.found);

  const outcome = await storage.reconnectFormerStripeAccount(organizationId, formerId);
  if (outcome === "not_found") return { ok: false, reason: outcome };
  if (outcome !== "reconnected" && outcome !== "already_connected") return refuse(outcome);

  // Connected from here on. What follows only says so better, and may not undo it.
  try {
    await stripeConnectService.updateAccountStatus(organizationId, accountId, seen.status);
  } catch (err) {
    logger.warn("[stripeReconnect] the account's status could not be saved; the next refresh will", {
      metadata: { organizationId, error: err instanceof Error ? err.message : String(err) },
    });
  }
  await closeAutopayStoppedNotice(organizationId, accountId);

  const more = needsInformation(seen.status);
  let onboardingUrl: string | null = null;
  if (more) {
    try {
      onboardingUrl = (await stripeConnectService.createOnboardingLink(accountId)).url;
    } catch (err) {
      logger.warn("[stripeReconnect] Stripe's onboarding page could not be opened", {
        metadata: { organizationId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  return {
    ok: true,
    accountId,
    last4: last4Of(accountId),
    changed: outcome === "reconnected",
    autopay: autopayWith(accountId, await autopayNotesOnStripe(organizationId)),
    needsInformation: more,
    onboardingUrl,
  };
}
