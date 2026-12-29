/**
 * Rent collected by card that went back to the tenant.
 *
 * A tenant's card payment is a direct charge on the landlord's own Stripe
 * account (rentCollection.ts). A refund there, or a dispute the landlord lost,
 * reached nobody here: the ledger kept the month as paid, and voiding the
 * payment was refused with the advice to refund it in Stripe.
 *
 *  - A REFUND is booked when Stripe reports it. The payment is reversed on the
 *    day the money went back, and what the tenant did not get back is recorded
 *    again beside it, so a part refund reopens only what was refunded.
 *  - A DISPUTE is told to the landlord when it opens and when it closes. A lost
 *    one is not booked by itself: whether it changes the books is the
 *    landlord's call, as it is for a note payment (connectDisputes.ts). Voiding
 *    the payment then books it, after asking Stripe.
 *
 * Every booking goes by the TOTAL Stripe says has gone back, less what this
 * ledger already took back, so an event delivered twice changes nothing.
 *
 * MONEY POSTURE: a ledger writer only. It moves no funds.
 */
import type Stripe from "stripe";
import { and, asc, eq } from "drizzle-orm";
import { rentPayments, type RentPayment } from "@shared/schema";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { orgToday } from "../../utils/orgToday";
import { recordRentPayment, type RentLedgerTx } from "./paymentPosting";
import { voidOperationKey, voidRentPayment, type VoidedRentPayment } from "./paymentVoid";

const RENT_DISPUTE_EVENT_ID = "finance.rent_dispute";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const idOf = (ref: string | { id: string } | null | undefined): string | null => (typeof ref === "string" ? ref : ref?.id ?? null);

interface BookedMoneyBack extends VoidedRentPayment {
  /** Cents this booking took off the ledger. */
  returnedCents: number;
  /** The part of the payment the landlord still has, recorded again. Null when all of it went back. */
  kept: RentPayment | null;
}

/**
 * Bring one card payment into line with the total Stripe says went back.
 * Null when the ledger already shows it. MUST run inside `db.transaction(...)`.
 */
export async function bookRentMoneyBack(
  tx: RentLedgerTx,
  input: { organizationId: number; paymentIntentId: string; goneBackCents: number; on: string; why: string },
): Promise<BookedMoneyBack | null> {
  const mine = and(eq(rentPayments.organizationId, input.organizationId), eq(rentPayments.stripePaymentIntentId, input.paymentIntentId));
  // Lock first, read second: a refund that waited here must see the rows the
  // one before it wrote.
  await tx.select({ id: rentPayments.id }).from(rentPayments).where(mine).orderBy(asc(rentPayments.createdAt), asc(rentPayments.id)).for("update");
  const rows = await tx.select().from(rentPayments).where(mine).orderBy(asc(rentPayments.createdAt), asc(rentPayments.id));
  const paid = Math.max(0, ...rows.map((r) => r.amountCents));

  let standing: RentPayment | null = null;
  for (const row of rows) {
    const [reversal] = await tx
      .select({ id: rentPayments.id })
      .from(rentPayments)
      .where(and(eq(rentPayments.organizationId, input.organizationId), eq(rentPayments.operationKey, voidOperationKey(row.id))));
    if (!reversal) standing = row;
  }
  if (!standing) return null;
  const alreadyBack = paid - standing.amountCents;
  const returnedCents = Math.min(input.goneBackCents, paid) - alreadyBack;
  if (returnedCents <= 0) return null;

  const from = `the ${dollars(standing.amountCents)} payment of ${String(standing.receivedAt).slice(0, 10)}`;
  const reversed = await voidRentPayment(tx, {
    organizationId: input.organizationId,
    paymentId: standing.id,
    reason: input.why,
    moneyWentBack: { on: input.on, note: `${dollars(returnedCents)} of ${from} went back to the tenant: ${input.why}` },
  });
  const keptCents = standing.amountCents - returnedCents;
  if (keptCents === 0) return { ...reversed, returnedCents, kept: null };

  const { payment: kept } = await recordRentPayment(tx, {
    organizationId: input.organizationId,
    leaseId: standing.leaseId,
    amountCents: keptCents,
    receivedAt: input.on,
    method: standing.method,
    referenceNumber: standing.referenceNumber,
    payorType: standing.payorType,
    payorTenantId: standing.payorTenantId,
    // The landlord took this money when it was paid; this only says how much of it stayed.
    acceptedDespitePartial: true,
    notes: `What is left of ${from} after ${dollars(returnedCents)} went back to the tenant.`,
    operationKey: `kept:${standing.id}`,
    stripePaymentIntentId: input.paymentIntentId,
  });
  return { ...reversed, returnedCents, kept };
}

/** The rent payment behind a charge on a landlord's own Stripe account; null when it is not one. */
async function rentPaymentBehind(paymentIntentId: string | null, connectedAccountId: string | null): Promise<RentPayment | null> {
  if (!paymentIntentId || !connectedAccountId) return null;
  const { storage } = await import("../../storage");
  const integration = await storage.findOrganizationIntegrationByCredential("stripe_connect", "stripeConnectAccountId", connectedAccountId);
  if (!integration) return null;
  const [row] = await db
    .select()
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, integration.organizationId), eq(rentPayments.stripePaymentIntentId, paymentIntentId)))
    .orderBy(asc(rentPayments.createdAt))
    .limit(1);
  return row ?? null;
}

const dayFor = async (organizationId: number, at?: Date) => (await orgToday(organizationId, at)).toISOString().slice(0, 10);

/** `charge.refunded` on a landlord's account. False when the charge was not rent, so another ledger may own it. */
export async function processRentRefund(charge: Stripe.Charge, connectedAccountId: string | null): Promise<boolean> {
  const paymentIntentId = idOf(charge.payment_intent);
  const payment = await rentPaymentBehind(paymentIntentId, connectedAccountId);
  if (!payment || !paymentIntentId) return false;
  const latest = Math.max(0, ...(charge.refunds?.data ?? []).map((r) => r.created ?? 0));
  const on = await dayFor(payment.organizationId, latest > 0 ? new Date(latest * 1000) : clock.now());
  const booked = await db.transaction((tx) =>
    bookRentMoneyBack(tx, {
      organizationId: payment.organizationId,
      paymentIntentId,
      goneBackCents: charge.amount_refunded ?? 0,
      on,
      why: "refunded in Stripe",
    }),
  );
  logger.info(booked ? "[rent] card refund booked on the rent ledger" : "[rent] card refund already on the rent ledger", {
    metadata: { organizationId: payment.organizationId, leaseId: payment.leaseId, returnedCents: booked?.returnedCents ?? 0 },
  });
  return true;
}

/**
 * Everything Stripe says has gone back on one payment: refunds, and disputes
 * the landlord lost. Zero when the landlord's Stripe account is not connected.
 */
export async function askStripeWhatWentBack(organizationId: number, paymentIntentId: string): Promise<number> {
  const { resolveOrgCardProcessor, customerMoneyReadOptions } = await import("../customerMoneyRouting");
  const routing = await resolveOrgCardProcessor(organizationId);
  if (!routing.ok) return 0;
  const { getUncachableStripeClient } = await import("../../stripeClient");
  const stripe = await getUncachableStripeClient();
  const options = customerMoneyReadOptions(routing.processor, "rent.card.money_back.lookup");
  const charges = await stripe.charges.list({ payment_intent: paymentIntentId, limit: 100 }, options);
  const disputes = await stripe.disputes.list({ payment_intent: paymentIntentId, limit: 100 }, options);
  const lost = disputes.data.filter((d) => d.status === "lost").reduce((sum, d) => sum + d.amount, 0);
  return charges.data.reduce((sum, c) => sum + c.amount_refunded, 0) + lost;
}

interface RentDisputeNotice {
  orgId: number;
  leaseId: string;
  disputeId: string;
  title: string;
  body: string;
}

function disputeWords(eventType: string, dispute: Stripe.Dispute): { title: string; body: string } | null {
  const amount = dollars(dispute.amount);
  if (eventType === "charge.dispute.created") {
    const dueBy = dispute.evidence_details?.due_by;
    const by = dueBy ? ` by ${new Date(dueBy * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })}` : "";
    return {
      title: "A tenant disputed a rent payment",
      body: `A ${amount} rent payment was disputed with the tenant's bank. Answer it in your Stripe account${by}, or it is lost automatically.`,
    };
  }
  if (eventType !== "charge.dispute.closed") return null;
  if (dispute.status === "won") {
    return { title: "A disputed rent payment was resolved in your favor", body: `Stripe closed the dispute over a ${amount} rent payment as won. Your rent ledger is unchanged.` };
  }
  if (dispute.status === "lost") {
    return {
      title: "A disputed rent payment was lost",
      body: `Stripe closed the dispute over a ${amount} rent payment as lost, and the money is gone from your account. Your rent ledger still shows it as paid. To take it off, void the payment on the lease's ledger in Rent Roll.`,
    };
  }
  return { title: "A disputed rent payment was closed", body: `Stripe closed the dispute over a ${amount} rent payment. Check the result in your Stripe account.` };
}

/** `charge.dispute.*` on a landlord's account. False when the charge was not rent. */
export async function processRentDispute(eventType: string, dispute: Stripe.Dispute, connectedAccountId: string | null): Promise<boolean> {
  const payment = await rentPaymentBehind(idOf(dispute.payment_intent), connectedAccountId);
  if (!payment) return false;
  const words = disputeWords(eventType, dispute);
  if (words) await tellLandlordOfRentDispute({ orgId: payment.organizationId, leaseId: payment.leaseId, disputeId: dispute.id, ...words });
  return true;
}

/** Push and in-app, to the members whose settings allow it. A notice that fails never fails the webhook. */
async function tellLandlordOfRentDispute(notice: RentDisputeNotice): Promise<void> {
  // A tenant and a lease: neither is a lead.
  const about = { kind: "no_record" } as const;
  try {
    const { pushOrgEvent } = await import("../orgPushFanout");
    await pushOrgEvent(notice.orgId, {
      family: "rent_dispute",
      about,
      title: notice.title,
      body: notice.body,
      url: "/rent-roll",
      tag: `rent-dispute-${notice.disputeId}`,
    });
  } catch (err) {
    logger.warn("[rent] dispute push failed", { metadata: { orgId: notice.orgId, error: err instanceof Error ? err.message : String(err) } });
  }
  try {
    const { notifyActiveMembersInApp } = await import("../orgMemberNotices");
    await notifyActiveMembersInApp(notice.orgId, RENT_DISPUTE_EVENT_ID, about, {
      type: RENT_DISPUTE_EVENT_ID,
      title: notice.title,
      message: notice.body,
      metadata: { source: "rent_dispute", leaseId: notice.leaseId, disputeId: notice.disputeId, actionUrl: "/rent-roll" },
    });
  } catch (err) {
    logger.error("[rent] dispute in-app notice failed", err instanceof Error ? err : undefined);
  }
}
