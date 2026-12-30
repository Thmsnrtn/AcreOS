/**
 * Bought-note page: how much of the monthly payment is escrow.
 *
 * PATCH /api/notes/:id, the general note edit, which records who changed it.
 * Blank means "not stated" and is saved as that: the page never fills it in.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { formatCents } from "@shared/finance/cents";
import { ESCROW_OVER_PAYMENT, escrowExceedsPayment, type MonthlyPayment } from "@shared/notes/paymentEscrow";
import { PAYMENT_ESCROW_HELP, parseHundredths, refreshNoteReads } from "./noteLifecycleForm";

/** The line under the monthly payment. */
export function paymentEscrowLine({ paymentEscrowCents }: MonthlyPayment): string {
  if (paymentEscrowCents === null) return "Escrow in it: not stated";
  return paymentEscrowCents === 0 ? "No escrow in it" : `Includes ${formatCents(paymentEscrowCents)} escrow`;
}

export function PaymentEscrowEditor({ note }: { note: MonthlyPayment & { id: string } }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" className="mt-1 h-auto px-0 py-0.5 text-xs underline underline-offset-2" onClick={() => setOpen(true)} data-testid="button-payment-escrow">
        {note.paymentEscrowCents === null ? "Say how much is escrow" : "Change escrow"}
      </Button>
      {open && <PaymentEscrowDialog note={note} onClose={() => setOpen(false)} />}
    </>
  );
}

function PaymentEscrowDialog({ note, onClose }: { note: MonthlyPayment & { id: string }; onClose: () => void }) {
  const { toast } = useToast();
  const [amount, setAmount] = useState(note.paymentEscrowCents === null ? "" : (note.paymentEscrowCents / 100).toFixed(2));
  const blank = amount.trim() === "";
  const cents = blank ? null : parseHundredths(amount);
  const problem =
    !blank && cents === null
      ? "Enter a dollar amount, such as 200.00."
      : escrowExceedsPayment({ paymentAmountCents: note.paymentAmountCents, paymentEscrowCents: cents })
        ? ESCROW_OVER_PAYMENT
        : null;

  // allow-no-invalidation: refreshNoteReads refreshes every note read
  const save = useMutation({
    mutationFn: async () => {
      await apiRequest("PATCH", `/api/notes/${note.id}`, { paymentEscrowCents: cents });
    },
    onSuccess: () => {
      refreshNoteReads();
      toast({ title: "Saved", description: `${paymentEscrowLine({ ...note, paymentEscrowCents: cents })}.` });
      onClose();
    },
    onError: (e: unknown) => {
      toast({ title: "Couldn't save", description: refusalMessage(e), variant: "destructive" });
    },
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Escrow in the monthly payment</DialogTitle>
          <DialogDescription>
            The payment is {formatCents(note.paymentAmountCents)} a month. {PAYMENT_ESCROW_HELP}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="payment-escrow">Escrow in each payment</Label>
          <Input
            id="payment-escrow"
            inputMode="decimal"
            placeholder="Not stated"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={problem !== null}
            aria-describedby="payment-escrow-note"
          />
          <p id="payment-escrow-note" className={`text-xs ${problem ? "text-destructive" : "text-muted-foreground"}`} role={problem ? "alert" : undefined}>
            {problem ?? "It is used for payments you record from now on. Payments already recorded keep the months they counted."}
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button onClick={() => save.mutate()} disabled={problem !== null || cents === note.paymentEscrowCents || save.isPending} data-testid="button-save-payment-escrow">
            {Verbs.SAVE}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
