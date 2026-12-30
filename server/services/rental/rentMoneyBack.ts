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
 *    again beside it, on the months it had paid. A part refund reopens only
 *    what was refunded, and never moves paid rent to another month. Credit the
 *    tenant has from another payment is then used on what is open.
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
import { and, asc, eq, inArray } from "drizzle-orm";
import { rentCharges, rentPaymentAllocations, rentPayments, type RentPayment } from "@shared/schema";
import { db } from "../../db";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { orgToday } from "../../utils/orgToday";
import { applyHeldRentCredit, lockRentLedger, type AppliedHeldCredit, type RentLedgerTx } from "./paymentPosting";
import { chargesAfterCredit, MONEY_BACK_ASKED_RULE, MONEY_KEPT_RULE, reverseRentPayment, voidOperationKey, type VoidedRentPayment } from "./paymentVoid";

const RENT_DISPUTE_EVENT_ID = "finance.rent_dispute";

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const idOf = (ref: string | { id: string } | null | undefined): string | null => (typeof ref === "string" ? ref : ref?.id ?? null);

interface BookedMoneyBack extends VoidedRentPayment {
  /** Cents this booking took off the ledger. */
  returnedCents: number;
  /** The part of the payment the landlord still has, recorded again. Null when all of it went back. */
  kept: RentPayment | null;
  /** What the tenant's other credit did about the rent this reopened. */
  credit: AppliedHeldCredit;
}

/**
 * Bring one card payment into line with the total Stripe says went back.
 * Null when the ledger already shows it. MUST run inside `db.transaction(...)`.
 */
export async function bookRentMoneyBack(
  tx: RentLedgerTx,
  input: { organizationId: number; paymentIntentId: string; goneBackCents: number; on: string; why: string; askedStripe: boolean },
): Promise<BookedMoneyBack | null> {
  const mine = and(eq(rentPayments.organizationId, input.organizationId), eq(rentPayments.stripePaymentIntentId, input.paymentIntentId));
  const [first] = await tx.select({ leaseId: rentPayments.leaseId }).from(rentPayments).where(mine).limit(1);
  if (!first) return null;
  // Lock first, read second: a refund that waited here must see the rows the
  // one before it wrote.
  await lockRentLedger(tx, { organizationId: input.organizationId, leaseId: first.leaseId });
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
  const reversed = await reverseRentPayment(tx, {
    organizationId: input.organizationId,
    paymentId: standing.id,
    reason: input.why,
    moneyWentBack: { on: input.on, note: `${dollars(returnedCents)} of ${from} went back to the tenant: ${input.why}`, askedStripe: input.askedStripe },
  });
  const keptCents = standing.amountCents - returnedCents;
  const kept =
    keptCents === 0
      ? null
      : await recordWhatStayed(tx, {
          reversed,
          keptCents,
          on: input.on,
          paymentIntentId: input.paymentIntentId,
          notes: `What is left of ${from} after ${dollars(returnedCents)} went back to the tenant.`,
        });
  const credit = await applyHeldRentCredit(tx, { organizationId: input.organizationId, leaseId: reversed.original.leaseId });
  return { ...reversed, charges: chargesAfterCredit(reversed.charges, credit), returnedCents, kept, credit };
}

/**
 * The part of a payment the landlord still has, on the same charges it had paid
 * and for no more than it had put on each. What went back comes off credit the
 * tenant never used first, then the last charge the payment reached.
 *
 * Not `recordRentPayment`: that is for new money, and pays the oldest open month
 * first. An older month left unpaid took the money off the month it had paid,
 * even a month under a notice to vacate, where taking part of the rent can undo
 * the notice. Nothing new was received here, so no notice is touched.
 */
async function recordWhatStayed(
  tx: RentLedgerTx,
  input: { reversed: VoidedRentPayment; keptCents: number; on: string; paymentIntentId: string; notes: string },
): Promise<RentPayment> {
  const { original, lines } = input.reversed;
  const org = original.organizationId;
  const ids = lines.map((l) => l.chargeId);
  // The reversal just locked and updated these rows in this transaction.
  const rows = ids.length > 0 ? await tx.select().from(rentCharges).where(and(eq(rentCharges.organizationId, org), inArray(rentCharges.id, ids))) : [];
  const charges = new Map(rows.map((c) => [c.id, { owed: c.amountCents + c.lateFeeCents, paid: c.paidCents }]));

  let left = input.keptCents;
  const stays: Array<Omit<typeof rentPaymentAllocations.$inferInsert, "paymentId">> = [];
  for (const line of lines) {
    const charge = charges.get(line.chargeId);
    const applied = Math.min(left, line.applied);
    if (!charge || applied <= 0) continue;
    const rent = Math.min(applied, line.rent);
    const balanceBeforeCents = Math.max(0, charge.owed - charge.paid);
    charge.paid += applied;
    left -= applied;
    stays.push({
      organizationId: org,
      rentChargeId: line.chargeId,
      leaseId: original.leaseId,
      sequence: stays.length + 1,
      appliedToRentCents: rent,
      appliedToLateFeeCents: applied - rent,
      appliedCents: applied,
      balanceBeforeCents,
      balanceAfterCents: Math.max(0, charge.owed - charge.paid),
      orderRule: MONEY_KEPT_RULE,
    });
  }

  const isPartial = (stays[0]?.balanceAfterCents ?? 0) > 0;
  const [kept] = await tx
    .insert(rentPayments)
    .values({
      organizationId: org,
      leaseId: original.leaseId,
      rentChargeId: stays[0]?.rentChargeId ?? null,
      payorType: original.payorType,
      payorTenantId: original.payorTenantId,
      amountCents: input.keptCents,
      receivedAt: input.on,
      method: original.method,
      referenceNumber: original.referenceNumber,
      stripePaymentIntentId: input.paymentIntentId,
      isPartial,
      // The landlord decided this when the money came in. A refund decides nothing.
      acceptedDespitePartial: isPartial ? original.acceptedDespitePartial : null,
      allocatedCents: input.keptCents - left,
      unappliedCents: left,
      allocationOrderRule: MONEY_KEPT_RULE,
      notes: input.notes,
      operationKey: `kept:${original.id}`,
    })
    .returning();
  if (!kept) throw new Error("rent payment insert returned no row");

  if (stays.length > 0) await tx.insert(rentPaymentAllocations).values(stays.map((l) => ({ ...l, paymentId: kept.id })));
  const now = clock.now();
  for (const [id, charge] of charges) {
    await tx
      .update(rentCharges)
      .set({ paidCents: charge.paid, balanceCents: Math.max(0, charge.owed - charge.paid), updatedAt: now })
      .where(and(eq(rentCharges.id, id), eq(rentCharges.organizationId, org)));
  }
  return kept;
}

/**
 * The rent payment behind a charge on a landlord's own Stripe account; null when
 * it is not one. The account may have been disconnected since the tenant paid,
 * or belong to another landlord now, so it is matched inside each organization
 * that has had it connected.
 */
async function rentPaymentBehind(paymentIntentId: string | null, connectedAccountId: string | null): Promise<RentPayment | null> {
  if (!paymentIntentId || !connectedAccountId) return null;
  const { storage } = await import("../../storage");
  for (const organizationId of await storage.findOrgIdsThatConnectedStripeAccount(connectedAccountId)) {
    const [row] = await db
      .select()
      .from(rentPayments)
      .where(and(eq(rentPayments.organizationId, organizationId), eq(rentPayments.stripePaymentIntentId, paymentIntentId)))
      .orderBy(asc(rentPayments.createdAt))
      .limit(1);
    if (row) return row;
  }
  return null;
}

/** True once a booking on this payment went by Stripe's full total, which can hold a lost dispute. */
async function tookBackMoreThanRefunds(organizationId: number, paymentIntentId: string): Promise<boolean> {
  const paid = await db
    .select({ id: rentPayments.id })
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, organizationId), eq(rentPayments.stripePaymentIntentId, paymentIntentId)));
  if (paid.length === 0) return false;
  const [asked] = await db
    .select({ id: rentPayments.id })
    .from(rentPayments)
    .where(
      and(
        eq(rentPayments.organizationId, organizationId),
        inArray(rentPayments.operationKey, paid.map((p) => voidOperationKey(p.id))),
        eq(rentPayments.allocationOrderRule, MONEY_BACK_ASKED_RULE),
      ),
    )
    .limit(1);
  return asked !== undefined;
}

const dayFor = async (organizationId: number, at?: Date) => (await orgToday(organizationId, at)).toISOString().slice(0, 10);

/** `charge.refunded` on a landlord's account. False when the charge was not rent, so another ledger may own it. */
export async function processRentRefund(charge: Stripe.Charge, connectedAccountId: string | null): Promise<boolean> {
  const paymentIntentId = idOf(charge.payment_intent);
  const payment = await rentPaymentBehind(paymentIntentId, connectedAccountId);
  if (!payment || !paymentIntentId) return false;
  const latest = Math.max(0, ...(charge.refunds?.data ?? []).map((r) => r.created ?? 0));
  const on = await dayFor(payment.organizationId, latest > 0 ? new Date(latest * 1000) : clock.now());
  // This event counts refunds only. Once the landlord has booked a lost dispute
  // on the payment, only Stripe can say what refunds and disputes come to
  // together. If it doesn't answer, this throws and Stripe sends the event again.
  const askedStripe = await tookBackMoreThanRefunds(payment.organizationId, paymentIntentId);
  const refundedCents = charge.amount_refunded ?? 0;
  const goneBackCents = askedStripe ? Math.max(refundedCents, await askStripeWhatWentBack(payment.organizationId, paymentIntentId)) : refundedCents;
  const booked = await db.transaction((tx) =>
    bookRentMoneyBack(tx, {
      organizationId: payment.organizationId,
      paymentIntentId,
      goneBackCents,
      on,
      why: "refunded in Stripe",
      askedStripe,
    }),
  );
  logger.info(booked ? "[rent] card refund booked on the rent ledger" : "[rent] card refund already on the rent ledger", {
    metadata: { organizationId: payment.organizationId, leaseId: payment.leaseId, returnedCents: booked?.returnedCents ?? 0 },
  });
  return true;
}

/**
 * Everything Stripe says has gone back on one payment: refunds, and disputes
 * the landlord lost. Asked on the account the tenant paid into, which may be one
 * the landlord has disconnected since. Zero when no account of theirs holds the
 * payment; throws when one could not be asked.
 */
export async function askStripeWhatWentBack(organizationId: number, paymentIntentId: string): Promise<number> {
  const { readFromOwnStripeAccounts } = await import("../connectedAccountReads");
  const goneBack = await readFromOwnStripeAccounts(organizationId, "rent.card.money_back.lookup", async (stripe, options) => {
    const charges = await stripe.charges.list({ payment_intent: paymentIntentId, limit: 100 }, options);
    const disputes = await stripe.disputes.list({ payment_intent: paymentIntentId, limit: 100 }, options);
    if (charges.data.length === 0 && disputes.data.length === 0) return null;
    const lost = disputes.data.filter((d) => d.status === "lost").reduce((sum, d) => sum + d.amount, 0);
    return charges.data.reduce((sum, c) => sum + c.amount_refunded, 0) + lost;
  });
  return goneBack ?? 0;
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
