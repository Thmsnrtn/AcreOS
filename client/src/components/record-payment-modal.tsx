import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import type { useRecordPayment } from "@/hooks/use-payments";
import { refusalMessage } from "@/lib/error-utils";
import { usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { paymentAmountProblem } from "@shared/forms/entity-forms";

/** YYYY-MM-DD in the operator's own timezone — what a date input shows as today. */
function localIsoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** What the dialog needs of a note — a structural subset, so any note row fits. */
interface PayableNote {
  id: number;
  monthlyPayment?: string | number | null;
  interestRate?: string | number | null;
  currentBalance?: string | number | null;
}

/**
 * Record a borrower payment against one note.
 *
 * A refused payment (zero, over the payoff, a note that takes none) says why in
 * the dialog itself — the server's own sentence — and the dialog stays open. An
 * amount that cannot be a payment is refused here, with a sentence, before any
 * request, and its preview shows nothing rather than a negative split.
 */
export function RecordPaymentModal({
  note,
  recordPayment,
  onClose,
}: {
  note: PayableNote;
  recordPayment: Pick<ReturnType<typeof useRecordPayment>, "mutate" | "isPending">;
  onClose: () => void;
}) {
  const { mutate, isPending } = recordPayment;
  const { toast } = useToast();
  const [amount, setAmount] = useState(note.monthlyPayment?.toString() || '');
  const [method, setMethod] = useState('ach');
  const [extraPrincipal, setExtraPrincipal] = useState(false);
  // The day the money arrived (DEFECT-0265 (3)). A check entered on the 12th
  // that arrived on the 3rd is dated the 3rd, and the late-fee rule measures
  // from it. Today is the default and is not sent: the server dates an
  // undated payment the moment it is recorded, as before.
  const today = localIsoDay(new Date());
  const [receivedDate, setReceivedDate] = useState(today);
  // The sentence for a refused payment (the server's own words), shown in the
  // dialog itself so it is never missed behind a toast; cleared on any edit.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);

  const interestRate = Number(note.interestRate || 0) / 100 / 12;
  const balance = Number(note.currentBalance || 0);

  // A blank amount is only called out once the user tries to record; a typed
  // zero or negative amount is called out straight away.
  const amountProblem = paymentAmountProblem(amount);
  const shownAmountProblem = amountProblem && (attempted || amount.trim() !== "") ? amountProblem : null;
  // The preview is an estimate of a real payment: for an amount that cannot be
  // one it shows nothing rather than a negative split.
  const previewAmount = amountProblem ? null : Number(amount);
  const interestAmount = previewAmount === null ? null : extraPrincipal ? 0 : Math.min(balance * interestRate, previewAmount);
  const principalAmount = previewAmount === null || interestAmount === null ? null : Math.max(0, previewAmount - interestAmount);

  const handleSubmit = () => {
    setRefusal(null);
    // The server splits, dates and applies the late-fee rule; the preview
    // below is an estimate.
    mutate({
      noteId: note.id,
      amount: amount,
      paymentMethod: method,
      ...(receivedDate && receivedDate !== today ? { receivedDate } : {}),
      ...(extraPrincipal ? { extraPrincipal: true as const } : {}),
    }, {
      onSuccess: onClose,
      // A refused payment says why — the server's own sentence (amount over the
      // payoff, note not taking payments) — and the dialog stays open.
      onError: (err: unknown) => {
        const sentence = refusalMessage(err);
        setRefusal(sentence);
        toast({ title: "Payment not recorded", description: sentence, variant: "destructive" });
      },
    });
  };

  const titleId = "record-payment-title";
  const descId = "record-payment-desc";

  // Close on Escape — hand-rolled overlay has no Radix Dialog backing,
  // so wire the key handler here per the slice-5l Dialog Esc key rule.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      // Bold Tahoe re-skin (§4 depth): tokenized modal scrim — `bg-surface-scrim`
      // (.40 backdrop) over a raw `bg-black/50`, layered at the semantic `z-modal`
      // (60, the escalated-sheet role) instead of the raw `z-60`. Behavior unchanged.
      className="fixed inset-0 z-modal bg-surface-scrim flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={descId}
    >
      <Card className="w-full max-w-md floating-window" onClick={e => e.stopPropagation()}>
        <CardHeader>
          <CardTitle id={titleId}>Record payment</CardTitle>
          <CardDescription id={descId}>
            Record a payment for Note #<span className="tabular-nums">{note.id}</span>.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (isPending) return;
              if (amountProblem) {
                setAttempted(true);
                return;
              }
              handleSubmit();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="input-payment-amount">
                Payment amount <span className="text-destructive" aria-label="required">*</span>
              </Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm pointer-events-none">$</span>
                <Input
                  id="input-payment-amount"
                  type="number"
                  min="0"
                  step="any"
                  inputMode="decimal"
                  value={amount}
                  onChange={e => { setAmount(e.target.value); setRefusal(null); }}
                  placeholder={String(Number(note.monthlyPayment || 0))}
                  className="pl-7 text-right tabular-nums"
                  aria-invalid={shownAmountProblem ? true : undefined}
                  aria-describedby={shownAmountProblem ? "payment-amount-problem" : undefined}
                  data-testid="input-payment-amount"
                />
              </div>
              {shownAmountProblem && (
                <p id="payment-amount-problem" role="alert" className="text-sm text-destructive" data-testid="text-payment-amount-problem">
                  {shownAmountProblem}
                </p>
              )}
            </div>

            <div className="flex items-start gap-3">
              <Checkbox
                id="checkbox-extra-principal"
                className="mt-0.5"
                checked={extraPrincipal}
                onCheckedChange={(checked) => { setExtraPrincipal(checked === true); setRefusal(null); }}
                aria-describedby="extra-principal-hint"
                data-testid="checkbox-extra-principal"
              />
              <div className="space-y-1">
                <Label htmlFor="checkbox-extra-principal">Extra principal</Label>
                <p id="extra-principal-hint" className="text-xs text-muted-foreground">
                  All of it reduces the balance. It does not count as a monthly payment, and the due date stays the same.
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="select-payment-method">Payment method</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger id="select-payment-method" data-testid="select-payment-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ach">ACH transfer</SelectItem>
                  <SelectItem value="card">Credit card</SelectItem>
                  <SelectItem value="check">Check</SelectItem>
                  <SelectItem value="cash">Cash</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="input-payment-received-date">Date received</Label>
              <Input
                id="input-payment-received-date"
                type="date"
                max={today}
                value={receivedDate}
                onChange={e => { setReceivedDate(e.target.value); setRefusal(null); }}
                aria-describedby="payment-received-date-hint"
                data-testid="input-payment-received-date"
              />
              <p id="payment-received-date-hint" className="text-xs text-muted-foreground">
                The day the money arrived. Late fees are measured from this date, not the day you record it.
              </p>
            </div>

            <dl className="bg-muted/50 rounded-card p-4 space-y-2">
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Principal (est.)</dt>
                <dd className="tabular-nums">{principalAmount === null ? "—" : usd(principalAmount)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Interest (est.)</dt>
                <dd className="tabular-nums">{interestAmount === null ? "—" : usd(interestAmount)}</dd>
              </div>
              <p className="text-xs text-muted-foreground">
                The exact split is computed in cents from the note's balance when the payment is recorded.
              </p>
              <div className="flex justify-between font-medium pt-2 border-t">
                <dt>Total</dt>
                <dd className="tabular-nums">{previewAmount === null ? "—" : usd(previewAmount)}</dd>
              </div>
            </dl>

            {refusal && (
              <p role="alert" className="rounded-card border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive" data-testid="text-payment-refused">
                {refusal}
              </p>
            )}

            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={onClose} className="flex-1 min-h-11 pointer-fine:sm:min-h-9" disabled={isPending}>
                {Verbs.CANCEL}
              </Button>
              <Button
                type="submit"
                disabled={isPending}
                className="flex-1 min-h-11 pointer-fine:sm:min-h-9"
                data-testid="button-submit-payment"
              >
                {isPending ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                    Recording…
                  </>
                ) : (
                  "Record payment"
                )}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
