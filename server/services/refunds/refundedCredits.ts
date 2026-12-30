/**
 * When Stripe refunds a credit purchase, take back the credits from it that
 * have not been used (founder decision 2026-12-30). Every refund of a charge
 * arrives here through `charge.refunded`: one made in Stripe, in the founder's
 * chat, or by the autopilot's own `apply_refund`, which takes its credits back
 * itself and is counted, not repeated.
 *
 * A part refund takes the matching share. Only BOUGHT credits are ever taken:
 * the balance less every credit that was granted, the figure house mail spends
 * from. So the balance cannot go below zero, and an allowance, a trial, a
 * sponsor's credits and a courtesy credit stay. Credits are one number, so the
 * bought credits still there count as this purchase's.
 *
 * Every refund writes one `credit_refund` row, also when nothing was left to
 * take. The row holds how much of the purchase is accounted for, which makes a
 * repeated or late event do nothing.
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { creditTransactions, organizations, systemAlerts } from "@shared/schema";
import { withTransaction } from "../../db";
import { logger } from "../../utils/logger";
import { purchasedCreditsAvailable } from "../mail/mailLane";

export type RefundedCharge = Pick<Stripe.Charge, "id" | "amount" | "amount_refunded" | "payment_intent">;

const many = (n: number) => `${n.toLocaleString("en-US")} credit${n === 1 ? "" : "s"}`;

/** Null when the charge did not buy credits, or this much of its refund is already accounted for. */
export async function takeBackRefundedCredits(
  org: { id: number; name: string },
  charge: RefundedCharge,
): Promise<{ taken: number; alreadyUsed: number } | null> {
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
  const refundedCents = charge.amount_refunded ?? 0;
  if (!paymentIntentId || refundedCents <= 0 || !(charge.amount > 0)) return null;

  const result = await withTransaction(async (tx) => {
    // The lock apply_refund claims under, then the balance itself.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`apply_refund:${paymentIntentId}`}))`);
    const [row] = await tx.select({ isFounder: organizations.isFounder }).from(organizations).where(eq(organizations.id, org.id)).for("update");
    if (!row || row.isFounder) return null; // the founder's own organization has no balance to take from

    const rows = await tx
      .select({ type: creditTransactions.type, credits: creditTransactions.amountCents, metadata: creditTransactions.metadata })
      .from(creditTransactions)
      .where(
        and(
          eq(creditTransactions.organizationId, org.id),
          or(
            and(
              eq(creditTransactions.stripePaymentIntentId, paymentIntentId),
              inArray(creditTransactions.type, ["purchase", "mail_credit_recharge", "purchase_refund", "credit_refund"]),
            ),
            and(eq(creditTransactions.type, "topup"), sql`${creditTransactions.metadata} ->> 'paymentIntentId' = ${paymentIntentId}`),
          ),
        ),
      );
    let bought = 0;
    let accountedFor = 0;
    for (const r of rows) {
      if (r.type === "credit_refund") accountedFor += Number(r.metadata?.creditsRefunded ?? 0);
      else if (r.type === "purchase_refund") accountedFor += -r.credits;
      else bought += r.credits;
    }
    // `amount_refunded` is the total so far, so this is too. Rounded down: never more than the refund's share.
    const share = refundedCents >= charge.amount ? bought : Math.floor((bought * refundedCents) / charge.amount);
    const creditsRefunded = share - accountedFor;
    if (creditsRefunded <= 0) return null;

    const taken = Math.min(creditsRefunded, Math.floor(await purchasedCreditsAvailable(org.id, tx)));
    const alreadyUsed = creditsRefunded - taken;
    const [after] = await tx
      .update(organizations)
      .set({ creditBalance: sql`greatest(COALESCE(${organizations.creditBalance}, '0')::numeric - ${taken}, 0)` })
      .where(eq(organizations.id, org.id))
      .returning({ balance: sql<number>`(COALESCE(${organizations.creditBalance}, '0')::numeric)::int` });
    await tx.insert(creditTransactions).values({
      organizationId: org.id,
      type: "credit_refund",
      amountCents: -taken,
      balanceAfterCents: after.balance,
      description: `Purchase refunded: ${many(taken)} taken back${alreadyUsed > 0 ? `, ${alreadyUsed.toLocaleString("en-US")} already used` : ""}`,
      stripePaymentIntentId: paymentIntentId,
      metadata: { chargeId: charge.id, refundedCents, chargeCents: charge.amount, creditsRefunded, alreadyUsed },
    });
    if (alreadyUsed > 0) {
      await tx.insert(systemAlerts).values({
        organizationId: null,
        type: "refunded_credits_already_used",
        severity: "warning",
        title: `Refunded credits already used: ${many(alreadyUsed)} (${org.name})`,
        message:
          `Charge ${charge.id} of "${org.name}" (#${org.id}) was refunded in Stripe ($${(refundedCents / 100).toFixed(2)} so far), which covers ${many(creditsRefunded)} not yet accounted for. ` +
          `${many(alreadyUsed)} had already been used and cannot be taken back; ${taken === 0 ? "nothing" : many(taken)} was taken from their balance. ` +
          `Credits they were given for free were not touched. Nothing for you to do unless you want to ask them about it.`,
        metadata: { organizationId: org.id, chargeId: charge.id, paymentIntentId, taken, alreadyUsed },
      });
    }
    return { taken, alreadyUsed };
  });
  if (result) logger.info(`[credits] charge ${charge.id} of org ${org.id} refunded: ${result.taken} credits taken back, ${result.alreadyUsed} already used`);
  return result;
}

/**
 * Credits were just added for a payment. Stripe does not keep events in order,
 * so its refund may have come first and found nothing to take. Never throws:
 * the credits are recorded, and failing the event would add them again.
 */
export async function takeBackIfAlreadyRefunded(organizationId: number, paymentIntentId: string | undefined): Promise<void> {
  if (!paymentIntentId) return;
  try {
    const { getUncachableStripeClient } = await import("../../stripeClient");
    const intent = await (await getUncachableStripeClient()).paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
    const charge = intent.latest_charge;
    if (!charge || typeof charge === "string" || !charge.amount_refunded) return;
    const { storage } = await import("../../storage");
    const org = await storage.getOrganization(organizationId);
    if (org) await takeBackRefundedCredits(org, { ...charge, payment_intent: paymentIntentId });
  } catch (err) {
    logger.warn(`[credits] could not check whether payment ${paymentIntentId} of org ${organizationId} was already refunded`, err instanceof Error ? err : undefined);
  }
}
