/**
 * Correct one rent charge: void it, or waive its late fee. Both ask why, and
 * both say what happens to money already paid on it. The charge stays on the
 * ledger, marked, with what it was. A voided month can be charged again, at the
 * amount the landlord gives. Nothing is sent to the tenant.
 */
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Verbs } from "@/lib/labels";
import { parseDollarsInput } from "@/lib/dollars-input";
import { postJson, refusalText } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { RENT_LEDGER_KEYS } from "@/lib/rent-ledger-keys";
import { formatCents } from "@shared/finance/cents";

/** What a corrected charge carries on the ledger. */
export interface CorrectedChargeFacts {
  voidedAt?: string | null;
  voidReason?: string | null;
  voidedAmountCents?: number | null;
  voidedLateFeeCents?: number | null;
  lateFeeWaivedCents?: number;
  lateFeeWaiveReason?: string | null;
}

interface CorrectableCharge extends CorrectedChargeFacts {
  id: string;
  chargedForMonth: string;
  amountCents: number;
  lateFeeCents: number;
  paidCents: number;
}

interface CorrectionResult {
  removedCents: number;
  freedCents: number;
  appliedToOtherChargesCents: number;
  heldCreditCents: number;
}

type Kind = "void" | "waive";

/** Where money the tenant had already paid went. Silent when there was none. */
export function freedMoneyText(r: CorrectionResult): string {
  if (r.freedCents === 0) return "Nothing had been paid on it.";
  const parts = [`${formatCents(r.freedCents)} the tenant had paid on it was freed.`];
  if (r.appliedToOtherChargesCents > 0) parts.push(`${formatCents(r.appliedToOtherChargesCents)} went to other open charges on this lease.`);
  if (r.heldCreditCents > 0) parts.push(`${formatCents(r.heldCreditCents)} is held as credit for the next charge.`);
  return parts.join(" ");
}

/** The void or waiver on a ledger row, with what it was and why. */
export function ChargeCorrectionNote({ charge }: { charge: CorrectableCharge }) {
  if (charge.voidedAt) {
    const fee = charge.voidedLateFeeCents ?? 0;
    return (
      <div className="space-y-0.5 text-xs text-muted-foreground" data-testid={`charge-voided-${charge.id}`}>
        <Badge variant="outline" className="text-muted-foreground">Voided</Badge>
        <p>
          Was {formatCents(charge.voidedAmountCents ?? 0)}{fee > 0 ? ` plus a ${formatCents(fee)} late fee` : ""}.
          {charge.voidReason ? ` Reason: ${charge.voidReason}` : ""}
        </p>
      </div>
    );
  }
  const waived = (charge.lateFeeWaivedCents ?? 0) > 0;
  // Not void now, but it was: the landlord charged the month again.
  const chargedAgain = charge.voidedAmountCents != null;
  if (!waived && !chargedAgain) return null;
  return (
    <>
      {chargedAgain && (
        <p className="text-xs text-muted-foreground" data-testid={`charge-again-note-${charge.id}`}>
          Voided at {formatCents(charge.voidedAmountCents ?? 0)}, then charged again.{charge.voidReason ? ` Reason for the void: ${charge.voidReason}` : ""}
        </p>
      )}
      {waived && (
        <p className="whitespace-pre-line text-xs text-muted-foreground" data-testid={`charge-fee-waived-${charge.id}`}>
          {formatCents(charge.lateFeeWaivedCents ?? 0)} late fee waived.{charge.lateFeeWaiveReason ? ` Reason: ${charge.lateFeeWaiveReason}` : ""}
        </p>
      )}
    </>
  );
}

/** The buttons for one ledger row. Render only for someone who may use them. */
export function ChargeCorrectionActions({ charge }: { charge: CorrectableCharge }) {
  const [open, setOpen] = useState<Kind | null>(null);
  const month = String(charge.chargedForMonth).slice(0, 7);
  if (charge.voidedAt) return <ChargeAgain charge={charge} month={month} />;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      <Button
        variant="ghost" size="sm" className="h-6 px-2 text-xs"
        aria-label={`Void the ${month} charge`} data-testid={`button-void-charge-${charge.id}`}
        onClick={() => setOpen("void")}
      >
        Void charge
      </Button>
      {charge.lateFeeCents > 0 && (
        <Button
          variant="ghost" size="sm" className="h-6 px-2 text-xs"
          aria-label={`Waive the ${month} late fee`} data-testid={`button-waive-fee-${charge.id}`}
          onClick={() => setOpen("waive")}
        >
          Waive late fee
        </Button>
      )}
      {open && <CorrectionDialog kind={open} charge={charge} month={month} onClose={() => setOpen(null)} />}
    </div>
  );
}

function CorrectionDialog({ kind, charge, month, onClose }: {
  kind: Kind; charge: CorrectableCharge; month: string; onClose: () => void;
}) {
  const { toast } = useToast();
  const inputId = useId();
  const [reason, setReason] = useState("");
  const isVoid = kind === "void";
  const correct = useMutation({
    mutationFn: () =>
      postJson<CorrectionResult>(`/api/rent-charges/${charge.id}/${isVoid ? "void" : "waive-late-fee"}`, { reason: reason.trim() }),
    onSuccess: (r) => {
      for (const key of RENT_LEDGER_KEYS) void queryClient.invalidateQueries({ queryKey: [key] });
      onClose();
      toast({ title: isVoid ? `${month} charge voided` : `${month} late fee waived`, description: freedMoneyText(r) });
    },
  });
  // Rent is paid before fees, so only what came in past the rent is on the fee.
  const paid = isVoid ? charge.paidCents : Math.max(0, charge.paidCents - charge.amountCents);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isVoid
              ? `Void the ${formatCents(charge.amountCents)} charge for ${month}?`
              : `Waive the ${formatCents(charge.lateFeeCents)} late fee for ${month}?`}
          </DialogTitle>
          <DialogDescription>
            {isVoid
              ? `Use this when the tenant does not owe it. It stays on the ledger, marked void, and no longer counts as owed${charge.lateFeeCents > 0 ? `, and neither does its ${formatCents(charge.lateFeeCents)} late fee` : ""}. It isn't posted again by itself. If the month is owed after all, or at another amount, you can charge it again from this ledger.`
              : "The rent stays as it is. The waiver stays on the ledger, and the same fee is not suggested again."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {paid > 0 && (
            <p data-testid="correction-paid">
              {formatCents(paid)} has been paid on it. That money goes to this lease's other open charges, oldest first, or is held as
              credit. If you gave it back to the tenant, void the payment as well.
            </p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>{isVoid ? "Why is it being voided?" : "Why is it being waived?"}</Label>
            <Input
              id={inputId} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)}
              placeholder={isVoid ? "e.g. the tenant moved out the month before" : "e.g. first late payment in two years"}
              data-testid="input-correction-reason"
            />
          </div>
          {correct.error ? (
            <p role="alert" className="text-destructive" data-testid="correction-error">{refusalText(correct.error)}</p>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            variant="destructive" disabled={reason.trim().length < 3 || correct.isPending}
            onClick={() => correct.mutate()} data-testid="button-correction-confirm"
          >
            {isVoid ? "Void charge" : "Waive late fee"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Put a voided month back on the ledger, at the amount the landlord gives. */
function ChargeAgain({ charge, month }: { charge: CorrectableCharge; month: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-1">
      <Button
        variant="ghost" size="sm" className="h-6 px-2 text-xs"
        aria-label={`Charge ${month} again`} data-testid={`button-charge-again-${charge.id}`}
        onClick={() => setOpen(true)}
      >
        Charge again
      </Button>
      {open && <ChargeAgainDialog charge={charge} month={month} onClose={() => setOpen(false)} />}
    </div>
  );
}

function ChargeAgainDialog({ charge, month, onClose }: { charge: CorrectableCharge; month: string; onClose: () => void }) {
  const { toast } = useToast();
  const inputId = useId();
  const [text, setText] = useState(((charge.voidedAmountCents ?? 0) / 100).toFixed(2));
  const amount = parseDollarsInput(text);
  const cents = amount.kind === "amount" && amount.cents > 0 ? amount.cents : null;
  const save = useMutation({
    mutationFn: (amountCents: number) =>
      postJson<{ paidFromCreditCents: number }>(`/api/rent-charges/${charge.id}/charge-again`, { amountCents }),
    onSuccess: (r, amountCents) => {
      for (const key of RENT_LEDGER_KEYS) void queryClient.invalidateQueries({ queryKey: [key] });
      onClose();
      toast({
        title: `${month} charged again at ${formatCents(amountCents)}`,
        description: r.paidFromCreditCents > 0 ? `${formatCents(r.paidFromCreditCents)} of it was paid from the credit held on this lease.` : undefined,
      });
    },
  });
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Charge {month} again?</DialogTitle>
          <DialogDescription>
            The tenant owes this month again, due on the date it had before, so it shows as overdue if that date has passed. Any credit held on this lease goes to its open charges,
            oldest first.{(charge.voidedLateFeeCents ?? 0) > 0 ? " The late fee it had does not come back." : ""} The ledger keeps a note of
            the void. Nothing is sent to the tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 text-sm">
          <Label htmlFor={inputId}>Amount to charge ($)</Label>
          <Input
            id={inputId} inputMode="decimal" value={text}
            onChange={(e) => setText(e.target.value)} data-testid="input-charge-again"
          />
          {amount.kind === "invalid" && <p role="alert" className="text-destructive">Enter the amount like 1,500.00.</p>}
          {save.error ? <p role="alert" className="text-destructive" data-testid="charge-again-error">{refusalText(save.error)}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={cents === null || save.isPending} data-testid="button-charge-again-save"
            onClick={() => { if (cents !== null) save.mutate(cents); }}
          >
            Charge this month
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
