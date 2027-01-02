/**
 * Take a card payment off the book after the lender lost its dispute.
 *
 * A lost dispute reverses nothing by itself: what it does to the book is the
 * lender's call (connectDisputes.ts). This is that call. The money is already
 * gone, so it is bookkeeping only, and it posts by the rule a refund posts by:
 * a negative row dated the day the dispute closed, the principal put back, and
 * the interest off that year's Form 1098 figures.
 */
import { and, eq, like } from "drizzle-orm";
import { notes, payments, type Payment } from "@shared/schema";
import { centsFromDecimal } from "@shared/finance/cents";
import { disputeWasLost } from "@shared/notes/lostDispute";
import { db } from "../../db";
import { liveNote } from "../../storage/liveNotes";
import { clock } from "../../utils/clock";

export type BookLostDisputeResult =
  | { outcome: "not_found" }
  | { outcome: "refused"; code: string; message: string }
  | { outcome: "already_reversed"; reversal: Payment }
  | { outcome: "reversed"; reversal: Payment; noteId: number; noteStatus: string; balanceCents: number; nextPaymentDate: Date | null };

export async function bookLostDispute(input: { organizationId: number; paymentId: number }): Promise<BookLostDisputeResult> {
  const { organizationId, paymentId } = input;
  const read = async () => {
    const [found] = await db
      .select({ payment: payments, noteStatus: notes.status, noteBalance: notes.currentBalance, nextPaymentDate: notes.nextPaymentDate })
      .from(payments)
      .innerJoin(notes, and(eq(notes.id, payments.noteId), eq(notes.organizationId, organizationId), liveNote()))
      .where(and(eq(payments.id, paymentId), eq(payments.organizationId, organizationId)));
    return found;
  };
  const found = await read();
  if (!found) return { outcome: "not_found" };
  const original = found.payment;
  if (!disputeWasLost(original) || !original.transactionId || !original.disputeId) {
    return { outcome: "refused", code: "DISPUTE_NOT_LOST", message: "Stripe hasn't reported a lost dispute on this payment, so it stays on the book." };
  }

  const { refundReversalTransactionId } = await import("../form1098Batch");
  const postedAs = original.transactionId;
  const prefix = refundReversalTransactionId(postedAs, "");
  const wanted = refundReversalTransactionId(postedAs, original.disputeId);
  const reversalsOnBook = async () =>
    (
      await db
        .select()
        .from(payments)
        .where(and(eq(payments.organizationId, organizationId), eq(payments.noteId, original.noteId), like(payments.transactionId, `${prefix}%`)))
    ).filter((row) => row.transactionId?.startsWith(prefix)); // `_` in a Stripe id is a LIKE wildcard

  const before = await reversalsOnBook();
  const already = before.find((row) => row.transactionId === wanted);
  if (already) return { outcome: "already_reversed", reversal: already };

  // Refunds already on the book count first, so the two never take off more
  // than the payment.
  const { deriveRefundReversals } = await import("../../webhookHandlers");
  const total = centsFromDecimal(original.amount);
  const refunded = -before.reduce((sum, row) => sum + centsFromDecimal(row.amount), 0);
  const refundedId = "already-off-the-book";
  const reversals = deriveRefundReversals({
    original: {
      amountCents: total,
      principalCents: centsFromDecimal(original.principalAmount),
      interestCents: centsFromDecimal(original.interestAmount),
      feeCents: centsFromDecimal(original.feeAmount),
      lateFeeCents: centsFromDecimal(original.lateFeeAmount),
    },
    refunds: [
      { id: refundedId, amountCents: refunded, createdIso: new Date(0).toISOString() },
      { id: original.disputeId, amountCents: original.disputeAmountCents ?? total, createdIso: (original.disputeClosedAt ?? clock.now()).toISOString() },
    ],
    alreadyReversedRefundIds: new Set([refundedId]),
  });
  const nothingLeft = { outcome: "refused", code: "NOTHING_LEFT_TO_TAKE_OFF", message: "Refunds have already taken this whole payment off the book." } as const;
  if (reversals.length === 0) return nothingLeft;

  const { postServicedNoteCardRefundReversals } = await import("./portalPaymentPosting");
  await postServicedNoteCardRefundReversals({
    original,
    chargeId: original.disputeId,
    reversals,
    reversalTransactionIdFor: (id) => refundReversalTransactionId(postedAs, id),
    reasonFor: (id) => `The borrower's bank took this payment back (dispute ${id})`,
  });

  const after = (await read()) ?? found;
  const reversal = (await reversalsOnBook()).find((row) => row.transactionId === wanted);
  if (!reversal) return nothingLeft; // refunds booked while this ran took the rest
  return { outcome: "reversed", reversal, noteId: original.noteId, noteStatus: after.noteStatus, balanceCents: centsFromDecimal(after.noteBalance), nextPaymentDate: after.nextPaymentDate };
}
