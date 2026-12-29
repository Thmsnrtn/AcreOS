/**
 * Correct one rent charge: void it, or waive its late fee. Both ask why, and
 * both say what happens to money already paid on it. The charge stays on the
 * ledger, marked, with what it was. Nothing is sent to the tenant.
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
  if ((charge.lateFeeWaivedCents ?? 0) > 0) {
    return (
      <p className="whitespace-pre-line text-xs text-muted-foreground" data-testid={`charge-fee-waived-${charge.id}`}>
        {formatCents(charge.lateFeeWaivedCents ?? 0)} late fee waived.{charge.lateFeeWaiveReason ? ` Reason: ${charge.lateFeeWaiveReason}` : ""}
      </p>
    );
  }
  return null;
}

/** The buttons for one ledger row. Render only for someone who may use them. */
export function ChargeCorrectionActions({ charge }: { charge: CorrectableCharge }) {
  const [open, setOpen] = useState<Kind | null>(null);
  if (charge.voidedAt) return null;
  const month = String(charge.chargedForMonth).slice(0, 7);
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
              ? `Use this when the tenant does not owe it. It stays on the ledger, marked void, and no longer counts as owed${charge.lateFeeCents > 0 ? `, and neither does its ${formatCents(charge.lateFeeCents)} late fee` : ""}. Rent for ${month} can't be posted on this lease again, and this can't be undone.`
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
