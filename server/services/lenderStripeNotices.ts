/**
 * What a lender or landlord is told when their Stripe account and their book
 * have come apart: money Stripe took that could not be recorded, a note that
 * may have been paid twice, and autopay that stopped because the account it was
 * authorized for was disconnected.
 *
 * Each is one alert on Today, told ONCE (autopay stopping: once per disconnect). The alert spine's own window is an
 * hour, and a payment event can be redelivered for days while the autopay job
 * runs every hour, so the alert already on file is looked up first. A dismissed
 * one counts: the lender has seen it.
 */
import { and, eq, gt, gte, inArray, ne, sql } from "drizzle-orm";
import { notes, payments, rentPayments, systemAlerts } from "@shared/schema";
import { UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ } from "@shared/alerts/systemAlertStatus";
import { formatCents } from "@shared/finance/cents";
import { achMandates } from "@shared/schema/ach-autopay";
import { db } from "../db";
import { storage } from "../storage";
import { installmentReceived } from "../storage/countedPayments";
import { liveNote } from "../storage/liveNotes";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { raiseAlert } from "./alertSpine";

async function alreadyTold(organizationId: number, type: string, dedupeKey: string): Promise<boolean> {
  const [row] = await db
    .select({ id: systemAlerts.id })
    .from(systemAlerts)
    .where(
      and(
        eq(systemAlerts.organizationId, organizationId),
        eq(systemAlerts.type, type),
        sql`${systemAlerts.metadata}->>'dedupeKey' = ${dedupeKey}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface UnrecordedStripePayment {
  /** An organization that has, or had, `accountId` connected. The caller has checked. */
  organizationId: number;
  accountId: string;
  sessionId: string;
  /** Null when Stripe did not say. */
  amountCents: number | null;
  paidFor: { kind: "note"; noteId: number } | { kind: "lease"; leaseId: string };
  /** Why it was not posted, for the record. */
  reason: string;
}

/** The money is on the book after all: posted before its note or lease was deleted, and the event came again. */
async function onTheBook({ organizationId, sessionId, paidFor }: UnrecordedStripePayment): Promise<boolean> {
  const rows =
    paidFor.kind === "note"
      ? await db.select({ id: payments.id }).from(payments).where(and(eq(payments.organizationId, organizationId), eq(payments.transactionId, sessionId))).limit(1)
      : await db.select({ id: rentPayments.id }).from(rentPayments).where(and(eq(rentPayments.organizationId, organizationId), eq(rentPayments.operationKey, sessionId))).limit(1);
  return rows.length > 0;
}

/**
 * Stripe took a borrower's or tenant's payment and the ledger could not take
 * it. Throws when it cannot look, so the webhook fails and Stripe sends the
 * event again: this notice is the only trace the lender would have.
 */
export async function tellLenderPaymentNotRecorded(input: UnrecordedStripePayment): Promise<void> {
  const dedupeKey = `${input.organizationId}:${input.sessionId}`;
  if (await alreadyTold(input.organizationId, "stripe_payment_not_recorded", dedupeKey)) return;
  if (await onTheBook(input)) return;
  const amount = input.amountCents === null ? "A payment" : `$${(input.amountCents / 100).toFixed(2)}`;
  const what = input.paidFor.kind === "note" ? `note #${input.paidFor.noteId}` : `a lease (reference ${input.paidFor.leaseId.slice(0, 8)})`;
  const told = await raiseAlert({
    severity: "warning",
    source: "stripe_payment_not_recorded",
    alertType: "stripe_payment_not_recorded",
    title: "Stripe took a payment we couldn't record",
    detail:
      `${amount} was paid on your Stripe account for ${what}, and we couldn't add it to that ${input.paidFor.kind}'s ledger. ` +
      `Your books here don't count it. Find the payment in your Stripe account, then record it by hand or refund it there.`,
    dedupeKey,
    citedReason: "Money a customer received must be on their book, or they must be told it is not.",
    organizationId: input.organizationId,
    metadata: {
      sessionId: input.sessionId,
      accountId: input.accountId,
      amountCents: input.amountCents,
      reason: input.reason,
      ...(input.paidFor.kind === "note" ? { noteId: input.paidFor.noteId } : { leaseId: input.paidFor.leaseId }),
    },
  });
  if (!told.systemAlertWritten) {
    logger.error("[lenderStripeNotices] a payment that could not be recorded was not reported to the lender", undefined, {
      metadata: { organizationId: input.organizationId, sessionId: input.sessionId, reason: input.reason },
    });
  }
}

export interface AutopayNoteOnStripe {
  id: number;
  nextPaymentDate: Date | null;
  /** The Stripe account the borrower authorized. Autopay runs only while it is the one connected. */
  accountId: string;
}

/** Every open note whose borrower has autopay on, with the Stripe account they authorized. */
export async function autopayNotesOnStripe(organizationId: number): Promise<AutopayNoteOnStripe[]> {
  const rows = await db
    .selectDistinct({ id: notes.id, nextPaymentDate: notes.nextPaymentDate, accountId: achMandates.processorAccountId })
    .from(notes)
    .innerJoin(achMandates, and(eq(achMandates.noteId, notes.id), eq(achMandates.organizationId, notes.organizationId)))
    .where(
      and(
        eq(notes.organizationId, organizationId),
        eq(notes.status, "active"),
        eq(notes.autoPayEnabled, true),
        liveNote(),
        eq(achMandates.status, "active"),
      ),
    )
    .orderBy(notes.id);
  return rows.flatMap((row) => (row.accountId ? [{ ...row, accountId: row.accountId }] : []));
}

const AUTOPAY_STOPPED = "autopay_stopped_stripe_disconnected";
const aboutAccount = (organizationId: number, accountId: string) =>
  and(
    eq(systemAlerts.organizationId, organizationId),
    eq(systemAlerts.type, AUTOPAY_STOPPED),
    sql`${systemAlerts.metadata}->>'accountId' = ${accountId}`,
  );

/** The account is connected again: "Autopay stopped" is no longer true. Best effort: never throws. */
export async function closeAutopayStoppedNotice(organizationId: number, accountId: string): Promise<void> {
  try {
    await db
      .update(systemAlerts)
      .set({ status: "resolved", resolvedAt: clock.now() })
      .where(and(aboutAccount(organizationId, accountId), inArray(systemAlerts.status, [...UNRESOLVED_SYSTEM_ALERT_STATUSES_FOR_READ])));
  } catch (err) {
    logger.error("[lenderStripeNotices] could not close the autopay-stopped notice", err instanceof Error ? err : undefined, {
      metadata: { organizationId },
    });
  }
}

/**
 * A borrower picked an amount on the lender's payment link, and another payment
 * was recorded before that one was paid. Opening the card page closes the one
 * before it and recording a payment closes the page, so this is the case where
 * Stripe could not be told in time. Both are on the note; only the lender can
 * say whether the borrower meant both. The payment is already posted: never
 * throws.
 */
export async function tellLenderIfPaidTwice(p: {
  organizationId: number;
  noteId: number;
  paymentId: number;
  sessionId: string;
  amountCents: number;
  /** The newest payment on the note when the borrower picked the amount; 0 when there was none. */
  afterPaymentId: number;
}): Promise<void> {
  try {
    const [other] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.organizationId, p.organizationId),
          eq(payments.noteId, p.noteId),
          ne(payments.id, p.paymentId),
          gt(payments.id, p.afterPaymentId),
          installmentReceived(),
        ),
      )
      .limit(1);
    if (!other) return;
    await raiseAlert({
      severity: "warning",
      source: "note_paid_twice",
      alertType: "note_paid_twice",
      title: `Two payments came in on note #${p.noteId}`,
      detail:
        `The borrower paid ${formatCents(p.amountCents)} on your payment link just after another payment was recorded. ` +
        `Both are on the note. If they didn't mean to pay twice, refund one in your Stripe account.`,
      dedupeKey: `${p.organizationId}:${p.sessionId}`,
      citedReason: "A lender must know when a borrower may have paid the same installment twice.",
      organizationId: p.organizationId,
      metadata: { noteId: p.noteId, paymentId: p.paymentId, otherPaymentId: other.id },
    });
  } catch (err) {
    logger.error("[lenderStripeNotices] could not tell the lender a note was paid twice", err instanceof Error ? err : undefined, {
      metadata: { organizationId: p.organizationId, noteId: p.noteId, paymentId: p.paymentId },
    });
  }
}

const NAMED_NOTES = 5;

function nameNotes(ids: number[]): string {
  const named = ids.slice(0, NAMED_NOTES).map((id) => `#${id}`);
  const more = ids.length - named.length;
  if (more > 0) named.push(`${more} more`);
  const list = named.length > 1 ? `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}` : named[0];
  return `${ids.length === 1 ? "note" : "notes"} ${list}`;
}

/**
 * Autopay on the notes authorized for `accountId` no longer runs, because the
 * lender does not have that account connected any more. Called when they
 * disconnect, and by the hourly job for any other way it happens. Best effort:
 * never throws.
 */
export async function tellLenderAutopayStopped(organizationId: number, accountId: string): Promise<void> {
  try {
    // Connected again while the caller was looking.
    if ((await storage.getOrganizationIntegration(organizationId, "stripe_connect"))?.credentials?.stripeConnectAccountId === accountId) return;
    // Told once for each time it was disconnected, not once ever.
    const since = (await storage.getFormerStripeAccounts(organizationId)).find((a) => a.accountId === accountId)?.disconnectedAt;
    const [told] = await db
      .select({ id: systemAlerts.id })
      .from(systemAlerts)
      .where(and(aboutAccount(organizationId, accountId), since && gte(systemAlerts.createdAt, since)))
      .limit(1);
    if (told) return;
    const dedupeKey = `${organizationId}:${accountId}${since ? `:${since.getTime()}` : ""}`;
    const stopped = (await autopayNotesOnStripe(organizationId)).filter((n) => n.accountId === accountId);
    if (stopped.length === 0) return;
    const noteIds = stopped.map((n) => n.id);
    await raiseAlert({
      severity: "warning",
      source: "autopay_stopped_stripe_disconnected",
      alertType: "autopay_stopped_stripe_disconnected",
      title: noteIds.length === 1 ? "Autopay stopped on 1 note" : `Autopay stopped on ${noteIds.length} notes`,
      detail:
        `The Stripe account ${noteIds.length === 1 ? "this borrower" : "these borrowers"} authorized is no longer connected, so no new payment will be taken automatically on ${nameNotes(noteIds)}. ` +
        `A debit already sent to the bank still finishes and is recorded. ` +
        `To start again, reconnect the same Stripe account in Settings, under Billing. If you connect a different one, each borrower has to authorize autopay again in the borrower portal. Until then, collect those payments another way and record them here.`,
      dedupeKey,
      citedReason: "A lender must know when payments they expect to be collected are not.",
      organizationId,
      metadata: { accountId, noteIds },
    });
  } catch (err) {
    logger.error("[lenderStripeNotices] could not tell the lender autopay stopped", err instanceof Error ? err : undefined, {
      metadata: { organizationId },
    });
  }
}
