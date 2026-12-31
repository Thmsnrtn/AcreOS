import { getUncachableStripeClient, getStripeSecretKey } from './stripeClient';
import { appOrigin } from "./utils/appOrigin";
import { storage, db } from './storage';
import { withTransaction } from './db';
import { SUBSCRIPTION_EVENT } from '@shared/billing/subscriptionEventVocabulary';
import { creditService, mailCreditGrantBasisCents } from './services/credits';
import {
  CreditPackId,
  stripeProcessedEvents,
  organizations,
  subscriptionEvents,
  subscriptionHistory,
} from '@shared/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import Stripe from 'stripe';
import { logger } from './utils/logger';
import { postBorrowerPortalCheckoutPayment } from './services/borrower/portalPaymentPosting';
import { recordSense } from './services/autopilot/perception';
import { closeOpenDunningEvents, closePaymentAlerts, planEndedPatch, planHasEnded, raiseEndedPlanStillBilling } from './services/planEnd';
import { cancelsAtPeriodEnd, endUnpaidPlanNow, notePaymentAfterPlanEnd, recordBillsOfEndedPlan, writeOffUnpaidBills } from './services/planEndWriteOff';
import { isResourceMissing, TERMINAL_SUBSCRIPTION_STATUSES } from './services/platformBilling';
import { storedSubscriptionStatus, subscriptionIsBehind, subscriptionIsPaidUp, subscriptionIsRunning, tierForStripePrice } from "./services/stripeSubscriptionState";
import { clock } from "./utils/clock";
import { ORG_ERASURE_CANCELLATION_COMMENT } from "./services/orgErasureBilling";

// ─── Refund reversal derivation (PURE) ──────────────────────────────────────
//
// A refunded card payment is backed out by APPENDING a negative row to the
// payments ledger. The original row is never edited and never deleted: the
// borrower really did pay, and the reversing pair IS the audit trail. This is
// the same shape achAutopay.ts uses for an ACH return.
//
// Everything below is pure so the tax gate can drive it without a database.

/** The original payment's buckets, in cents. */
export interface ReversibleLedgerRow {
  amountCents: number;
  principalCents: number;
  interestCents: number;
  feeCents: number;
  lateFeeCents: number;
}

/** One Stripe refund against that payment. */
export interface StripeRefundFact {
  id: string;
  amountCents: number;
  /** ISO instant the refund was created — the day the reversal posts. */
  createdIso: string;
}

/** One reversing ledger row to append. Every money field is NEGATIVE. */
export interface RefundReversalRow {
  refundId: string;
  postedAt: Date;
  amountCents: number;
  principalCents: number;
  interestCents: number;
  feeCents: number;
  lateFeeCents: number;
}

/**
 * Split refunds across the original payment's buckets.
 *
 * PARTIAL REFUNDS ARE THE NORMAL CASE, not an edge: a lender who refunds a
 * $50 late fee off a $500 payment has reversed none of the principal and none
 * of the interest in proportion... so each bucket is reduced in the ratio the
 * refund bears to the payment. Reversing the whole row for a partial refund
 * would wipe out interest the borrower really did pay.
 *
 * Allocation is CUMULATIVE, not per-refund: each row carries the difference
 * between the split at the running total and the split at the previous total.
 * Two consequences that a naive per-refund `round()` gets wrong:
 *   • rounding cannot drift — three refunds of a third each reverse exactly
 *     the original, to the cent;
 *   • a refund that completes the payment reverses exactly what is left, so a
 *     fully refunded payment nets to zero and can never leave a stray cent of
 *     interest on a Form 1098.
 *
 * `alreadyReversedRefundIds` are skipped but still ADVANCE the running total,
 * which is what makes redelivery and second-partial-refund events idempotent.
 */
export function deriveRefundReversals(input: {
  original: ReversibleLedgerRow;
  refunds: StripeRefundFact[];
  alreadyReversedRefundIds: ReadonlySet<string>;
}): RefundReversalRow[] {
  const { original, refunds, alreadyReversedRefundIds } = input;
  const total = original.amountCents;
  // A zero/negative original is not a payment we can proportion a refund
  // against. Refuse rather than invent a split.
  if (total <= 0) return [];

  const ordered = [...refunds]
    .filter((r) => r.amountCents > 0)
    .sort((a, b) => (a.createdIso === b.createdIso ? a.id.localeCompare(b.id) : a.createdIso.localeCompare(b.createdIso)));

  /** The share of `bucket` reversed once `cumulative` has been refunded. */
  const share = (bucket: number, cumulative: number): number =>
    cumulative >= total ? bucket : Math.round((bucket * cumulative) / total);

  let cumulative = 0;
  let prev = { amount: 0, principal: 0, interest: 0, fee: 0, lateFee: 0 };
  const rows: RefundReversalRow[] = [];

  for (const r of ordered) {
    cumulative = Math.min(total, cumulative + r.amountCents);
    const cur = {
      amount: share(total, cumulative),
      principal: share(original.principalCents, cumulative),
      interest: share(original.interestCents, cumulative),
      fee: share(original.feeCents, cumulative),
      lateFee: share(original.lateFeeCents, cumulative),
    };
    if (!alreadyReversedRefundIds.has(r.id)) {
      const row: RefundReversalRow = {
        refundId: r.id,
        postedAt: new Date(r.createdIso),
        amountCents: -(cur.amount - prev.amount),
        principalCents: -(cur.principal - prev.principal),
        interestCents: -(cur.interest - prev.interest),
        feeCents: -(cur.fee - prev.fee),
        lateFeeCents: -(cur.lateFee - prev.lateFee),
      };
      if (
        row.amountCents !== 0 ||
        row.principalCents !== 0 ||
        row.interestCents !== 0 ||
        row.feeCents !== 0 ||
        row.lateFeeCents !== 0
      ) {
        rows.push(row);
      }
    }
    prev = cur;
  }

  return rows;
}

/**
 * The delivery could not be authenticated as coming from Stripe. The route
 * answers 400 and counts it; it is not an incident and never pages.
 */
export class StripeWebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeWebhookSignatureError';
  }
}

/**
 * A VERIFIED event failed to process. This is the incident case: a customer
 * may have been charged but not provisioned. Carries the event identity so the
 * route can page once per event type rather than once per Stripe retry.
 */
export class StripeWebhookProcessingError extends Error {
  constructor(
    readonly eventId: string,
    readonly eventType: string,
    readonly underlying: unknown,
  ) {
    super(underlying instanceof Error ? underlying.message : String(underlying));
    this.name = 'StripeWebhookProcessingError';
  }
}

export class WebhookHandlers {
  /**
   * Verify webhook signature and parse event.
   * Uses stripe.webhooks.constructEvent() for cryptographic verification.
   */
  private static async verifyAndParseEvent(payload: Buffer, signature: string): Promise<Stripe.Event> {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_SECRET not configured — cannot verify webhook signatures');
    }

    const stripe = await getUncachableStripeClient();
    // constructEvent verifies the signature and throws on mismatch
    try {
      return stripe.webhooks.constructEvent(payload, signature, webhookSecret);
    } catch (err) {
      throw new StripeWebhookSignatureError(err instanceof Error ? err.message : 'Signature verification failed');
    }
  }

  /**
   * Atomically claim an event for processing using INSERT ... ON CONFLICT DO NOTHING.
   * Returns true if this instance successfully claimed the event (i.e., the row was inserted).
   * Returns false if the event was already claimed by another instance (conflict, no row returned).
   * This eliminates the TOCTOU race between isDuplicate() and markProcessed() (DEFECT-0006).
   */
  private static async claimEvent(eventId: string, eventType: string): Promise<boolean> {
    try {
      const result = await db.insert(stripeProcessedEvents).values({
        stripeEventId: eventId,
        eventType,
      }).onConflictDoNothing().returning({ id: stripeProcessedEvents.id });
      // If a row was returned, we claimed it; if empty array, it was already claimed
      return result.length > 0;
    } catch (err) {
      // A claim that could not be written is not a claim. Processing anyway
      // removed de-duplication for exactly the deliveries where the database
      // was struggling — the moment Stripe is most likely to redeliver
      // (risk-money audit M16, #1099). Refuse: the route answers non-2xx and
      // Stripe retries an event we can then claim.
      logger.error(`[webhook] Failed to claim event ${eventId} — refusing so Stripe retries`, err instanceof Error ? err : undefined);
      throw new StripeWebhookProcessingError(eventId, eventType, err);
    }
  }

  static async processWebhook(payload: Buffer, signature: string): Promise<void> {
    if (!Buffer.isBuffer(payload)) {
      throw new Error(
        'STRIPE WEBHOOK ERROR: Payload must be a Buffer. ' +
        'Received type: ' + typeof payload + '. ' +
        'This usually means express.json() parsed the body before reaching this handler. ' +
        'FIX: Ensure webhook route is registered BEFORE app.use(express.json()).'
      );
    }

    // Verify signature cryptographically
    const event = await WebhookHandlers.verifyAndParseEvent(payload, signature);

    // Idempotency: atomically claim the event before processing (DEFECT-0006).
    // INSERT ... ON CONFLICT DO NOTHING RETURNING id ensures only one instance
    // processes each event, even under concurrent webhook delivery.
    const claimed = await WebhookHandlers.claimEvent(event.id, event.type);
    if (!claimed) {
      logger.info(`[webhook] Skipping duplicate event: ${event.id} (${event.type})`);
      return;
    }

    // Event claimed — dispatch. W1.8 (2026-07 audit): errors used to be
    // swallowed here, which combined with claim-before-process meant a
    // failed handler acked 200 AND left the claim row behind — Stripe's
    // retry was skipped as a "duplicate" and the update was lost forever
    // (charged-but-not-provisioned with no recovery path). Now a failure
    // releases the claim and re-throws: the route returns non-2xx, pages
    // on-call, and Stripe's bounded retry ladder re-delivers an event we
    // can claim again. Handlers that swallow their own non-critical errors
    // (emails, telemetry) are unaffected — only state-critical failures
    // propagate this far.
    try {
      await WebhookHandlers.dispatchEvent(event);
    } catch (err) {
      logger.error(`[webhook] Error processing ${event.type} (${event.id}) — releasing claim for Stripe retry`, err);
      await WebhookHandlers.releaseClaim(event.id);
      throw new StripeWebhookProcessingError(event.id, event.type, err);
    }
  }

  /**
   * Release a previously-claimed event so a Stripe redelivery can be
   * processed. Best-effort: if the delete itself fails we've already paged
   * on-call via the route's non-2xx path.
   */
  private static async releaseClaim(eventId: string): Promise<void> {
    try {
      await db
        .delete(stripeProcessedEvents)
        .where(eq(stripeProcessedEvents.stripeEventId, eventId));
    } catch (err) {
      logger.warn(
        `[webhook] Failed to release claim for ${eventId} — a Stripe retry will be skipped as duplicate`,
        err instanceof Error ? err : undefined,
      );
    }
  }

  /**
   * Hands roadmap P0.2 — feed the autopilot perception bus from real Stripe
   * events. Best-effort + non-PII (counts/cents/ids only); a sense write can
   * never break payment processing (recordSense swallows its own errors and we
   * still `void` it). This is how the brain perceives revenue + churn pressure.
   */
  /**
   * The event types emitRevenueSenseOwned's switch actually perceives.
   * Keep in step with that switch: the D3-b skip ledger below only counts
   * drops of events the sense path would have consumed — a foreign event
   * of any other type was never going to be perceived, so skipping it is
   * not a revenue-sense skip and stays uncounted by design.
   */
  private static readonly REVENUE_SENSE_TYPES = new Set<string>([
    'invoice.payment_failed',
    'invoice.payment_succeeded',
    'invoice.paid',
    'customer.subscription.deleted',
    'charge.dispute.created',
    'customer.subscription.trial_will_end',
  ]);

  /**
   * Tri-state ownership resolution for the revenue-sense gate. The old
   * boolean conflated "not ours" with "the lookup failed": its catch-all
   * returned false, so a storage error silently dropped a real RangeMeridian
   * revenue event exactly the way a Foundry event is dropped (P-4 D3-b).
   * 'unresolved' (no customer id, or the lookup threw) is kept distinct
   * so the skip can be made loud instead of masquerading as foreign.
   */
  private static async resolveRevenueSenseOwnership(
    customerId?: string | null,
  ): Promise<'owned' | 'foreign' | 'unresolved'> {
    if (!customerId) return 'unresolved';
    try {
      return (await storage.getOrganizationByStripeCustomerId(customerId))
        ? 'owned'
        : 'foreign';
    } catch {
      return 'unresolved';
    }
  }

  private static emitRevenueSense(event: Stripe.Event): void {
    // Shared live account: land sales + Foundry emit events here too. Only
    // perceive events billed to a RangeMeridian org so their revenue/churn/dunning
    // never pollutes the autopilot signal bus. Best-effort — but a skip of
    // a CONSUMED event type is never silent (P-4 D3-b): it is ledgered as
    // a revenue_sense_skipped sense row with its reason, and an UNRESOLVED
    // skip (lookup failure / missing customer id — the anomalous kind) is
    // additionally logged at warn. Foreign skips are expected on a shared
    // account, so they are ledgered without a log line.
    if (!WebhookHandlers.REVENUE_SENSE_TYPES.has(event.type)) return;
    const obj = event.data.object as { customer?: string | { id: string } } | undefined;
    const customerId =
      typeof obj?.customer === 'string' ? obj.customer : obj?.customer?.id;
    void WebhookHandlers.resolveRevenueSenseOwnership(customerId)
      .then((ownership) => {
        if (ownership === 'owned') {
          WebhookHandlers.emitRevenueSenseOwned(event);
          return;
        }
        void recordSense('revenue_sense_skipped', 1, {
          event: event.id,
          type: event.type,
          reason: ownership === 'foreign' ? 'foreign_customer' : 'unresolved_customer',
          ...(customerId ? { customer: customerId } : {}),
        });
        if (ownership === 'unresolved') {
          logger.warn(
            `[webhook] Revenue sense UNRESOLVED for ${event.type} (${event.id}) — ` +
              `customer ${customerId ?? '<none>'} did not resolve to an org; skip ledgered`,
          );
        }
      })
      .catch((err) => {
        // No silent path: even a failure inside the gate itself is loud
        // and ledgered as unresolved.
        logger.warn(
          `[webhook] Revenue sense gate failed for ${event.type} (${event.id}) — skip ledgered as unresolved`,
          err instanceof Error ? err : undefined,
        );
        void recordSense('revenue_sense_skipped', 1, {
          event: event.id,
          type: event.type,
          reason: 'unresolved_customer',
          ...(customerId ? { customer: customerId } : {}),
        });
      });
  }

  private static emitRevenueSenseOwned(event: Stripe.Event): void {
    try {
      switch (event.type) {
        case 'invoice.payment_failed': {
          const inv = event.data.object as Stripe.Invoice;
          void recordSense('dunning_pressure', Number(inv.amount_due ?? 0), { invoice: inv.id });
          break;
        }
        case 'invoice.payment_succeeded': {
          const inv = event.data.object as Stripe.Invoice;
          // attempt_count > 1 ⇒ this was a retry that finally cleared = a real
          // dunning recovery, distinct from a first-try renewal.
          if (Number(inv.attempt_count ?? 0) > 1) {
            void recordSense('payment_recovered', Number(inv.amount_paid ?? 0), { invoice: inv.id });
            // kernel-elevation T0.1: credit the REAL consequence onto the
            // autopilot dunning action that targeted this invoice (no-op unless
            // a witnessed dunning_action stamped target_ref="invoice:<id>").
            if (inv.id) {
              // Horizon A4 — realized-value join: thread the REAL recovered
              // cents through to the experience row (not just the boolean),
              // so cognition ROI can attribute actual dollars to the dispatch
              // that earned them. Never estimated — this is Stripe's number.
              void import('./services/autopilot/experienceLog').then(({ recordConsequenceByTarget }) =>
                recordConsequenceByTarget(`invoice:${inv.id}`, {
                  paymentRecovered: true,
                  recoveredCents: Number(inv.amount_paid ?? 0),
                }),
              ).catch(() => {});
            }
          }
          break;
        }
        case 'invoice.paid': {
          const inv = event.data.object as Stripe.Invoice;
          void recordSense('revenue_delta', Number(inv.amount_paid ?? 0), { invoice: inv.id });
          break;
        }
        case 'customer.subscription.deleted': {
          const sub = event.data.object as Stripe.Subscription;
          void recordSense('churn_signal', 1, { subscription: sub.id, reason: 'cancelled' });
          break;
        }
        case 'charge.dispute.created': {
          const d = event.data.object as Stripe.Dispute;
          void recordSense('churn_signal', 1, { dispute: d.id, reason: 'dispute' });
          break;
        }
        case 'customer.subscription.trial_will_end': {
          const sub = event.data.object as Stripe.Subscription;
          void recordSense('trial_ending', 1, { subscription: sub.id });
          break;
        }
        default:
          break;
      }
    } catch {
      /* perception is best-effort; never let it affect webhook processing */
    }
  }

  private static async dispatchEvent(event: Stripe.Event): Promise<void> {
    WebhookHandlers.emitRevenueSense(event);
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.type === 'borrower_portal_payment') {
        // This endpoint is verified with the PLATFORM secret, so its events
        // come from RangeMeridian's own account and carry no `account`. A borrower
        // payment never runs there (customerMoneyRouting), so the handler
        // refuses it: only the lender's own connected account can post one.
        return WebhookHandlers.processBorrowerPortalPayment(session, event.account ?? null);
      }
      try {
        if (session.metadata?.type === 'credit_purchase') {
          return await WebhookHandlers.processCreditPurchase(session);
        }
        if (session.metadata?.type === 'mail_credit_recharge') {
          return await WebhookHandlers.processMailCreditRecharge(session);
        }

        // Subscription checkout — eagerly record the subscription ID so the org
        // is updated even if customer.subscription.updated fires before we process it.
        if (session.mode === 'subscription' && session.subscription) {
          await WebhookHandlers.processSubscriptionCheckoutCompleted(session);
          await WebhookHandlers.settleCorrections(session.customer);
        }
      } catch (err) {
        // A failed write is retried by Stripe, unless it failed because the
        // organization was erased: no retry can ever succeed then.
        if (!(await WebhookHandlers.raiseCheckoutForErasedOrg(session))) throw err;
      }
      return;
    }

    if (event.type === 'invoice.payment_failed') {
      return WebhookHandlers.processPaymentFailed(event.data.object as Stripe.Invoice);
    }

    if (event.type === 'invoice.upcoming') {
      return WebhookHandlers.processUpcomingRenewal(event.data.object as Stripe.Invoice);
    }

    if (event.type === 'invoice.payment_succeeded') {
      const invoice = event.data.object as Stripe.Invoice;
      await WebhookHandlers.processPaymentSucceeded(invoice);
      await WebhookHandlers.settleCorrections(invoice.customer, invoice);
      return;
    }

    if (event.type === 'customer.subscription.deleted') {
      return WebhookHandlers.processSubscriptionCancelled(event.data.object as Stripe.Subscription);
    }

    // customer.subscription.created fires when any new subscription is created.
    // Reuse processSubscriptionUpdated since the payload shape is identical.
    if (event.type === 'customer.subscription.created') {
      const subscription = event.data.object as Stripe.Subscription;
      await WebhookHandlers.processSubscriptionUpdated(subscription);
      await WebhookHandlers.settleCorrections(subscription.customer);
      return;
    }

    if (event.type === 'customer.subscription.updated') {
      const subscription = event.data.object as Stripe.Subscription;
      await WebhookHandlers.processSubscriptionUpdated(subscription);
      await WebhookHandlers.settleCorrections(subscription.customer);
      return;
    }

    if (event.type === 'customer.subscription.paused') {
      const subscription = event.data.object as Stripe.Subscription;
      await WebhookHandlers.processSubscriptionPaused(subscription);
      return;
    }

    if (event.type === 'customer.subscription.resumed') {
      const subscription = event.data.object as Stripe.Subscription;
      await WebhookHandlers.processSubscriptionResumed(subscription);
      return;
    }

    if (event.type === 'invoice.paid') {
      const invoice = event.data.object as Stripe.Invoice;
      await WebhookHandlers.processInvoicePaid(invoice);
      await WebhookHandlers.settleCorrections(invoice.customer, invoice);
      return;
    }

    if (event.type === 'customer.subscription.trial_will_end') {
      return WebhookHandlers.processTrialWillEnd(event.data.object as Stripe.Subscription);
    }

    if (
      event.type === 'charge.dispute.created' ||
      event.type === 'charge.dispute.updated' ||
      event.type === 'charge.dispute.closed'
    ) {
      await WebhookHandlers.processChargeDispute(event.type, event.data.object as Stripe.Dispute);
      return;
    }

    // Lavender Week 10 — recognition worker. Stripe `charge.refunded` posts
    // the opposite ledger pair of the original invoice booking so the GL
    // nets to zero on a full refund.
    if (event.type === 'charge.refunded') {
      const charge = event.data.object as Stripe.Charge;
      await WebhookHandlers.processChargeRefunded(charge);
      // Apart from the ledger posts, which catch their own failures: if the
      // credits cannot be taken back the event fails, and Stripe sends it again.
      await WebhookHandlers.takeBackCreditsOf(charge);
      return;
    }

    // Pillar 1.5 — capture Stripe processing fees as opex_spent. We listen
    // to charge.succeeded (a sibling of invoice.paid) because Stripe only
    // computes the balance_transaction fee on the charge itself.
    if (event.type === 'charge.succeeded') {
      await WebhookHandlers.processChargeSucceeded(event.data.object as Stripe.Charge);
      return;
    }

    // Unhandled event type — log and acknowledge
    logger.info(`[webhook] Unhandled Stripe event type: ${event.type}`);
  }

  /**
   * Put right, straight away, what this event showed: two plans at once, or a
   * charge after a guarantee refund (`paid` is the invoice that may be one).
   * What cannot be finished now stays open for the refund sweep.
   */
  private static async settleCorrections(customer: string | { id: string } | null | undefined, paid?: Stripe.Invoice): Promise<void> {
    const customerId = typeof customer === 'string' ? customer : customer?.id;
    const org = customerId ? await storage.getOrganizationByStripeCustomerId(customerId) : undefined;
    if (!org) return;
    const { noticeChargeAfterGuaranteeRefund, settleOpenCorrections } = await import('./services/refunds/openCorrections');
    if (paid && paid.amount_paid > 0) {
      const { invoiceSubscriptionId } = await import('./stripeClient');
      const subscriptionId = invoiceSubscriptionId(paid);
      if (subscriptionId) await noticeChargeAfterGuaranteeRefund(org, subscriptionId);
    }
    await settleOpenCorrections({ organizationId: org.id });
  }

  /** A refunded credit purchase takes its unused credits with it (services/refunds/refundedCredits.ts). */
  private static async takeBackCreditsOf(charge: Stripe.Charge): Promise<void> {
    const customerId = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id;
    const org = customerId ? await storage.getOrganizationByStripeCustomerId(customerId) : undefined;
    if (!org) return;
    const { takeBackRefundedCredits } = await import('./services/refunds/refundedCredits');
    await takeBackRefundedCredits(org, charge);
  }

  /**
   * A completed checkout whose writes failed: if the organization it names no
   * longer exists (erased while the customer was paying), raise it to the
   * founder and return true, so the event is acknowledged. Otherwise Stripe
   * would retry for days and nothing would say that someone was charged. It
   * cancels nothing: the Stripe account is shared with other products, whose
   * sessions can carry an organizationId of their own. An organization that
   * could not be looked up is not a missing one: false, and Stripe retries.
   */
  private static async raiseCheckoutForErasedOrg(session: Stripe.Checkout.Session): Promise<boolean> {
    const orgId = Number(session.metadata?.organizationId);
    if (!Number.isInteger(orgId) || orgId <= 0) return false;
    try {
      if (await storage.getOrganization(orgId)) return false;
    } catch (err) {
      logger.warn(`[webhook] could not check whether org ${orgId} still exists`, err instanceof Error ? err : undefined);
      return false;
    }
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id ?? null;
    logger.error(`[webhook] checkout ${session.id} completed for org ${orgId}, which no longer exists — nothing written, founder alerted`);
    await storage.createSystemAlert({
      organizationId: null,
      type: 'erased_org_charged',
      severity: 'critical',
      title: `Checkout completed for an organization that no longer exists (#${orgId})`,
      message: subscriptionId
        ? `Checkout ${session.id} opened subscription ${subscriptionId} for organization #${orgId}, which is not in RangeMeridian. If it is an erased customer, cancel the subscription in Stripe now or it will keep charging, and decide on a refund.`
        : `Checkout ${session.id} took a payment for organization #${orgId}, which is not in RangeMeridian. If it is an erased customer, decide on a refund in Stripe.`,
      metadata: { organizationId: orgId, checkoutSessionId: session.id, subscriptionId },
    });
    return true;
  }

  /**
   * Eagerly record the subscription ID when a subscription checkout completes.
   * customer.subscription.updated will handle tier detection, but this ensures
   * stripeSubscriptionId is saved immediately and provides a reliable fallback.
   */
  static async processSubscriptionCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    try {
      const organizationId = session.metadata?.organizationId
        ? parseInt(session.metadata.organizationId, 10)
        : null;

      if (!organizationId) {
        logger.warn('[webhook] subscription checkout missing organizationId metadata');
        return;
      }

      const subscriptionId = typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id;

      if (!subscriptionId) return;

      const { others: alsoRunning, newer } = await WebhookHandlers.otherRunningSubscriptions(session, organizationId, subscriptionId);

      // W1.8: subscription state + the "subscribed" audit row commit
      // atomically. A crash between them used to leave a provisioned org
      // with no history marker (or, worse orderings elsewhere, history
      // without state). Failure rolls both back and propagates so Stripe
      // redelivers.
      await withTransaction(async (tx) => {
        const [orgAfter] = await tx
          .update(organizations)
          .set({
            // This event can arrive after the one of a plan bought later: that one stays.
            stripeSubscriptionId: newer ?? subscriptionId,
            subscriptionStatus: 'active',
            // Back after a plan that ended: nothing of the old one's dunning is left.
            dunningStage: sql`CASE WHEN ${organizations.dunningStage} = 'cancelled' THEN 'none' ELSE ${organizations.dunningStage} END`,
            trialUsed: true, // Mark here, not at checkout creation — abandoned checkouts must not consume the trial
            updatedAt: clock.now(),
          })
          .where(eq(organizations.id, organizationId))
          .returning({
            subscriptionTier: organizations.subscriptionTier,
            billingInterval: organizations.billingInterval,
          });

        // Renoir audit-log: capture the initial "subscribed" event with the
        // priced state. customer.subscription.updated will follow with the
        // tier-resolved row, but having an explicit subscribed marker makes
        // tenure math straightforward.
        await tx.insert(subscriptionHistory).values({
          organizationId,
          eventType: 'subscribed',
          tier: orgAfter?.subscriptionTier ?? null,
          billingInterval: orgAfter?.billingInterval ?? null,
          priceCents: null,
          metadata: {
            stripeSubscriptionId: subscriptionId,
            source: 'webhook:checkout.session.completed',
            // Verification of the consumer's affirmative consent to the
            // automatic-renewal terms (Cal. Bus. & Prof. Code § 17602(a)(6)):
            // which terms version Checkout showed, and the session that
            // carried the consent. Kept with the history row.
            autoRenewalConsent: session.metadata?.auto_renewal_terms_version
              ? { termsVersion: session.metadata.auto_renewal_terms_version, checkoutSessionId: session.id }
              : null,
          } as any,
        });

        // Two plans on one customer: both bill, and we can only follow one.
        // The newer is kept and the older's overlap refunded (founder decision
        // 2026-12-30); this is the work item for that.
        if (alsoRunning.length > 0) {
          const { recordSecondSubscription } = await import('./services/refunds/openCorrections');
          await recordSecondSubscription(tx, { organizationId, subscriptionId, otherSubscriptionIds: alsoRunning, checkoutSessionId: session.id });
        }
      });

      // The acknowledgment the consumer can keep (§ 17602(a)(3)): the terms,
      // the cancellation policy and how to cancel. System lane. Never throws.
      await WebhookHandlers.sendAutoRenewalAcknowledgment(session);

      logger.info(`[webhook] Subscription checkout completed: Org ${organizationId}, sub ${subscriptionId}`);

      // Phase 3 Week 14 — Activation telemetry. Subscription went active =
      // first_payment_processed. Idempotent FIRST-occurrence.
      try {
        const { recordActivationEventAsync } = await import('./services/activation');
        recordActivationEventAsync({
          orgId: organizationId,
          userId: null,
          eventName: 'first_payment_processed',
          eventValue: { stripeSubscriptionId: subscriptionId, source: 'webhook:checkout.session.completed' },
        });
        // Tier 2C — server-side funnel truth. trial_to_paid used to be a
        // client-side PostHog event fired off the ?subscription=success
        // redirect (spoofable, ad-blockable, lost when the tab closed before
        // the redirect landed). The webhook is the only witness of the money
        // actually moving, so the canonical funnel event is recorded HERE.
        // Idempotent first-occurrence via the (org, eventName) unique index.
        recordActivationEventAsync({
          orgId: organizationId,
          userId: null,
          eventName: 'trial_to_paid',
          eventValue: { stripeSubscriptionId: subscriptionId, source: 'webhook:checkout.session.completed' },
        });
      } catch { /* non-fatal */ }

      await WebhookHandlers.sendPlanWelcome(session, organizationId);
    } catch (err) {
      // State-critical failure — propagate so processWebhook releases the
      // claim and Stripe redelivers (a swallowed error here = a customer
      // charged but never provisioned, silently).
      logger.error('[webhook] Error processing subscription checkout', err instanceof Error ? err : undefined);
      throw err;
    }
  }

  /**
   * The customer's other subscriptions that can bill, read from Stripe: the
   * org row names at most one, and the new subscription's own event may
   * already have replaced it there. Never throws: the customer has paid and
   * must be provisioned. If Stripe cannot be read, the row's answer is used.
   * `newer` is a paid one that started after this one, when there is one.
   */
  private static async otherRunningSubscriptions(
    session: Stripe.Checkout.Session,
    organizationId: number,
    subscriptionId: string,
  ): Promise<{ others: string[]; newer?: string }> {
    try {
      const customerId = typeof session.customer === 'string' ? session.customer : session.customer?.id;
      if (!customerId) return { others: [] };
      const { stripeService } = await import('./stripeService');
      const running = (await stripeService.liveSubscriptions(customerId)).filter((s) => subscriptionIsRunning(s.status));
      const mine = running.find((s) => s.id === subscriptionId);
      const others = running.filter((s) => s.id !== subscriptionId);
      const newer = others.filter((s) => s.status === 'active' && (!mine || s.created > mine.created)).sort((a, b) => b.created - a.created)[0];
      return { others: others.map((s) => s.id), newer: newer?.id };
    } catch (err) {
      logger.warn(`[webhook] could not read org ${organizationId}'s other subscriptions from Stripe`, err instanceof Error ? err : undefined);
      const org = await storage.getOrganization(organizationId).catch(() => undefined);
      return { others: org?.stripeSubscriptionId && org.stripeSubscriptionId !== subscriptionId && !planHasEnded(org) ? [org.stripeSubscriptionId] : [] };
    }
  }

  /**
   * "Welcome to your plan", sent when a plan checkout completes. Never throws:
   * the customer has been charged and provisioned by the time this runs.
   *
   * Two things kept it from being right. It read the address from
   * `customer_email` and `metadata.userEmail`; our checkout opens with an
   * existing Stripe customer and sets neither, so nobody ever got it. Stripe
   * puts the address on `customer_details.email`. And it named the plan from
   * the org row, which still holds the OLD plan here: the plan arrives with
   * `customer.subscription.updated`. So the plan is read from the subscription
   * this checkout opened, the way that handler reads it.
   */
  static async sendPlanWelcome(session: Stripe.Checkout.Session, organizationId: number): Promise<void> {
    try {
      const org = await storage.getOrganization(organizationId);
      if (!org) return;
      const { ownerEmailOf } = await import('./services/autopilot/delegationRules');
      const to = session.customer_details?.email || session.customer_email || (await ownerEmailOf(organizationId));
      if (!to) {
        logger.warn(`[webhook] plan welcome not sent: no email address for org ${organizationId}`);
        return;
      }

      // Limits are rendered from TIER_LIMITS, the single source of truth, with
      // unlimited (null) spelled out (roadmap W1.3). `limitsTierFor` folds the
      // legacy solo/operator/empire names; an unknown name folds to free.
      const { TIER_LIMITS, limitsTierFor } = await import('@shared/billing/tier-limits');
      const bought = [await WebhookHandlers.planBoughtIn(session), session.metadata?.auto_renewal_plan, org.subscriptionTier]
        .map(limitsTierFor)
        .find((t) => t !== 'free');
      if (!bought) {
        // "Welcome to Free" would be wrong for someone who just paid.
        logger.warn(`[webhook] plan welcome not sent: the plan org ${organizationId} bought is not known yet`);
        return;
      }
      const planName = bought.charAt(0).toUpperCase() + bought.slice(1);
      const real = TIER_LIMITS[bought];
      const fmt = (n: number | null | undefined): string => (n == null ? 'Unlimited' : n.toLocaleString('en-US'));
      const limits = {
        leads: fmt(real.leads),
        properties: fmt(real.properties),
        // The shared monthly AI allowance, in dollars of included AI
        // (founder decision 2026-10-08) — read from the canonical limit.
        ai: real.aiAllowanceCents == null ? 'Unlimited' : `$${(real.aiAllowanceCents / 100).toFixed(2)} of included AI/month`,
      };

      const { emailService } = await import('./services/emailService');
      await emailService.sendEmail({
        to,
        purpose: 'system',
        organizationId,
        // One welcome per checkout session: a redelivered webhook replays, it does not resend.
        idempotencyKey: `plan-welcome:${session.id}`,
        subject: `Welcome to RangeMeridian ${planName}!`,
        html: `
          <h2>Welcome to RangeMeridian ${planName}!</h2>
          <p>Your subscription is now active. Here's what's included in your plan:</p>
          <ul>
            <li><strong>Leads:</strong> ${limits.leads}</li>
            <li><strong>Properties:</strong> ${limits.properties}</li>
            <li><strong>Included AI:</strong> ${limits.ai}</li>
          </ul>
          <p><a href="${appOrigin()}">Go to your dashboard</a></p>
          <p>— The RangeMeridian Team</p>
        `,
        text: `Welcome to RangeMeridian ${planName}!\n\nYour plan includes:\n- Leads: ${limits.leads}\n- Properties: ${limits.properties}\n- Included AI: ${limits.ai}\n\nGo to your dashboard: ${appOrigin()}`,
      });
      logger.info(`[webhook] plan welcome sent for org ${organizationId} (${planName})`);
    } catch (err) {
      logger.warn('[webhook] plan welcome not sent', err instanceof Error ? err : undefined);
    }
  }

  /** The plan on the subscription a checkout opened, or null when Stripe cannot say. */
  private static async planBoughtIn(session: Stripe.Checkout.Session): Promise<string | null> {
    const id = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
    if (!id) return null;
    try {
      const stripe = await getUncachableStripeClient();
      const subscription = await stripe.subscriptions.retrieve(id, { expand: ['items.data.price.product'] });
      const price = subscription.items.data[0]?.price;
      const { tierForStripePriceId } = await import('@shared/billing/tier-pricing');
      return (price?.product as Stripe.Product | undefined)?.metadata?.tier || tierForStripePriceId(price?.id);
    } catch (err) {
      logger.warn('[webhook] could not read the plan a checkout bought', err instanceof Error ? err : undefined);
      return null;
    }
  }

  /**
   * invoice.upcoming — Stripe's pre-renewal notice, fired N days before a
   * subscription renews (N is the Dashboard's "Upcoming invoice" lead time;
   * set it to 7+ days there). ToS §5 promises customers a renewal reminder
   * and 940 CMR 38 (MA auto-renewal regulation) expects notice with clear
   * cancellation instructions — this handler is what keeps that promise.
   * System-lane email (platform sender): renewal date, amount, and the
   * self-serve cancel path. Never throws — a reminder failure must not
   * poison webhook processing.
   */
  static async sendAutoRenewalAcknowledgment(session: Stripe.Checkout.Session): Promise<void> {
    try {
      const m = session.metadata ?? {};
      const to = session.customer_details?.email || session.customer_email || null;
      if (!m.auto_renewal_terms_version || !to) return;
      const priceCents = Number(m.auto_renewal_price_cents);
      const interval = m.auto_renewal_interval === 'year' ? 'year' : m.auto_renewal_interval === 'month' ? 'month' : null;
      if (!interval || !Number.isFinite(priceCents)) return;
      const { autoRenewalTermsText, autoRenewalAcknowledgment } = await import('@shared/billing/autoRenewalTerms');
      const termsText = autoRenewalTermsText({
        planName: m.auto_renewal_plan || 'RangeMeridian',
        priceCents,
        interval,
        currency: m.auto_renewal_currency || 'usd',
        trialDays: Number(m.auto_renewal_trial_days) || 0,
      });
      const ack = autoRenewalAcknowledgment({ termsText, appUrl: appOrigin() });
      const { emailService } = await import('./services/emailService');
      const organizationId = Number(m.organizationId) || undefined;
      // One acknowledgment per checkout session: a redelivered webhook replays, it does not resend.
      await emailService.sendEmail({ to, subject: ack.subject, html: ack.html, text: ack.text, purpose: 'system', organizationId, idempotencyKey: `auto-renewal-ack:${session.id}` });
    } catch (err) {
      logger.warn('[webhook] auto-renewal acknowledgment not sent', err instanceof Error ? err : undefined);
    }
  }

  static async processUpcomingRenewal(invoice: Stripe.Invoice): Promise<void> {
    try {
      const customerId =
        typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      const to =
        invoice.customer_email ||
        (org as { billingEmail?: string | null } | undefined)?.billingEmail ||
        null;
      if (!to) {
        logger.info(`[webhook] invoice.upcoming: no email for customer ${customerId} — reminder skipped`);
        return;
      }

      const amount = ((invoice.amount_due ?? 0) / 100).toLocaleString('en-US', {
        style: 'currency',
        currency: (invoice.currency || 'usd').toUpperCase(),
      });
      const renewsAtMs =
        (invoice.next_payment_attempt ?? (invoice as { period_end?: number }).period_end ?? 0) * 1000;
      const renewsOn = renewsAtMs
        ? new Date(renewsAtMs).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
        : 'your next billing date';
      const appUrl = appOrigin();
      const billingUrl = `${appUrl}/settings?tab=billing`;

      const { emailService } = await import('./services/emailService');
      await emailService.sendEmail({
        to,
        subject: `Your RangeMeridian subscription renews on ${renewsOn}`,
        html: `
          <h2>Your RangeMeridian subscription renews soon</h2>
          <p>This is a reminder that your RangeMeridian subscription will renew automatically on
          <strong>${renewsOn}</strong> for <strong>${amount}</strong>, charged to your payment
          method on file.</p>
          <p>No action is needed to continue. If you'd like to make a change, you can manage
          or cancel your subscription any time — it takes effect at the end of the current
          billing period, with no calls and no forms:</p>
          <p><a href="${billingUrl}">Manage subscription</a></p>
          <p>Questions? Just reply to this email.</p>
          <p>— The RangeMeridian Team</p>
        `,
        text: `Your RangeMeridian subscription renews automatically on ${renewsOn} for ${amount}, charged to your payment method on file.\n\nNo action is needed to continue. To manage or cancel (effective at the end of the current period): ${billingUrl}\n\nQuestions? Just reply to this email.\n— The RangeMeridian Team`,
      });
      logger.info(`[webhook] Renewal reminder sent to ${to} (renews ${renewsOn}, ${amount})`);
    } catch (err) {
      logger.warn(
        '[webhook] Could not send renewal reminder (invoice.upcoming)',
        err instanceof Error ? err : undefined,
      );
    }
  }

  static async processPaymentFailed(invoice: Stripe.Invoice): Promise<void> {
    try {
      const customerId = typeof invoice.customer === 'string' 
        ? invoice.customer 
        : invoice.customer?.id;
      
      if (!customerId) {
        logger.error('No customer ID on failed invoice');
        return;
      }

      // Find org by stripe customer ID
      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) {
        logger.info(`No organization found for Stripe customer: ${customerId}`);
        return;
      }

      // Was `(invoice as any).subscription`, which is not a field in the pinned
      // API version — Stripe moved it under parent.subscription_details. It was
      // always undefined, so every dunning row recorded '' for the subscription.
      const { invoiceSubscriptionId } = await import('./stripeClient');
      const subscriptionId = invoiceSubscriptionId(invoice);

      // The org is found by CUSTOMER, and a customer can hold more than one
      // subscription (risk-money audit M1, the #1138 audit's note 1). A
      // payment failure on a subscription the org does not run on must not
      // start dunning it: the subscription it does run on is paying fine,
      // and dunning would escalate an org over a failure that is not its
      // plan's. Mirrors the pause/resume guard (#1226). An invoice naming no
      // subscription is not judged here — there is nothing to compare.
      if (org.stripeSubscriptionId && subscriptionId && org.stripeSubscriptionId !== subscriptionId) {
        logger.warn(
          `[webhook] payment failed on subscription ${subscriptionId}, but org ${org.id} runs on ${org.stripeSubscriptionId} — not dunning`,
          { metadata: { orgId: org.id, subscriptionId, currentSubscriptionId: org.stripeSubscriptionId } },
        );
        return;
      }

      const { dunningService } = await import('./services/dunning');
      await dunningService.handlePaymentFailed(
        org.id,
        invoice.id,
        subscriptionId,
        invoice.amount_due,
        invoice.attempt_count || 1
      );

      logger.info(`Payment failed processed: Org ${org.id}, Invoice ${invoice.id}, Amount: $${invoice.amount_due / 100}`);
    } catch (err) {
      logger.error('Error processing payment failed', err instanceof Error ? err : undefined);
      // State-critical (risk-money audit M7): rethrow so processWebhook
      // releases the claim and Stripe redelivers. Best-effort side effects
      // above keep their own inner catch.
      throw err;
    }
  }

  static async processPaymentSucceeded(invoice: Stripe.Invoice): Promise<void> {
    try {
      const customerId = typeof invoice.customer === 'string' 
        ? invoice.customer 
        : invoice.customer?.id;
      
      if (!customerId) {
        return;
      }

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) {
        return;
      }

      // Referral market-match terms (founder decision 2026-09-01): a paid
      // invoice is the referee's reward moment and starts the referrer's
      // 30-day retention clock. Idempotent inside markReferralPaid — Stripe
      // redelivery, duplicate events, and later invoices are no-ops.
      // Best-effort: never lets a referral error 5xx the webhook.
      try {
        const { markReferralPaid } = await import('./services/referralReward');
        await markReferralPaid(org.id);
      } catch (err) {
        logger.warn('[webhook] referral paid-marking failed (non-fatal)', {
          metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
        });
      }

      // W3 creator revenue share: a PAID invoice of a customer who signed up
      // through a creator's code is one conversion (idempotent on the invoice
      // id; $0 invoices are not conversions). Never fails the webhook.
      await WebhookHandlers.recordCreatorConversionFor(org.id, invoice);

      // Only process if org was in dunning
      if (org.dunningStage && org.dunningStage !== 'none') {
        const { dunningService } = await import('./services/dunning');
        await dunningService.handlePaymentSucceeded(
          org.id,
          invoice.id,
          invoice.amount_paid
        );

        logger.info(`Payment succeeded, dunning resolved: Org ${org.id}, Amount: $${invoice.amount_paid / 100}`);
      }
      await notePaymentAfterPlanEnd(org.id, invoice);
    } catch (err) {
      logger.error('Error processing payment succeeded', err instanceof Error ? err : undefined);
      // State-critical (risk-money audit M7): rethrow so processWebhook
      // releases the claim and Stripe redelivers. Best-effort side effects
      // above keep their own inner catch.
      throw err;
    }
  }

  static async processSubscriptionCancelled(subscription: Stripe.Subscription): Promise<void> {
    try {
      const customerId = typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;

      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // An erasure cancelled this one (founder ruling 17) and is deleting the
      // org right now. Writing history rows into it would block the last
      // delete, and the email below tells its owner their data is preserved.
      // orgDeletion.ts records the end on the org row itself.
      if (subscription.cancellation_details?.comment === ORG_ERASURE_CANCELLATION_COMMENT) {
        logger.info(`[webhook] subscription ${subscription.id} was cancelled by the erasure of org ${org.id} — nothing to apply`);
        return;
      }

      const endedAt = subscription.ended_at ? new Date(subscription.ended_at * 1000) : undefined;

      // The org is found by CUSTOMER, and a customer can hold more than one
      // subscription (risk-money audit M1). When the org names a different
      // one, this deletion is of a subscription it no longer runs on: ending
      // it must not put a paying org on the free tier.
      if (org.stripeSubscriptionId && org.stripeSubscriptionId !== subscription.id) {
        logger.warn(
          `[webhook] subscription ${subscription.id} ended, but org ${org.id} runs on ${org.stripeSubscriptionId} — not downgrading`,
          { metadata: { orgId: org.id, endedSubscriptionId: subscription.id, currentSubscriptionId: org.stripeSubscriptionId } },
        );
        // Its own unpaid bill is still written off: this event can arrive
        // after the customer has bought a new plan.
        await withTransaction((tx) => recordBillsOfEndedPlan(tx, { organizationId: org.id, subscriptionId: subscription.id, endedAt }));
        await writeOffUnpaidBills(org.id, subscription.id);
        return;
      }

      const previousTier = org.subscriptionTier || 'free';

      // W1.8: downgrade + both audit rows commit atomically. A crash
      // mid-sequence used to leave an org on the free tier with no cancel
      // event and no lifecycle history — tenure/churn math silently wrong.
      // Answers false when this end is already on record: a customer who
      // cancels while behind on payment is moved to Free on the spot, and
      // Stripe's own event for it follows.
      const firstTime = await withTransaction(async (tx) => {
        await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, org.id)).for('update');
        const [onRecord] = await tx
          .select({ id: subscriptionHistory.id })
          .from(subscriptionHistory)
          .where(and(
            eq(subscriptionHistory.organizationId, org.id),
            eq(subscriptionHistory.eventType, 'canceled'),
            sql`${subscriptionHistory.metadata}->>'stripeSubscriptionId' = ${subscription.id}`,
            sql`${subscriptionHistory.metadata}->>'source' = 'webhook:customer.subscription.deleted'`,
          ))
          .limit(1);
        // Update org to free tier
        await tx
          .update(organizations)
          .set({
            subscriptionTier: 'free',
            subscriptionStatus: 'cancelled',
            stripeSubscriptionId: null,
            // Out of dunning, and the 90-day borrower wind-down starts unless
            // it already has (a dunning or refund cancel ends the plan here
            // before Stripe's own deletion event arrives).
            ...planEndedPatch(org),
            updatedAt: clock.now(),
          })
          .where(eq(organizations.id, org.id));
        await closeOpenDunningEvents(tx, org.id);
        if (onRecord) return false;
        await recordBillsOfEndedPlan(tx, { organizationId: org.id, subscriptionId: subscription.id, endedAt });

        // Log the subscription end. A trial that ended without paying is a
        // trial_end, not a cancel: churn counts cancels, and counting trial
        // exits overstated it (DEFECT-0149).
        await tx.insert(subscriptionEvents).values({
          organizationId: org.id,
          eventType: org.subscriptionStatus === 'trialing' ? SUBSCRIPTION_EVENT.trialEnd : SUBSCRIPTION_EVENT.cancel,
          fromTier: previousTier,
          toTier: null,
        });

        // Renoir audit-log: priced lifecycle history for reactivation context.
        await tx.insert(subscriptionHistory).values({
          organizationId: org.id,
          eventType: 'canceled',
          tier: previousTier,
          billingInterval: org.billingInterval || null,
          priceCents: null,
          metadata: {
            stripeSubscriptionId: subscription.id,
            source: 'webhook:customer.subscription.deleted',
          } as any,
        });
        return true;
      });
      const { writtenOffCents } = await writeOffUnpaidBills(org.id, subscription.id);
      if (!firstTime) return;
      // Dunning's last step has already closed them, and raised the one that says the plan ended.
      if (!planHasEnded(org)) await closePaymentAlerts(org.id);

      // Send cancellation confirmation email
      try {
        // An unpaid plan was moved to Free a week before it ended.
        const planName = previousTier === 'free' ? 'RangeMeridian' : `RangeMeridian ${previousTier}`;
        const writtenOff = writtenOffCents
          ? `Your unpaid bill of $${(writtenOffCents / 100).toFixed(2)} was written off. You won't be charged for it.`
          : null;
        const { emailService } = await import('./services/emailService');
        const { users } = await import('@shared/models/auth');
        const { eq } = await import('drizzle-orm');
        const [owner] = await db.select({ email: users.email }).from(users).where(eq(users.id, org.ownerId)).limit(1);
        if (owner?.email) {
          await emailService.sendEmail({
            to: owner.email,
            subject: 'Your RangeMeridian subscription has been cancelled',
            html: `
              <h2>Subscription Cancelled</h2>
              <p>Your ${planName} subscription has been cancelled. Your account has been moved to the Free tier.</p>
              ${writtenOff ? `<p>${writtenOff}</p>` : ''}
              <p>Your data is preserved — you can re-subscribe at any time to pick up where you left off.</p>
              <p><a href="${appOrigin()}/settings">Re-subscribe</a></p>
              <p>— The RangeMeridian Team</p>
            `,
            text: `Your ${planName} subscription has been cancelled. Your account has been moved to the Free tier.\n\n${writtenOff ? `${writtenOff}\n\n` : ''}Your data is preserved — re-subscribe any time: ${appOrigin()}/settings\n\n— The RangeMeridian Team`,
          });
        }
      } catch (emailErr) {
        logger.warn('[webhook] Could not send cancellation confirmation email', emailErr instanceof Error ? emailErr : undefined);
      }

      // Tier 2C — cancellation_reason_ask at T+0 (the template's trigger).
      // Only fires when the customer cancelled OUTSIDE the in-app flow (the
      // in-app cancellation dialog already collects the reason into
      // churn_reasons — asking again would be tone-deaf). Once-only per org
      // via dispatchLifecycleOnce; the daily lifecycle_dispatch sweep is the
      // catch-up if this inline dispatch fails. Best-effort, never blocks
      // the webhook ack.
      try {
        const { churnReasons } = await import('@shared/schema');
        const { users } = await import('@shared/models/auth');
        const { eq } = await import('drizzle-orm');
        const [existingReason] = await db
          .select({ id: churnReasons.id })
          .from(churnReasons)
          .where(eq(churnReasons.organizationId, org.id))
          .limit(1);
        if (!existingReason) {
          const [ownerUser] = await db
            .select({ id: users.id, email: users.email })
            .from(users)
            .where(eq(users.id, org.ownerId))
            .limit(1);
          if (ownerUser?.email) {
            const { dispatchLifecycleOnce } = await import('./jobs/lifecycleDispatch');
            await dispatchLifecycleOnce({
              templateKey: 'cancellation_reason_ask',
              organizationId: org.id,
              recipientEmail: ownerUser.email,
              userId: ownerUser.id,
              metadata: { trigger: 'webhook:customer.subscription.deleted' },
            });
          }
        }
      } catch (askErr) {
        logger.warn('[webhook] cancellation_reason_ask dispatch failed', askErr instanceof Error ? askErr : undefined);
      }

      // Magnus §1 — ML training: capture org's last-30-day usage snapshot
      // at churn so we have a (features → churned) row to train a churn
      // model on later. Fire-and-forget; never blocks webhook ack.
      try {
        const { recordSnapshotAsync } = await import('./services/mlSnapshots');
        const usage = await db.execute(sql`
          SELECT
            (SELECT COUNT(*)::int FROM leads
              WHERE organization_id = ${org.id}
                AND created_at > NOW() - INTERVAL '30 days') AS "leadsCreated30d",
            (SELECT COUNT(*)::int FROM properties
              WHERE organization_id = ${org.id}
                AND created_at > NOW() - INTERVAL '30 days') AS "propertiesCreated30d",
            (SELECT COUNT(*)::int FROM deals
              WHERE organization_id = ${org.id}
                AND created_at > NOW() - INTERVAL '30 days') AS "dealsCreated30d",
            (SELECT COUNT(*)::int FROM deals
              WHERE organization_id = ${org.id}
                AND status = 'closed'
                AND updated_at > NOW() - INTERVAL '30 days') AS "dealsClosed30d"
        `);
        const usageRow = (usage.rows ?? (usage as any) ?? [])[0] ?? {};

        recordSnapshotAsync({
          snapshotType: 'churn_outcome',
          subjectType: 'org',
          subjectId: String(org.id),
          orgId: org.id,
          decisionAt: clock.now(),
          outcomeAt: clock.now(),
          features: {
            previousTier,
            billingInterval: org.billingInterval ?? null,
            ageDays: org.createdAt
              ? Math.round((clock.nowMs() - new Date(org.createdAt as any).getTime()) / 86400000)
              : null,
            leadsCreated30d: Number(usageRow.leadsCreated30d ?? 0),
            propertiesCreated30d: Number(usageRow.propertiesCreated30d ?? 0),
            dealsCreated30d: Number(usageRow.dealsCreated30d ?? 0),
            dealsClosed30d: Number(usageRow.dealsClosed30d ?? 0),
          },
          labels: {
            outcome: 'churned',
            stripeSubscriptionId: subscription.id,
            cancelledAt: clock.now().toISOString(),
            // Reason will be backfilled via metadata when the exit-survey
            // (churn_reasons) row is recorded.
          },
        });
      } catch { /* non-fatal */ }

      logger.info(`Subscription cancelled: Org ${org.id}`);
    } catch (err) {
      // State-critical failure — propagate for claim release + Stripe retry.
      // (The email/survey/ML blocks above swallow their own errors; only the
      // downgrade transaction can land here.)
      logger.error('Error processing subscription cancelled', err instanceof Error ? err : undefined);
      throw err;
    }
  }

  /** That subscription, or null when it does not run any more. A failed read throws, and the event is delivered again. */
  private static async runningSubscriptionById(id: string): Promise<Stripe.Subscription | null> {
    try {
      const found = await (await getUncachableStripeClient()).subscriptions.retrieve(id);
      return subscriptionIsRunning(found.status) ? found : null;
    } catch (err) {
      if (isResourceMissing(err)) return null;
      throw err;
    }
  }

  /**
   * Handle subscription plan changes (upgrades/downgrades, status changes).
   */
  static async processSubscriptionUpdated(event: Stripe.Subscription): Promise<void> {
    try {
      const customerId = typeof event.customer === 'string'
        ? event.customer
        : event.customer?.id;

      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // Stripe delivers late and out of order, so an event saying "active" can
      // arrive after the subscription ended and would hand out a paid plan
      // for nothing. What is applied is what Stripe says now. A read that
      // fails throws, and the event is delivered again.
      const subscription = TERMINAL_SUBSCRIPTION_STATUSES.has(event.status)
        ? event
        : await (await getUncachableStripeClient()).subscriptions.retrieve(event.id);
      const isOver = TERMINAL_SUBSCRIPTION_STATUSES.has(subscription.status);

      // A plan that has ended comes back only with a subscription that is paid
      // up, and one suspended for non-payment only when the payment is made.
      const ended = planHasEnded(org);
      // The customer cancelled in Stripe's billing portal while behind on
      // payment: the plan ends now, as it does from our own Cancel button
      // (founder decision 2026-12-30). A date the founder set through Atlas stands.
      if (
        !ended &&
        org.stripeSubscriptionId === subscription.id &&
        subscriptionIsBehind(subscription.status) &&
        cancelsAtPeriodEnd(subscription) &&
        !subscription.metadata?.atlas_cancel_reason &&
        (await endUnpaidPlanNow(org.id, subscription))
      ) {
        logger.info(`[webhook] org ${org.id} cancelled while behind on payment — plan ended, unpaid bill written off`);
        return;
      }
      if ((ended || (org.subscriptionStatus === 'suspended' && !isOver)) && !subscriptionIsPaidUp(subscription.status)) {
        logger.info(`[webhook] ${subscription.status} subscription ${subscription.id} does not bring back org ${org.id}'s ${org.subscriptionStatus} plan`);
        return;
      }
      // The plan ended here but this very subscription still runs: a
      // guarantee refund whose cancellation Stripe did not confirm. It must
      // not put a refunded customer back on a paid plan unnoticed. (An unpaid
      // plan still has its dunning clock: there, paid up means it comes back.)
      if (ended && org.stripeSubscriptionId === subscription.id && !org.dunningStartedAt) {
        logger.error(`[webhook] subscription ${subscription.id} is ${subscription.status}, but org ${org.id}'s plan on it has ended — not applied, founder alerted`);
        await raiseEndedPlanStillBilling(org, subscription.id);
        return;
      }

      // An update to a DIFFERENT subscription than the one the org runs on,
      // when that subscription is ending or never started, must not overwrite
      // the live one's id, status or tier (risk-money audit M1). A different
      // subscription that is itself live still takes over: that is a
      // re-subscription whose predecessor's deletion has not arrived yet.
      if (
        org.stripeSubscriptionId &&
        org.stripeSubscriptionId !== subscription.id &&
        ['canceled', 'incomplete_expired', 'incomplete'].includes(subscription.status)
      ) {
        logger.warn(
          `[webhook] ${subscription.status} subscription ${subscription.id} is not org ${org.id}'s current ${org.stripeSubscriptionId} — not applied`,
          { metadata: { orgId: org.id, subscriptionId: subscription.id, currentSubscriptionId: org.stripeSubscriptionId } },
        );
        return;
      }

      // The plan they run on has ended, told as an update: the same end as a
      // deletion, on record once whichever comes first.
      if (subscription.status === 'canceled' && org.stripeSubscriptionId === subscription.id) {
        await WebhookHandlers.processSubscriptionCancelled(subscription);
        return;
      }

      // Two plans at once: this one runs, and so does the one the org is on.
      // The newer is kept (founder decision 2026-12-30), so an event about the
      // older one must not take the org back to it. Either way the pair is
      // written down to be put right.
      const other =
        org.stripeSubscriptionId && org.stripeSubscriptionId !== subscription.id && subscriptionIsRunning(subscription.status)
          ? await WebhookHandlers.runningSubscriptionById(org.stripeSubscriptionId)
          : null;
      if (other && !ended && subscriptionIsPaidUp(other.status) && other.created > subscription.created) {
        logger.warn(`[webhook] subscription ${subscription.id} is older than org ${org.id}'s ${other.id}, which also runs — not applied`);
        const { recordSecondSubscription } = await import('./services/refunds/openCorrections');
        await withTransaction((tx) => recordSecondSubscription(tx, { organizationId: org.id, subscriptionId: other.id, otherSubscriptionIds: [subscription.id] }));
        return;
      }

      // Founder decision 2026-10-08: a grandfathered credit pool (existing
      // Scale orgs keep 8,000) lasts until the CURRENT period's end — stamp it
      // the first time a subscription event tells us that date.
      try {
        const { subscriptionPeriod } = await import('./stripeClient');
        const period = subscriptionPeriod(subscription);
        const { stampGrandfatherPeriodEnd } = await import('./services/creditPoolGrandfather');
        await stampGrandfatherPeriodEnd(org.id, period ? new Date(period.end * 1000) : null);
      } catch (err) {
        logger.warn('[webhook] credit-pool grandfather stamp skipped (non-fatal)', {
          metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
        });
      }

      // Determine tier from product metadata, with a price-ID fallback
      // (roadmap W1.2): metadata-only resolution stranded paying customers on
      // free entitlements whenever `product.metadata.tier` was unset — and
      // MRR (summed from subscriptionTier) undercounted them. The price the
      // customer actually paid is the ground truth; map it back through the
      // same STRIPE_PRICE_* env vars checkout uses.
      const priceId = subscription.items?.data?.[0]?.price?.id;
      let newTier: string | undefined;

      if (priceId) {
        const stripe = await getUncachableStripeClient();
        const { tier, source } = await tierForStripePrice(stripe, priceId);
        newTier = tier ?? undefined;
        if (source === 'price_id') {
          logger.warn(
            `[webhook] product.metadata.tier missing for price ${priceId} — resolved tier "${tier}" from the price-ID mapping. Fix the Stripe product metadata.`,
          );
        } else if (source === 'none') {
          logger.error(
            `[webhook] cannot resolve tier for price ${priceId}: no product metadata AND no STRIPE_PRICE_* mapping — org ${org.id} tier NOT updated`,
          );
        }
      }

      const updates: Record<string, any> = {
        subscriptionStatus: storedSubscriptionStatus(subscription.status),
        stripeSubscriptionId: subscription.id,
      };
      // Back on a paid plan after one that ended: nothing of the old one's dunning is left.
      if (org.dunningStage === 'cancelled' && subscriptionIsPaidUp(subscription.status)) {
        Object.assign(updates, { dunningStage: 'none', dunningStartedAt: null, lastPaymentFailedAt: null });
      }
      // A subscription that ENDS through an update (status → canceled) ends
      // the plan like a deletion does: borrower wind-down (ruling #3), no dunning.
      if (isOver) {
        Object.assign(updates, planEndedPatch(org));
      }

      // Capture the priced state from Stripe for the audit log.
      const priceUnitAmount =
        subscription.items?.data?.[0]?.price?.unit_amount ?? null;
      const recurringInterval =
        subscription.items?.data?.[0]?.price?.recurring?.interval ?? null;
      const billingIntervalLabel =
        recurringInterval === 'year' ? 'yearly'
          : recurringInterval === 'month' ? 'monthly'
          : null;

      // Nothing else writes the org's interval, and it defaults to 'monthly':
      // without this a yearly subscriber never gets the annual renewal notice
      // (annualRenewalNotice.ts reads this column). An interval we do not sell
      // leaves the stored value alone.
      if (billingIntervalLabel) {
        updates.billingInterval = billingIntervalLabel;
      }

      const previousTier = org.subscriptionTier;
      // An unfinished first payment, or a subscription that is over, sells nothing.
      if (!subscriptionIsRunning(subscription.status)) {
        newTier = undefined;
      }
      if (newTier) {
        updates.subscriptionTier = newTier;
      }
      const tierChanged = !!newTier && previousTier !== newTier;

      // W1.8: state + audit rows commit atomically. The old ordering wrote
      // both audit rows BEFORE updateOrganization — a crash between them
      // recorded a tier change that never happened.
      await withTransaction(async (tx) => {
        // Only while the org is still on the subscription this was worked out
        // for. If a newer plan was applied meanwhile, the event fails and
        // Stripe sends it again, to be read against that.
        const applied = await tx
          .update(organizations)
          .set({ ...updates, updatedAt: clock.now() })
          .where(
            and(
              eq(organizations.id, org.id),
              org.stripeSubscriptionId ? eq(organizations.stripeSubscriptionId, org.stripeSubscriptionId) : isNull(organizations.stripeSubscriptionId),
            ),
          )
          .returning({ id: organizations.id });
        if (applied.length === 0) throw new Error(`org ${org.id} moved to another subscription while ${subscription.id} was being applied`);
        if (other) {
          const { recordSecondSubscription } = await import('./services/refunds/openCorrections');
          await recordSecondSubscription(tx, { organizationId: org.id, subscriptionId: subscription.id, otherSubscriptionIds: [other.id] });
        }
        if (isOver) {
          await closeOpenDunningEvents(tx, org.id);
          await recordBillsOfEndedPlan(tx, {
            organizationId: org.id,
            subscriptionId: subscription.id,
            endedAt: subscription.ended_at ? new Date(subscription.ended_at * 1000) : undefined,
          });
        }

        if (tierChanged) {
          await tx.insert(subscriptionEvents).values({
            organizationId: org.id,
            eventType: SUBSCRIPTION_EVENT.change,
            fromTier: previousTier,
            toTier: newTier!,
          });

          // Renoir audit-log: classify as reactivated when the org was on
          // the free/cancelled side and is moving to a paid tier; otherwise
          // it's a tier change (up or down).
          const wasInactive =
            !previousTier ||
            previousTier === 'free' ||
            org.subscriptionStatus === 'cancelled';
          await tx.insert(subscriptionHistory).values({
            organizationId: org.id,
            eventType: wasInactive ? 'reactivated' : 'tier_changed',
            tier: newTier!,
            billingInterval: billingIntervalLabel,
            priceCents: priceUnitAmount,
            metadata: {
              stripeSubscriptionId: subscription.id,
              fromTier: previousTier ?? null,
              source: 'webhook:customer.subscription.updated',
            } as any,
          });
        }
      });
      if (isOver) {
        await closePaymentAlerts(org.id);
        await writeOffUnpaidBills(org.id, subscription.id);
      }
      logger.info(`[webhook] Subscription updated: Org ${org.id}, Status: ${subscription.status}${newTier ? `, Tier: ${newTier}` : ''}`);

      // Founder notification: new paid signup or upgrade
      if (newTier && newTier !== 'free' && subscription.status === 'active') {
        const isUpgrade = org.subscriptionTier !== 'free' && org.subscriptionTier !== newTier;
        const isNewPaid = org.subscriptionTier === 'free' || !org.subscriptionTier;
        if (isNewPaid || isUpgrade) {
          await storage.createSystemAlert({
            organizationId: null as any, // Platform-wide alert for founder
            type: 'new_subscriber',
            severity: 'info',
            title: isUpgrade ? `Upgrade: ${org.name}` : `New subscriber: ${org.name}`,
            message: isUpgrade
              ? `${org.name} upgraded from ${org.subscriptionTier} → ${newTier}.`
              : `${org.name} converted to the ${newTier} plan.`,
            metadata: { organizationId: org.id, fromTier: org.subscriptionTier, toTier: newTier },
          });
        }
      }
    } catch (err) {
      // State-critical failure — propagate for claim release + Stripe retry.
      logger.error('Error processing subscription updated', err instanceof Error ? err : undefined);
      throw err;
    }
  }

  /**
   * Handle trial ending soon (3 days before trial ends).
   */
  static async processTrialWillEnd(subscription: Stripe.Subscription): Promise<void> {
    try {
      const customerId = typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;

      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // Create a system alert for the org
      await storage.createSystemAlert({
        organizationId: org.id,
        type: 'trial_ending',
        severity: 'warning',
        title: 'Your trial is ending soon',
        message: `Your trial ends on ${new Date((subscription.trial_end || 0) * 1000).toLocaleDateString()}. Upgrade to keep access to all features.`,
        metadata: {
          trialEnd: subscription.trial_end,
          subscriptionId: subscription.id,
        },
      });

      logger.info(`[webhook] Trial ending soon alert created: Org ${org.id}`);
    } catch (err) {
      logger.error('Error processing trial_will_end', err instanceof Error ? err : undefined);
    }
  }

  static async processSubscriptionPaused(subscription: Stripe.Subscription): Promise<void> {
    try {
      const customerId = typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;

      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // The org is found by CUSTOMER, and a customer can hold more than one
      // subscription (risk-money audit M1, the #1138 audit's note 1). A
      // pause of a subscription the org does not run on must not change the
      // org: a pause would make a paying org read-only (subscriptionPauseGate
      // and orgActRefusal), and a
      // resume would unlock an org that paused the one it does run on.
      if (org.stripeSubscriptionId && org.stripeSubscriptionId !== subscription.id) {
        logger.warn(
          `[webhook] subscription ${subscription.id} paused, but org ${org.id} runs on ${org.stripeSubscriptionId} — not applied`,
          { metadata: { orgId: org.id, subscriptionId: subscription.id, currentSubscriptionId: org.stripeSubscriptionId } },
        );
        return;
      }

      // Tahoe E11 — Stripe attaches the resumes_at on subscription.pause_collection.
      // Bind the org-level pause window so middleware can 402 mutations and the
      // resumeExpiredPauses worker has a target to compare against. Idempotent:
      // re-firing the event with the same window is a no-op write.
      const pauseCollection = (subscription as any).pause_collection as
        | { resumes_at?: number | null; behavior?: string }
        | null
        | undefined;
      const resumesAtUnix = pauseCollection?.resumes_at ?? null;
      const subscriptionPauseEndsAt = resumesAtUnix
        ? new Date(resumesAtUnix * 1000)
        : null;

      await storage.updateOrganization(org.id, {
        subscriptionStatus: 'paused',
        subscriptionPaused: true,
        // Preserve the originally-elected `subscriptionPausedAt` if already
        // set by the /api/subscription/pause route — webhook redelivery
        // shouldn't reset the clock. New pauses default to now().
        ...(org.subscriptionPausedAt ? {} : { subscriptionPausedAt: clock.now() }),
        ...(subscriptionPauseEndsAt ? { subscriptionPauseEndsAt } : {}),
      });

      await storage.logSubscriptionEvent({
        organizationId: org.id,
        eventType: SUBSCRIPTION_EVENT.pause,
        fromTier: org.subscriptionTier || 'free',
        toTier: null,
      });

      logger.info(`[webhook] Subscription paused: Org ${org.id} (resumes_at=${resumesAtUnix ?? 'null'})`);
    } catch (err) {
      logger.error('Error processing subscription paused', err instanceof Error ? err : undefined);
      // State-critical (risk-money audit M7): rethrow so processWebhook
      // releases the claim and Stripe redelivers. Best-effort side effects
      // above keep their own inner catch.
      throw err;
    }
  }

  static async processSubscriptionResumed(subscription: Stripe.Subscription): Promise<void> {
    try {
      const customerId = typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;

      if (!customerId) return;

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // The org is found by CUSTOMER, and a customer can hold more than one
      // subscription (risk-money audit M1, the #1138 audit's note 1). A
      // resume of a subscription the org does not run on must not change the
      // org: a pause would make a paying org read-only (subscriptionPauseGate
      // and orgActRefusal), and a
      // resume would unlock an org that paused the one it does run on.
      if (org.stripeSubscriptionId && org.stripeSubscriptionId !== subscription.id) {
        logger.warn(
          `[webhook] subscription ${subscription.id} resumed, but org ${org.id} runs on ${org.stripeSubscriptionId} — not applied`,
          { metadata: { orgId: org.id, subscriptionId: subscription.id, currentSubscriptionId: org.stripeSubscriptionId } },
        );
        return;
      }

      await storage.updateOrganization(org.id, {
        subscriptionStatus: 'active',
        // Tahoe E11 — clear the org-level pause guard. The mutation
        // middleware reads `subscriptionPaused`; auto-resume must flip
        // it back atomically with the status change.
        subscriptionPaused: false,
        subscriptionPausedAt: null,
        subscriptionPauseEndsAt: null,
        subscriptionPauseReason: null,
      });

      await storage.logSubscriptionEvent({
        organizationId: org.id,
        eventType: SUBSCRIPTION_EVENT.resume,
        fromTier: org.subscriptionTier || 'free',
        toTier: null,
      });

      logger.info(`[webhook] Subscription resumed: Org ${org.id}`);
    } catch (err) {
      logger.error('Error processing subscription resumed', err instanceof Error ? err : undefined);
      // State-critical (risk-money audit M7): rethrow so processWebhook
      // releases the claim and Stripe redelivers. Best-effort side effects
      // above keep their own inner catch.
      throw err;
    }
  }

  static async processInvoicePaid(invoice: Stripe.Invoice): Promise<void> {
    try {
      const customerId = typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;

      if (!customerId) {
        return;
      }

      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) {
        return;
      }

      // A renewal ends any grandfathered credit pool (founder decision
      // 2026-10-08: existing Scale orgs keep 8,000 until their next renewal).
      // Only the PLAN subscription's renewal counts: when the org's plan
      // subscription id is not recorded, any subscription renewal is taken
      // as the plan's.
      if (invoice.billing_reason === 'subscription_cycle') {
        try {
          const { invoiceSubscriptionId } = await import('./stripeClient');
          const renewedSubId = invoiceSubscriptionId(invoice);
          const planSubId = (org as { stripeSubscriptionId?: string | null }).stripeSubscriptionId ?? null;
          const isPlanRenewal = !planSubId || !renewedSubId || renewedSubId === planSubId;
          if (isPlanRenewal) {
            const { endGrandfatherAtRenewal } = await import('./services/creditPoolGrandfather');
            const renewedAt = invoice.created ? new Date(invoice.created * 1000) : clock.now();
            await endGrandfatherAtRenewal(org.id, renewedAt);
          }
        } catch (err) {
          logger.warn('[webhook] credit-pool grandfather end skipped (non-fatal)', {
            metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      // Referral market-match terms (founder decision 2026-09-01): a paid
      // invoice is the referee's reward moment and starts the referrer's
      // 30-day retention clock. Idempotent inside markReferralPaid — Stripe
      // redelivery, duplicate events, and later invoices are no-ops.
      // Best-effort: never lets a referral error 5xx the webhook.
      try {
        const { markReferralPaid } = await import('./services/referralReward');
        await markReferralPaid(org.id);
      } catch (err) {
        logger.warn('[webhook] referral paid-marking failed (non-fatal)', {
          metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
        });
      }

      // W3 creator revenue share: a PAID invoice of a customer who signed up
      // through a creator's code is one conversion (idempotent on the invoice
      // id; $0 invoices are not conversions). Never fails the webhook.
      await WebhookHandlers.recordCreatorConversionFor(org.id, invoice);

      // Only process if org was in dunning
      if (org.dunningStage && org.dunningStage !== 'none') {
        const { dunningService } = await import('./services/dunning');
        await dunningService.handlePaymentSucceeded(
          org.id,
          invoice.id,
          invoice.amount_paid
        );

        logger.info(`[webhook] Invoice paid, dunning resolved: Org ${org.id}, Amount: $${invoice.amount_paid / 100}`);
      }

      // Lavender Week 10 — recognition-worker ledger write.
      // Best-effort: never throw out of the webhook on accounting errors
      // (we'd rather double-process via Stripe redelivery than 5xx the
      // webhook and trigger a retry storm). Idempotent by event ID.
      try {
        const { recordStripeInvoicePaid } = await import('./services/recognitionWorker');
        const period = (invoice as any).lines?.data?.[0]?.period as
          | { start?: number; end?: number }
          | undefined;
        await recordStripeInvoicePaid({
          id: invoice.id ?? '',
          customerId,
          organizationId: org.id,
          amountPaidCents: invoice.amount_paid,
          paidAt: new Date(((invoice as any).status_transitions?.paid_at ?? clock.nowMs() / 1000) * 1000).toISOString(),
          periodStartIso: period?.start ? new Date(period.start * 1000).toISOString() : undefined,
          periodEndIso: period?.end ? new Date(period.end * 1000).toISOString() : undefined,
          description: `Stripe invoice ${invoice.id}`,
        });
      } catch (recogErr) {
        logger.warn(
          '[webhook] recognitionWorker.recordStripeInvoicePaid failed',
          recogErr instanceof Error ? recogErr : undefined,
        );
      }

      // Pillar 1.5 — financial ledger split. Posts five bucket rows summing
      // to amount_paid via the canonical allocation policy. Idempotent by
      // externalEventId (stripe:invoice:<id>); fully isolated in try/catch so
      // a ledger failure can NEVER 5xx the webhook back to Stripe.
      // Tier 2B — a failed postRevenue dead-letters into ledger_dead_letters
      // for hourly replay instead of vanishing into the log stream.
      if (invoice.amount_paid > 0 && invoice.id) {
        const revenueArgs = {
          organizationId: org.id,
          amountCents: invoice.amount_paid,
          externalEventId: `stripe:invoice:${invoice.id}`,
          providerEventId: invoice.id,
          notes: `Stripe invoice ${invoice.id}`,
        };
        try {
          const { postRevenue } = await import('./services/financial-ledger');
          await postRevenue(revenueArgs);
        } catch (ledgerErr) {
          logger.warn(
            '[webhook] financial-ledger.postRevenue failed (non-fatal) — dead-lettering',
            ledgerErr instanceof Error ? ledgerErr : undefined,
          );
          const { recordLedgerDeadLetter } = await import('./services/ledgerDeadLetter');
          await recordLedgerDeadLetter({
            kind: 'revenue',
            externalEventId: revenueArgs.externalEventId,
            organizationId: org.id,
            payload: revenueArgs,
            error: ledgerErr,
          });
        }
      }
      await notePaymentAfterPlanEnd(org.id, invoice);
    } catch (err) {
      logger.error('Error processing invoice paid', err instanceof Error ? err : undefined);
      // State-critical (risk-money audit M7): rethrow so processWebhook
      // releases the claim and Stripe redelivers. Best-effort side effects
      // above keep their own inner catch.
      throw err;
    }
  }

  /**
   * The invoice a charge paid. Payloads rendered at API version 2025-03-31
   * (basil) or later — this codebase pins 2026-02-25.clover — no longer carry
   * `charge.invoice`; the link lives on InvoicePayment, keyed by the payment
   * intent. Reading only the legacy field made "a full refund voids the
   * creator conversion" dead code on current payloads (W3 audit 2026-10-11).
   */
  static async invoiceIdOfCharge(
    charge: Stripe.Charge,
    legacy: string | { id: string } | null | undefined,
  ): Promise<string | null> {
    const direct = typeof legacy === 'string' ? legacy : legacy?.id;
    if (direct) return direct;
    const pi = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
    if (!pi) return null;
    const { getUncachableStripeClient } = await import('./stripeClient');
    const stripe = await getUncachableStripeClient();
    const page = await stripe.invoicePayments.list({ payment: { type: 'payment_intent', payment_intent: pi }, limit: 1 });
    const inv = page.data[0]?.invoice;
    return typeof inv === 'string' ? inv : inv?.id ?? null;
  }

  /** W3 creator revenue share — see server/services/creatorProgram.ts. */
  static async recordCreatorConversionFor(orgId: number, invoice: Stripe.Invoice): Promise<void> {
    try {
      if (!invoice.id) return;
      const paidAtSec = invoice.status_transitions?.paid_at ?? invoice.created;
      const { recordCreatorConversion } = await import('./services/creatorProgram');
      await recordCreatorConversion(orgId, {
        id: invoice.id,
        amountPaidCents: invoice.amount_paid ?? 0,
        currency: invoice.currency,
        paidAt: paidAtSec ? new Date(paidAtSec * 1000) : clock.now(),
      });
    } catch (err) {
      logger.warn('[webhook] creator conversion skipped (non-fatal)', {
        metadata: { orgId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  /**
   * Lavender Week 10 — Stripe `charge.refunded`. Posts the reverse
   * journal entry so the GL nets to zero on full refunds.
   */
  static async processChargeRefunded(charge: Stripe.Charge): Promise<void> {
    try {
      // Stripe SDK v20 dropped `invoice` from the Charge type, but legacy
      // webhook payloads can still carry the linkage. Read it through a narrow
      // typed view rather than `any`.
      const chargeInvoice = (charge as Stripe.Charge & {
        invoice?: string | { id: string } | null;
      }).invoice;
      const customerId = typeof charge.customer === 'string'
        ? charge.customer
        : charge.customer?.id;
      if (!customerId) return;
      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      // W3 creator revenue share: a fully refunded invoice is no longer a
      // paid conversion (unless its commission was already paid out).
      if (charge.refunded) {
        try {
          const refundedInvoiceId = await WebhookHandlers.invoiceIdOfCharge(charge, chargeInvoice);
          if (!refundedInvoiceId) throw new Error(`no invoice resolvable for charge ${charge.id}`);
          const { voidCreatorConversionForInvoice } = await import('./services/creatorProgram');
          await voidCreatorConversionForInvoice(refundedInvoiceId, `refunded (charge ${charge.id})`);
        } catch (err) {
          logger.warn('[webhook] creator conversion void skipped (non-fatal)', {
            metadata: { error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      // The recognition GL post and the financial-ledger post below are
      // INDEPENDENT, each with its own catch. They used to share this
      // function's one try/catch, GL first: when the GL post threw (an org
      // with no chart of accounts — every org on staging, 2026-10-21 G4 run),
      // the catch swallowed it and postRefund never ran, so a full refund
      // left the org netting the whole charge in financial_ledger with no
      // dead letter and no alert. A GL failure is now dead-lettered as
      // `gl_refund` and replayed hourly; the ledger post runs regardless.
      const recognitionArgs = {
        chargeId: charge.id,
        organizationId: org.id,
        amountRefundedCents: charge.amount_refunded ?? 0,
        refundedAt: clock.now().toISOString(),
        invoiceId: typeof chargeInvoice === 'string' ? chargeInvoice : chargeInvoice?.id,
        description: `Stripe refund — charge ${charge.id}`,
      };
      try {
        const { recordStripeChargeRefunded } = await import('./services/recognitionWorker');
        await recordStripeChargeRefunded(recognitionArgs);
      } catch (glErr) {
        logger.error(
          '[webhook] recognition GL refund post failed — dead-lettering; the financial-ledger refund still posts',
          glErr instanceof Error ? glErr : undefined,
          { metadata: { chargeId: charge.id, orgId: org.id } },
        );
        const { recordLedgerDeadLetter, glRefundDeadLetterId } = await import('./services/ledgerDeadLetter');
        await recordLedgerDeadLetter({
          kind: 'gl_refund',
          externalEventId: glRefundDeadLetterId(charge.id, recognitionArgs.amountRefundedCents),
          organizationId: org.id,
          payload: recognitionArgs,
          error: glErr,
        });
      }

      // Pillar 1.5 — financial ledger refund debit against refund_reserve.
      // `amount_refunded` is CUMULATIVE for the charge, so it is posted as the
      // refunded-to-date total: only the part not already on the ledger, keyed
      // on that total (risk-money audit M8). Never propagates failure to
      // Stripe; a failed post dead-letters for hourly replay, which recomputes
      // the difference rather than re-posting a stale one.
      const refundedToDateCents = charge.amount_refunded ?? 0;
      if (refundedToDateCents > 0) {
        const refundArgs = {
          organizationId: org.id,
          chargeId: charge.id,
          refundedToDateCents,
          originalRevenueEventId:
            typeof chargeInvoice === 'string'
              ? `stripe:invoice:${chargeInvoice}`
              : chargeInvoice?.id
              ? `stripe:invoice:${chargeInvoice.id}`
              : undefined,
        };
        try {
          const { postChargeRefundToDate } = await import('./services/financial-ledger');
          await postChargeRefundToDate(refundArgs);
        } catch (ledgerErr) {
          logger.warn(
            '[webhook] financial-ledger refund post failed (non-fatal) — dead-lettering',
            ledgerErr instanceof Error ? ledgerErr : undefined,
          );
          const { recordLedgerDeadLetter } = await import('./services/ledgerDeadLetter');
          const { chargeRefundEventId } = await import('./services/financial-ledger');
          await recordLedgerDeadLetter({
            kind: 'refund',
            externalEventId: chargeRefundEventId(charge.id, refundedToDateCents),
            organizationId: org.id,
            payload: refundArgs,
            error: ledgerErr,
          });
        }
      }
    } catch (err) {
      logger.error('[webhook] Error processing charge.refunded', err instanceof Error ? err : undefined);
    }
  }

  /**
   * Pillar 1.5 — `charge.succeeded`. Stripe attaches a balance_transaction id
   * to every successful charge; that BalanceTransaction is the only object
   * that exposes the processing fee. We retrieve it and post the fee as
   * opex_spent (category=stripe_fee) so contribution-margin math accounts
   * for the cost of accepting cards. Idempotent on charge.id.
   */
  static async processChargeSucceeded(charge: Stripe.Charge): Promise<void> {
    try {
      const customerId = typeof charge.customer === 'string'
        ? charge.customer
        : charge.customer?.id;
      if (!customerId) return;
      const org = await storage.getOrganizationByStripeCustomerId(customerId);
      if (!org) return;

      let feeCents = 0;
      const btId = typeof charge.balance_transaction === 'string'
        ? charge.balance_transaction
        : charge.balance_transaction?.id;
      if (btId) {
        try {
          const stripe = await getUncachableStripeClient();
          const bt = await stripe.balanceTransactions.retrieve(btId);
          feeCents = bt.fee ?? 0;
        } catch (btErr) {
          logger.warn(
            '[webhook] could not retrieve balance_transaction for fee',
            btErr instanceof Error ? btErr : undefined,
          );
        }
      }

      if (feeCents <= 0) return;
      // Tier 2B — failed fee posting dead-letters for hourly replay.
      const feeArgs = {
        organizationId: org.id,
        amountCents: feeCents,
        category: 'stripe_fee',
        feature: 'subscription',
        providerName: 'stripe',
        providerEventId: charge.id,
        externalEventId: `stripe:fee:${charge.id}`,
        notes: `Stripe processing fee for charge ${charge.id}`,
      };
      try {
        const { postOpexSpent } = await import('./services/financial-ledger');
        await postOpexSpent(feeArgs);
      } catch (ledgerErr) {
        logger.warn(
          '[webhook] financial-ledger.postOpexSpent (stripe_fee) failed — dead-lettering',
          ledgerErr instanceof Error ? ledgerErr : undefined,
        );
        const { recordLedgerDeadLetter } = await import('./services/ledgerDeadLetter');
        await recordLedgerDeadLetter({
          kind: 'opex',
          externalEventId: feeArgs.externalEventId,
          organizationId: org.id,
          payload: feeArgs,
          error: ledgerErr,
        });
      }
    } catch (err) {
      logger.error('[webhook] Error processing charge.succeeded', err instanceof Error ? err : undefined);
    }
  }

  /**
   * Mail-credit recharge (POST /api/outreach/mail/credits/recharge). These
   * checkouts used to have NO handler: the customer paid and received nothing.
   * Grants the credits the customer PAID for, once per checkout session
   * (creditService.applyMailCreditRecharge is idempotent on the session).
   */
  static async processMailCreditRecharge(session: Stripe.Checkout.Session): Promise<void> {
    const orgId = parseInt(session.metadata?.organizationId ?? '', 10);
    if (!Number.isFinite(orgId)) {
      logger.error('[webhook] mail_credit_recharge session missing organizationId metadata');
      return;
    }
    if (session.payment_status !== 'paid') {
      logger.warn('[webhook] mail_credit_recharge session not paid — nothing granted', {
        metadata: { orgId, sessionId: session.id, paymentStatus: session.payment_status },
      });
      return;
    }
    const paidCents = mailCreditGrantBasisCents(session);
    const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
    const result = await creditService.applyMailCreditRecharge(orgId, paidCents, session.id, paymentIntentId);
    const { takeBackIfAlreadyRefunded } = await import('./services/refunds/refundedCredits');
    await takeBackIfAlreadyRefunded(orgId, paymentIntentId);
    logger.info('[webhook] mail credit recharge', {
      metadata: { orgId, sessionId: session.id, paidCents, credits: result.credits, granted: result.granted },
    });
  }

  static async processCreditPurchase(session: Stripe.Checkout.Session): Promise<void> {
    try {
      const { organizationId, packId } = session.metadata || {};
      
      if (!organizationId || !packId) {
        logger.error('Missing organizationId or packId in credit purchase session metadata');
        return;
      }

      const orgId = parseInt(organizationId);
      const paymentIntentId = typeof session.payment_intent === 'string' 
        ? session.payment_intent 
        : session.payment_intent?.id;

      const transaction = await creditService.applyCreditPackPurchase(
        orgId,
        packId as CreditPackId,
        session.id,
        paymentIntentId
      );
      const { takeBackIfAlreadyRefunded } = await import('./services/refunds/refundedCredits');
      await takeBackIfAlreadyRefunded(orgId, paymentIntentId);

      logger.info(`Credit purchase processed: Org ${orgId}, Pack ${packId}, Credits added: ${transaction.amountCents} cents`);
    } catch (err) {
      logger.error('Error processing credit purchase', err instanceof Error ? err : undefined);
      throw err;
    }
  }


  /**
   * TENANCY, org-scoped. The Connect account an event arrived on belongs to
   * `organizationId` iff THAT ORG'S OWN integration rows name the account: the
   * one it has connected now, or one it had connected and has since
   * disconnected or replaced. A payment made on a page opened before that
   * still arrives from the old account, and it is this org's money.
   * This must never be resolved with the cross-org credential
   * lookup (`findOrganizationIntegrationByCredential`): it returns the first
   * row in scan order naming the account, so when two orgs' rows name the
   * same account (a shared test account, re-onboarding, support-seeded
   * rows) the first match can be a DIFFERENT org. On 2026-11-30 org 144's
   * $687.10 payment-link payment was refused for exactly that reason —
   * org 122's row scanned first for the shared account — and refused
   * silently: the handler returned, the event claim was kept, Stripe was
   * acked 200, and nothing posted, with no retry ever coming.
   */
  private static async connectedAccountBelongsToOrg(
    organizationId: number,
    connectedAccountId: string,
  ): Promise<boolean> {
    return (await storage.getStripeAccountsEverConnected(organizationId)).includes(connectedAccountId);
  }

  /**
   * A paid session that could not go on the ledger. Told to the lender, and
   * only after `connectedAccountBelongsToOrg` said the account is theirs:
   * anyone can write another organization's id into their own session.
   */
  private static async reportUnrecordedPayment(
    session: Stripe.Checkout.Session,
    payment: { organizationId: number; accountId: string; paidFor: { kind: "note"; noteId: number } | { kind: "lease"; leaseId: string }; reason: string },
  ): Promise<void> {
    if (session.payment_status !== 'paid') return;
    const { tellLenderPaymentNotRecorded } = await import('./services/lenderStripeNotices');
    await tellLenderPaymentNotRecorded({ ...payment, sessionId: session.id, amountCents: session.amount_total ?? null });
  }

  /**
   * A borrower paid a lender-shared Stripe PAYMENT LINK (DEFECT-0116).
   *
   * `getPaymentLink` stamps `{organizationId, noteId, paymentType:"note_payment"}`
   * on the link, and Stripe copies link metadata onto the Checkout Session it
   * creates — so the session arrives here on the Connect endpoint with that
   * metadata and `session.payment_link` set. Until 2026-09-27 this session was
   * SKIPPED (the dispatcher only knew `type === "borrower_portal_payment"`) and
   * the money was posted instead by `stripeConnect.handleSuccessfulPayment` on
   * `payment_intent.succeeded`: float split, no late fee, installment marked
   * paid for any amount, a pre-lock balance overwrite, no `payment.received`,
   * no receipt, and — with `transactionId = pi_…` where the portal keys
   * `cs_…` — a row the refund handler could never match.
   *
   * Now it is one more caller of the ONE posting rule, keyed on the session.
   *
   * TENANT. There is no borrower access token here to prove ownership, so the
   * Connect account the event arrived on must BE the metadata org's connected
   * account. Metadata is written by whoever controls the connected account
   * that created the link; a different account naming our org id is refused.
   */
  static async processPaymentLinkNotePayment(
    session: Stripe.Checkout.Session,
    connectedAccountId: string | null,
  ): Promise<void> {
    const meta = session.metadata || {};
    if (meta.paymentType !== 'note_payment') return;
    const organizationId = Number(meta.organizationId);
    const noteId = Number(meta.noteId);
    if (!Number.isInteger(organizationId) || !Number.isInteger(noteId) || !connectedAccountId) {
      logger.error(
        `[webhook] payment-link session ${session.id} lacks organizationId/noteId metadata or a connected account — refusing`,
      );
      return;
    }

    if (!(await WebhookHandlers.connectedAccountBelongsToOrg(organizationId, connectedAccountId))) {
      logger.error(
        `[webhook] payment-link session ${session.id} arrived on account ${connectedAccountId}, which is not organization ${organizationId}'s connected account — refusing`,
      );
      return;
    }

    const note = await storage.getNote(organizationId, noteId);
    if (!note) {
      logger.error(`[webhook] payment-link session ${session.id} names note ${noteId} which organization ${organizationId} does not have — refusing`);
      await WebhookHandlers.reportUnrecordedPayment(session, { organizationId, accountId: connectedAccountId, paidFor: { kind: 'note', noteId }, reason: 'note_not_found' });
      return;
    }

    const { postBorrowerPortalCheckoutPayment } = await import('./services/borrower/portalPaymentPosting');
    const result = await postBorrowerPortalCheckoutPayment({
      note,
      stripeSession: session,
      source: 'payment_link',
    });
    switch (result.outcome) {
      case 'refused':
        logger.warn(`[webhook] payment-link payment ${session.id} not posted: ${result.reason}`, {
          metadata: { noteId, organizationId, reason: result.reason },
        });
        await WebhookHandlers.reportUnrecordedPayment(session, { organizationId, accountId: connectedAccountId, paidFor: { kind: 'note', noteId }, reason: result.reason });
        return;
      case 'already_recorded':
        logger.info(`Payment already recorded for payment-link session: ${session.id}`);
        return;
      case 'posted':
        logger.info(
          `Payment-link note payment processed: Note ${noteId}, Amount: $${(result.amountCents / 100).toFixed(2)}, New Balance: $${(result.remainingBalanceCents / 100).toFixed(2)}`,
          { metadata: { noteId, organizationId, installment: result.installment, receiptEmailed: result.receiptEmailed } },
        );
        return;
    }
  }

  /**
   * A tenant paid rent by card (P3-3) — a Checkout Session created by
   * POST /api/leases/:id/rent-checkout on the LANDLORD'S OWN connected
   * account, so the session arrives here as a Connect event with
   * metadata.type === "rent_payment".
   *
   * TENANT. There is no tenant access token to prove ownership, so — exactly
   * as processPaymentLinkNotePayment — the Connect account the event arrived
   * on must BE the metadata org's connected account. Metadata is written by
   * whoever controls the account that created the session; a different
   * account naming our org id is refused.
   *
   * Posting is the ONE rent rule (services/rental/rentCollection.ts), shared
   * with the operator's browser-return verify: idempotent on the session id,
   * so whichever arrives second is a no-op.
   */
  static async processRentPayment(
    session: Stripe.Checkout.Session,
    connectedAccountId: string | null,
  ): Promise<void> {
    const meta = session.metadata || {};
    if (meta.type !== 'rent_payment') return;
    const organizationId = Number(meta.organizationId);
    const leaseId = meta.leaseId;
    if (!Number.isInteger(organizationId) || !leaseId || !connectedAccountId) {
      logger.error(
        `[webhook] rent session ${session.id} lacks organizationId/leaseId metadata or a connected account — refusing`,
      );
      return;
    }

    if (!(await WebhookHandlers.connectedAccountBelongsToOrg(organizationId, connectedAccountId))) {
      logger.error(
        `[webhook] rent session ${session.id} arrived on account ${connectedAccountId}, which is not organization ${organizationId}'s connected account — refusing`,
      );
      return;
    }

    const { postRentCheckoutPayment } = await import('./services/rental/rentCollection');
    const result = await postRentCheckoutPayment({
      organizationId,
      leaseId,
      stripeSession: session,
      source: 'stripe_webhook',
    });
    switch (result.outcome) {
      case 'refused':
        logger.warn(`[webhook] rent payment ${session.id} not posted: ${result.reason}`, {
          metadata: { leaseId, organizationId, reason: result.reason },
        });
        await WebhookHandlers.reportUnrecordedPayment(session, { organizationId, accountId: connectedAccountId, paidFor: { kind: 'lease', leaseId }, reason: result.reason });
        return;
      case 'already_recorded':
        logger.info(`Rent payment already recorded for session: ${session.id}`);
        return;
      case 'posted':
        logger.info(
          `Rent payment processed: Lease ${leaseId}, Amount: $${(result.amountCents / 100).toFixed(2)}`,
          { metadata: { leaseId, organizationId, isPartial: result.isPartial } },
        );
        return;
    }
  }

  /**
   * A borrower paid through the portal (risk-money audit M2, #1099).
   *
   * TENANT. Authenticity of the event comes from Stripe's signature, but the
   * signature only proves that SOME account's event reached us. Every
   * connected account's events arrive on the one Connect endpoint, and the
   * session metadata is written by whoever created the session. A borrower
   * who knows their own portal access token and note id could create a
   * Checkout Session on THEIR OWN Stripe account carrying this metadata, pay
   * themselves, and the lender's note would show money the lender never
   * received. So, exactly as processPaymentLinkNotePayment and
   * processRentPayment: the event must have arrived on the note's org's own
   * connected account, or nothing posts.
   */
  static async processBorrowerPortalPayment(
    session: Stripe.Checkout.Session,
    connectedAccountId: string | null,
  ): Promise<void> {
    try {
      const { noteId, accessToken } = session.metadata || {};

      if (!noteId || !accessToken) {
        logger.error('Missing noteId or accessToken in session metadata');
        return;
      }

      const note = await storage.getNoteByAccessToken(accessToken);
      if (!note) {
        logger.error('Note not found for the session access token', { metadata: { noteId } });
        const organizationId = Number(session.metadata?.organizationId);
        if (
          connectedAccountId &&
          Number.isInteger(organizationId) &&
          Number.isInteger(Number(noteId)) &&
          (await WebhookHandlers.connectedAccountBelongsToOrg(organizationId, connectedAccountId))
        ) {
          await WebhookHandlers.reportUnrecordedPayment(session, { organizationId, accountId: connectedAccountId, paidFor: { kind: 'note', noteId: Number(noteId) }, reason: 'note_not_found' });
        }
        return;
      }

      // OWNERSHIP, not recency.
      //
      // This was `note.pendingCheckoutSessionId !== session.id`, and that column
      // is a ONE-SLOT CACHE: routes-borrower.ts overwrites it on every "Pay"
      // click. A borrower who opens a second checkout and then completes the
      // FIRST one — browser Back and retry, or a re-click during the
      // cross-origin navigation — arrives here with a session id the note no
      // longer names, and the handler returned. No payment row, no balance
      // reduction, no schedule mark, no receipt.
      //
      // That is not a lost record, it is a lost PAYMENT. Under the founder
      // ruling of 2026-07-29 the charge is a direct charge on the lender's own
      // connected processor; RangeMeridian never sees the money and its ledger is the
      // lender's only account of it. Nothing reconciles it back. The borrower's
      // next statement still shows the amount due and delinquency advances
      // against someone who has paid.
      //
      // The browser return (/api/borrower/verify-payment) covers the happy path,
      // so this bites exactly the population that most needs a webhook: the
      // borrower who closed the tab, lost the redirect, or whose 24h portal
      // session expired mid-checkout.
      //
      // The metadata below is written at session-create time — by
      // buildBorrowerCardCheckoutParams when WE created the session, but by
      // anyone who can create a session on any account otherwise. So the
      // metadata checks below are consistency checks; OWNERSHIP is the
      // connected-account check after them (risk-money audit M2).
      if (Number(noteId) !== note.id) {
        logger.error(
          `[webhook] borrower payment metadata names note ${noteId} but the access token resolves note ${note.id} — refusing`,
        );
        return;
      }
      const metadataOrgId = session.metadata?.organizationId;
      if (metadataOrgId !== undefined && Number(metadataOrgId) !== note.organizationId) {
        logger.error(
          `[webhook] borrower payment metadata names org ${metadataOrgId} but note ${note.id} belongs to org ${note.organizationId} — refusing`,
        );
        return;
      }

      if (!connectedAccountId || !(await WebhookHandlers.connectedAccountBelongsToOrg(note.organizationId, connectedAccountId))) {
        logger.error(
          `[webhook] borrower payment ${session.id} arrived on ${connectedAccountId ? `account ${connectedAccountId}` : "no connected account"}, which is not organization ${note.organizationId}'s connected account — refusing`,
        );
        return;
      }

      // ONE posting rule, shared with the browser return
      // (/api/borrower/verify-payment). Until 2026-09-27 this handler kept its
      // own: a FLOAT ratio of the next schedule row for the split, a late fee
      // hard-coded to "0", a read-then-write dedupe that raced on redelivery,
      // no `payment.received` workflow event, and it posted sessions whose
      // `payment_status` was still `unpaid`. Which writer ran first was decided
      // by network timing, and so was the borrower's balance.
      const result = await postBorrowerPortalCheckoutPayment({
        note,
        stripeSession: session,
        source: "stripe_webhook",
      });

      switch (result.outcome) {
        case "refused":
          logger.warn(`[webhook] borrower payment ${session.id} not posted: ${result.reason}`, {
            metadata: { noteId: note.id, organizationId: note.organizationId, reason: result.reason },
          });
          await WebhookHandlers.reportUnrecordedPayment(session, { organizationId: note.organizationId, accountId: connectedAccountId, paidFor: { kind: 'note', noteId: note.id }, reason: result.reason });
          return;
        case "already_recorded":
          // The browser return won the race. Its row is the record; nothing
          // else to do — no second balance mutation, no second receipt.
          logger.info(`Payment already recorded for session: ${session.id}`);
          return;
        case "posted":
          logger.info(
            `Borrower portal payment processed: Note ${note.id}, Amount: $${(result.amountCents / 100).toFixed(2)}, New Balance: $${(result.remainingBalanceCents / 100).toFixed(2)}`,
            {
              metadata: {
                noteId: note.id,
                organizationId: note.organizationId,
                installment: result.installment,
                receiptEmailed: result.receiptEmailed,
              },
            },
          );
          return;
      }
    } catch (err) {
      logger.error('Error processing borrower portal payment', err instanceof Error ? err : undefined);
      throw err;
    }
  }

  /**
   * A borrower's card payment was REFUNDED on the lender's own connected
   * account (`charge.refunded`, Connect endpoint).
   *
   * ── WHY THIS EXISTS ───────────────────────────────────────────────────────
   * SCOPE, precisely: the PLATFORM dispatcher in this file already handled
   * both `charge.refunded` (→ processChargeRefunded, which reverses RangeMeridian's
   * OWN subscription revenue recognition) and `charge.dispute.*` (→
   * processChargeDispute). Neither touches a borrower's note ledger, and
   * neither ever saw these events: a borrower's card payment is a DIRECT
   * charge on the LENDER'S connected account, so its `charge.refunded`
   * arrives at the CONNECT endpoint and is dispatched by
   * stripeConnect.handleWebhookEvent — whose switch had no refund branch.
   * There it hit `default:` and logged "Unhandled Stripe webhook event": the
   * `payments` row this webhook's sibling (processBorrowerPortalPayment →
   * postBorrowerPortalCheckoutPayment; storage.createPayment at the time)
   * had written stood, the note balance stayed
   * reduced, and Form 1098 Box 1 reported mortgage interest the borrower
   * never ended up paying — filed with the IRS under that borrower's real
   * TIN.
   *
   * ── WHAT IT DOES ──────────────────────────────────────────────────────────
   *   1. resolves the Checkout Session behind the charge ON THE LENDER'S
   *      ACCOUNT (the charge is direct; an unscoped lookup finds nothing);
   *   2. finds the ledger row that session wrote;
   *   3. APPENDS one negative row per refund — history is preserved, never
   *      rewritten — proportioned across principal / interest / fees;
   *   4. restores the principal to the note balance under the same optimistic
   *      lock the payment path uses.
   *
   * Refusals, never guesses: if the session, the org, or the original row
   * cannot be identified, it writes NOTHING and logs what is missing. A Stripe
   * API failure is allowed to THROW — the connect webhook route releases its
   * idempotency claim and returns 500, so Stripe redelivers. Swallowing it
   * would leave the ledger permanently overstating interest received.
   */
  static async processBorrowerPaymentRefund(
    charge: Stripe.Charge,
    connectedAccountId: string | null,
  ): Promise<void> {
    const refundedCents = charge.amount_refunded ?? 0;
    if (refundedCents <= 0) {
      logger.info(`[webhook] charge.refunded carried no refunded amount — nothing to reverse (charge ${charge.id})`);
      return;
    }

    const paymentIntentId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id ?? null;

    if (!connectedAccountId || !paymentIntentId) {
      logger.error(
        '[webhook] Refund cannot be matched to a borrower payment — the ledger may now overstate interest received',
        new Error(
          `charge=${charge.id} missing=${!connectedAccountId ? 'connectedAccount' : 'paymentIntent'}`,
        ),
      );
      return;
    }

    const { customerMoneyReadOptions } = await import('./services/customerMoneyRouting');
    const { refundReversalTransactionId } = await import('./services/form1098Batch');
    const stripe = await getUncachableStripeClient();

    // Scoped to the lender's account — the charge lives there, not in RangeMeridian's.
    const sessions = await stripe.checkout.sessions.list(
      { payment_intent: paymentIntentId, limit: 10 },
      customerMoneyReadOptions({ accountId: connectedAccountId }, 'borrower.card.refund.session.lookup'),
    );
    // Portal sessions carry `type`; lender-shared Payment Link sessions carry
    // `paymentType` (DEFECT-0116). Both are posted by the one rule keyed on the
    // session id, so both reverse here.
    const session = sessions.data.find(
      (s: Stripe.Checkout.Session) =>
        s.metadata?.type === 'borrower_portal_payment' || s.metadata?.paymentType === 'note_payment',
    );
    // An autopay debit has no Checkout session; its row is keyed on the
    // PaymentIntent itself.
    const { autopayPaymentBehind } = await import('./services/borrower/autopayTakenBack');
    const debit = session ? null : await autopayPaymentBehind(paymentIntentId, connectedAccountId);
    const postedAs = session?.id ?? (debit ? paymentIntentId : null);
    if (!postedAs) {
      // Lenders refund their OWN unrelated charges on this account all the
      // time. Not ours, nothing to reverse.
      logger.info(`[webhook] Refund on charge ${charge.id} is not a borrower portal payment — no note ledger to reverse`);
      return;
    }

    const { payments, notes } = await import('@shared/schema');
    const { and, eq: eqOp, like } = await import('drizzle-orm');

    const [original] = await db
      .select()
      .from(payments)
      .where(eqOp(payments.transactionId, postedAs))
      .limit(1);

    if (!original) {
      logger.error(
        '[webhook] Refund of a borrower payment RangeMeridian never recorded — no ledger row to reverse',
        new Error(`postedAs=${postedAs} charge=${charge.id}`),
      );
      return;
    }

    const sessionOrgId = Number(debit?.organizationId ?? session?.metadata?.organizationId ?? NaN);
    if (Number.isFinite(sessionOrgId) && sessionOrgId !== original.organizationId) {
      logger.error(
        '[webhook] Refund org mismatch between the checkout session and the ledger row — refusing to write',
        new Error(`postedAs=${postedAs} sessionOrg=${sessionOrgId} ledgerOrg=${original.organizationId}`),
      );
      return;
    }

    const toCents = (v: string | null | undefined): number => {
      const n = parseFloat(v ?? '0');
      return Number.isFinite(n) ? Math.round(n * 100) : 0;
    };

    // Reversals already on the ledger for THIS payment. The link lives in the
    // unique transaction id (see form1098Batch's reversal-link helpers), which
    // is what makes redelivery idempotent without a schema column.
    const reversalPrefix = refundReversalTransactionId(postedAs, '');
    // A lost dispute the lender took off the book is recorded beside the
    // refunds, but Stripe's refunded total does not include it.
    const lostDisputeId = original.disputeId ? refundReversalTransactionId(postedAs, original.disputeId) : null;
    const existingReversals = (
      await db
        .select({ transactionId: payments.transactionId, amount: payments.amount })
        .from(payments)
        .where(
          and(
            eqOp(payments.noteId, original.noteId),
            like(payments.transactionId, `${reversalPrefix}%`),
          ),
        )
    // `_` is a LIKE wildcard and Stripe ids are full of them, so the SQL
    // prefix is a coarse filter; this is the exact one.
    ).filter((r) => r.transactionId?.startsWith(reversalPrefix) && r.transactionId !== lostDisputeId);
    const existingTxIds = new Set(
      existingReversals.map((r) => r.transactionId).filter((t): t is string => Boolean(t)),
    );
    const alreadyReversedCents = existingReversals.reduce((sum, r) => sum + Math.abs(toCents(r.amount)), 0);

    // Prefer the refund objects on the event: each has its own id, amount and
    // timestamp, so partial refunds post individually and idempotently.
    let refundFacts: StripeRefundFact[] = (charge.refunds?.data ?? [])
      .filter((r) => (r.status ?? 'succeeded') === 'succeeded' && (r.amount ?? 0) > 0)
      .map((r) => ({
        id: r.id,
        amountCents: r.amount,
        createdIso: new Date((r.created ?? charge.created) * 1000).toISOString(),
      }));

    const alreadyReversedRefundIds = new Set<string>(
      refundFacts.filter((f) => existingTxIds.has(refundReversalTransactionId(postedAs, f.id))).map((f) => f.id),
    );

    if (refundFacts.length === 0) {
      // The event did not expand the refund list (it is a paginated sub-list).
      // Fall back to the CUMULATIVE `amount_refunded`, and feed the portion we
      // already reversed in as a sentinel so the proportional split is taken
      // against the true running total and only the delta posts.
      const sentinelId = `${charge.id}:already-reversed`;
      const createdIso = new Date(charge.created * 1000).toISOString();
      if (alreadyReversedCents > 0) {
        refundFacts.push({ id: sentinelId, amountCents: alreadyReversedCents, createdIso });
        alreadyReversedRefundIds.add(sentinelId);
      }
      const deltaCents = refundedCents - alreadyReversedCents;
      if (deltaCents > 0) {
        refundFacts.push({ id: `${charge.id}:refunded:${refundedCents}`, amountCents: deltaCents, createdIso });
      }
    }

    const reversals = deriveRefundReversals({
      original: {
        amountCents: toCents(original.amount),
        principalCents: toCents(original.principalAmount),
        interestCents: toCents(original.interestAmount),
        feeCents: toCents(original.feeAmount),
        lateFeeCents: toCents(original.lateFeeAmount),
      },
      refunds: refundFacts,
      alreadyReversedRefundIds,
    });

    if (reversals.length === 0) {
      logger.info(`[webhook] Refund on charge ${charge.id} was already reversed on the ledger — nothing to post`);
      return;
    }

    // Q8 Money Ledger P1: the reversal posting rule lives in the kernel
    // (postServicedNoteCardRefundReversals in
    // services/borrower/portalPaymentPosting.ts). This handler keeps the
    // session lookup, the org-mismatch refusal, the already-reversed
    // pre-check and the refund split above; the kernel receives the
    // already-verified original row and posts the reversal rows + restored
    // principal in one transaction. The reversal-id encoder stays with its
    // reader in form1098Batch and is passed in, so writer and reader cannot
    // drift.
    const { postServicedNoteCardRefundReversals } = await import('./services/borrower/portalPaymentPosting');
    const restoredPrincipalCents = await postServicedNoteCardRefundReversals({
      original,
      chargeId: charge.id,
      reversals,
      reversalTransactionIdFor: (refundId) => refundReversalTransactionId(postedAs, refundId),
    });

    logger.info('[webhook] Borrower card refund reversed on the note ledger', {
      metadata: {
        organizationId: original.organizationId,
        noteId: original.noteId,
        chargeId: charge.id,
        reversalRows: reversals.length,
        reversedInterestCents: reversals.reduce((s, r) => s + -r.interestCents, 0),
        restoredPrincipalCents,
      },
    });
  }

  /**
   * Handle charge dispute events (created, updated, closed).
   * Logs dispute details and creates a system alert for the founder.
   */
  static async processChargeDispute(eventType: string, dispute: Stripe.Dispute): Promise<void> {
    try {
      const amount = dispute.amount ? (dispute.amount / 100).toFixed(2) : 'unknown';
      const reason = dispute.reason || 'unknown';
      const status = dispute.status || 'unknown';
      const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id || 'unknown';

      logger.warn(`[webhook] Charge dispute ${eventType}: dispute=${dispute.id}, charge=${chargeId}, amount=$${amount}, reason=${reason}, status=${status}`);

      const severityMap: Record<string, 'critical' | 'warning' | 'info'> = {
        'charge.dispute.created': 'critical',
        'charge.dispute.updated': 'warning',
        'charge.dispute.closed': 'info',
      };

      const titleMap: Record<string, string> = {
        'charge.dispute.created': `New charge dispute: $${amount}`,
        'charge.dispute.updated': `Charge dispute updated: $${amount}`,
        'charge.dispute.closed': `Charge dispute closed: $${amount}`,
      };

      await storage.createSystemAlert({
        organizationId: null as any, // Platform-wide alert for founder
        type: 'charge_dispute',
        severity: severityMap[eventType] || 'warning',
        title: titleMap[eventType] || `Charge dispute event: ${eventType}`,
        message: `Dispute ${dispute.id} on charge ${chargeId} for $${amount}. Reason: ${reason}. Status: ${status}.`,
        metadata: {
          disputeId: dispute.id,
          chargeId,
          amount: dispute.amount,
          reason,
          status,
          eventType,
        },
      });
    } catch (err) {
      logger.error(`Error processing charge dispute event (${eventType})`, err instanceof Error ? err : undefined);
    }
  }
}
