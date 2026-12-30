import { useState } from "react";
import { format } from "date-fns";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { useReversePayment } from "@/hooks/use-payments";
import { refusalMessage } from "@/lib/error-utils";
import { usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import type { Payment } from "@shared/schema";
import {
  HAND_REVERSAL_LABELS,
  HAND_REVERSAL_REASONS,
  isExtraPrincipalPayment,
  isHandRecordedPayment,
  type HandReversalReason,
} from "@shared/notes/handRecordedPayment";
import { DISPUTE_LOST_REASON, disputeWasLost, lostDisputeIsBooked } from "@shared/notes/lostDispute";

const receivedOn = (payment: Payment) => format(new Date(payment.paymentDate), "MMM d, yyyy");

/**
 * A payment's status in the list, what kind of row it is, and the way to take
 * back one recorded by hand, or a card payment whose dispute was lost.
 * `ledger` is the note's own payments. `onReverse` is absent for someone who may not.
 */
export function PaymentStatusCell({ payment, ledger, onReverse }: { payment: Payment; ledger: readonly Payment[]; onReverse?: () => void }) {
  const lost = disputeWasLost(payment);
  const lostOnBook = lost && !lostDisputeIsBooked(payment, ledger);
  const detail =
    payment.status === "reversed"
      ? payment.failureReason
      : isExtraPrincipalPayment(payment.transactionId)
        ? "Extra principal"
        : lost
          ? lostOnBook ? "Dispute lost" : "Dispute lost, taken off"
          : Number(payment.amount) < 0
            ? payment.failureReason
            : null;
  const reversible = lostOnBook || (payment.status === "completed" && isHandRecordedPayment(payment.transactionId));
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <Badge variant={payment.status === "completed" ? "default" : "secondary"} className="capitalize">
        {payment.status}
      </Badge>
      {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
      {reversible && onReverse && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onReverse}
          aria-label={`${lostOnBook ? "Take off" : "Reverse"} the ${usd(payment.amount)} payment received ${receivedOn(payment)}`}
          data-testid={`button-reverse-payment-${payment.id}`}
        >
          {lostOnBook ? "Take it off" : "Reverse"}
        </Button>
      )}
    </div>
  );
}

/**
 * Confirm taking back a payment recorded by hand. Names the amount and the
 * day, asks why, and stays open with the server's own sentence if refused.
 */
export function ReversePaymentDialog({
  payment,
  reversePayment,
  onClose,
}: {
  payment: Payment;
  reversePayment: Pick<ReturnType<typeof useReversePayment>, "mutate" | "isPending">;
  onClose: () => void;
}) {
  const { mutate, isPending } = reversePayment;
  const [reason, setReason] = useState<HandReversalReason | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const lost = disputeWasLost(payment);
  const takenBack = (payment.disputeAmountCents ?? 0) / 100 || Number(payment.amount);
  const year = new Date((lost && payment.disputeClosedAt) || payment.paymentDate).getFullYear();

  const reverse = () => {
    const why = lost ? DISPUTE_LOST_REASON : reason;
    if (!why || isPending) return;
    setRefusal(null);
    mutate(
      { paymentId: payment.id, reason: why },
      { onSuccess: onClose, onError: (err: unknown) => setRefusal(refusalMessage(err)) },
    );
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !isPending && onClose()}>
      <DialogContent className="sm:max-w-[480px]" data-testid="dialog-reverse-payment">
        <DialogHeader>
          <DialogTitle>{lost ? "Take this payment off the book?" : "Reverse this payment?"}</DialogTitle>
          <DialogDescription>
            {lost ? (
              <>
                {usd(payment.amount)} received {receivedOn(payment)}. The borrower disputed it and their bank took{" "}
                {usd(takenBack)} back from your Stripe account. The principal in it goes back on the note, and the
                interest comes off on the day the dispute closed. The note's due date stays where it is. No money moves.
              </>
            ) : (
              <>
                {usd(payment.amount)} received {receivedOn(payment)}. The note's balance and due date go back to what they
                were before it, and no report counts it. No money moves.
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        {!lost && <div className="space-y-2">
          <p id="reverse-payment-why" className="text-sm font-medium">Why?</p>
          <RadioGroup
            aria-labelledby="reverse-payment-why"
            value={reason ?? ""}
            onValueChange={(v) => {
              setReason(HAND_REVERSAL_REASONS.find((r) => r === v) ?? null);
              setRefusal(null);
            }}
          >
            {HAND_REVERSAL_REASONS.map((r) => (
              <div key={r} className="flex min-h-11 items-center gap-2 pointer-fine:sm:min-h-9">
                <RadioGroupItem value={r} id={`reverse-payment-${r}`} data-testid={`radio-reverse-${r}`} />
                <Label htmlFor={`reverse-payment-${r}`}>{HAND_REVERSAL_LABELS[r]}</Label>
              </div>
            ))}
          </RadioGroup>
        </div>}
        {year < new Date().getFullYear() && (
          <p className="text-sm text-muted-foreground" data-testid="text-reverse-prior-year">
            This changes the interest received in {year}. If you already filed a Form 1098 for {year} on this note, it
            needs a correction.
          </p>
        )}
        {refusal && (
          <p role="alert" className="rounded-card border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid="text-reverse-refused">
            {refusal}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending} className="min-h-11 pointer-fine:sm:min-h-9">
            {Verbs.CANCEL}
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={reverse}
            disabled={(!lost && !reason) || isPending}
            className="min-h-11 pointer-fine:sm:min-h-9"
            data-testid="button-confirm-reverse-payment"
          >
            {isPending ? (
              <>
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                {lost ? "Taking it off…" : "Reversing…"}
              </>
            ) : (
              `${lost ? "Take off" : "Reverse"} ${usd(lost ? takenBack : payment.amount)}`
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
