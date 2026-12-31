/**
 * What Today's decision queue says about the customer's own AcreOS account, and
 * which of their alerts belong in a queue of decisions.
 *
 * The queue used to print `system_alerts` rows as stored. A founder walking
 * staging saw "Stripe onboarding stalled 9 days", with the live Connect account
 * id in the text, and "Low Credit Balance … 0.00 remaining" on an account that
 * is not metered. Who may see a row is settled where the rows are read
 * (`shared/alerts/customerAlertTypes.ts`, default deny). The two facts a
 * customer can act on, an unfinished Stripe setup and a used-up credit wallet,
 * are read LIVE here, so the item goes away when the customer has done it.
 */
import { and, eq } from "drizzle-orm";
import { creditTransactions, type SystemAlert } from "@shared/schema";
import { creditAmountText } from "@shared/billing/credit-packs";
import { db, storage } from "../../storage";
import { creditService } from "../credits";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";

/** Written for the customer, but nothing to decide: each has its own place in the app. */
const NOT_A_DECISION = new Set(["legal_hold_placed", "external_outage", "low_credits"]);

/** `services/alerting.ts` keeps one of these open per condition; rows from before it did can still be stacked. */
const DAILY_ALERT_TYPES = new Set(["revenue_drop", "mass_delinquency", "conversion_drop", "high_churn_risk"]);
const isLeadAging = (type: string) => type.startsWith("lead_aging_");

/**
 * The alerts the queue lists, from rows in creation order: the ones that ask
 * for a decision, and only the newest of a daily alert (a condition that lasted
 * a week filled the queue with seven copies). A lead-aging row's per-lead type
 * is folded to `lead_aging`, which is what Today's link table is keyed on.
 */
export function alertsForToday(rows: readonly SystemAlert[]): SystemAlert[] {
  const newest = new Map<string, number>();
  for (const r of rows) if (DAILY_ALERT_TYPES.has(r.type) || isLeadAging(r.type)) newest.set(r.type, r.id);
  return rows
    .filter((r) => !NOT_A_DECISION.has(r.type) && (newest.get(r.type) ?? r.id) === r.id)
    .map((r) => (isLeadAging(r.type) ? { ...r, type: "lead_aging" } : r));
}

/** Where each of those alerts is dealt with. Types with no entry keep Today's own table. */
export const ACCOUNT_ALERT_LINKS: Record<string, { href: string; label: string }> = {
  revenue_drop: { href: "/money", label: "View notes" },
  mass_delinquency: { href: "/money", label: "View notes" },
  high_churn_risk: { href: "/money", label: "View notes" },
  finance_delinquency: { href: "/money", label: "View notes" },
  conversion_drop: { href: "/pipeline#leads", label: "View leads" },
  lead_aging: { href: "/pipeline#leads", label: "View leads" },
  lease_ended_undecided: { href: "/leases", label: "View leases" },
  lease_property_sold: { href: "/leases", label: "End the lease" },
  vision_change_detected: { href: "/pipeline#properties", label: "View properties" },
  direct_mail_failure: { href: "/campaigns", label: "View campaigns" },
  stripe_payment_not_recorded: { href: "/money", label: "View payments" },
  autopay_stopped_stripe_disconnected: { href: "/settings#billing", label: "Connect Stripe" },
  trial_ending: { href: "/settings#billing", label: "See plans" },
  periodic_statement_blocked_no_org_identity: { href: "/settings#communications", label: "Connect email" },
};

interface AccountItem {
  id: string;
  source: "portfolio-alert";
  priority: "high" | "medium";
  title: string;
  description: string;
  actionLabel: string;
  actionUrl: string;
  rank: number;
  urgency: "money" | "routine";
}

/** `settings` of the org's `stripe_connect` row; the stall keys are cleared when Stripe has what it needs. */
function stripeSetupItem(settings: unknown): AccountItem | null {
  const s = (settings ?? {}) as Record<string, unknown>;
  const outstanding = s.stripeConnectStallRequirements;
  const since = s.stripeConnectStallFirstSeenAt;
  if (typeof since !== "string" || !Array.isArray(outstanding) || outstanding.length === 0) return null;
  const canCharge = s.stripeConnectChargesEnabled === true;
  return {
    // Dated, so a later request from Stripe is a new item, not one already cleared.
    id: `account-stripe-setup-${since.slice(0, 10)}`,
    source: "portfolio-alert",
    priority: canCharge ? "medium" : "high",
    title: canCharge ? "Stripe needs more details from you" : "Finish setting up your Stripe account",
    description: canCharge
      ? "Stripe asked for more information about your account. Payments could pause until you send it."
      : "Stripe still needs some details from you. Until you finish, your borrowers and tenants can't pay you online.",
    actionLabel: "Finish setup",
    actionUrl: "/settings#billing",
    rank: 220,
    urgency: "money",
  };
}

/** Below this many credits (cents) the wallet is worth a mention; the hourly alert's own line. */
const LOW_WALLET_CREDITS = 100;

/** Only a wallet the customer has filled can run low: a new account at zero has simply bought none. */
function lowCreditsItem(wallet: { credits: number; everPurchased: boolean; metered: boolean }, now: Date): AccountItem | null {
  if (!wallet.metered || !wallet.everPurchased || wallet.credits >= LOW_WALLET_CREDITS) return null;
  const empty = wallet.credits <= 0;
  const left = creditAmountText(wallet.credits);
  return {
    id: `account-credits-low-${now.toISOString().slice(0, 7)}`,
    source: "portfolio-alert",
    priority: "medium",
    title: empty ? "You've used all the credits you bought" : "The credits you bought are running low",
    description:
      `${empty ? "" : `${left.credits} left (${left.usage}). `}` +
      "Anything your plan doesn't include is paid for with these. Add more if you still need them.",
    actionLabel: "Add credits",
    actionUrl: "/settings#account", // the tab that holds "Usage & Credits"
    rank: 230,
    urgency: "routine",
  };
}

async function readStripeSetup(orgId: number): Promise<AccountItem | null> {
  const row = await storage.getOrganizationIntegration(orgId, "stripe_connect");
  return stripeSetupItem(row?.settings);
}

async function readLowCredits(orgId: number): Promise<AccountItem | null> {
  if (await creditService.isFounder(orgId)) return null;
  const credits = await creditService.getBalance(orgId);
  if (credits >= LOW_WALLET_CREDITS) return null;
  const [bought] = await db
    .select({ id: creditTransactions.id })
    .from(creditTransactions)
    .where(and(eq(creditTransactions.organizationId, orgId), eq(creditTransactions.type, "purchase")))
    .limit(1);
  return lowCreditsItem({ credits, everPurchased: bought !== undefined, metered: true }, clock.now());
}

/** The org's account items. A failed read leaves its item out and is logged; Today still loads. */
export async function accountItems(orgId: number): Promise<AccountItem[]> {
  const items: AccountItem[] = [];
  for (const read of [readStripeSetup, readLowCredits]) {
    try {
      const item = await read(orgId);
      if (item) items.push(item);
    } catch (e) {
      logger.warn("Today: an account item could not be read — queue without it", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return items;
}
