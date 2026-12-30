/**
 * The amount of a lease's security deposit: add one to a lease written without
 * it, or correct one typed wrong. The server decides both: adding never changes
 * a deposit already recorded, and correcting is refused once something was
 * kept, returned or worked out against it.
 */
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseDollarsInput } from "@/lib/dollars-input";
import { Verbs } from "@/lib/labels";
import { patchJson, postJson, refusalText } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { PRODUCT_NAME } from "@shared/brand";
import { formatCents } from "@shared/finance/cents";
import { depositAmountLocked, type DepositReturnRecord } from "@shared/rental/depositReturn";

export function AddDepositButton({ leaseId, name, over }: { leaseId: string; name: string; over: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm" variant="outline" aria-label={`Add a security deposit: ${name}`}
        data-testid={`button-add-deposit-${leaseId}`} onClick={() => setOpen(true)}
      >
        Add a deposit
      </Button>
      {open && <AddDepositDialog leaseId={leaseId} name={name} over={over} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Correct the amount on record, or the plain reason it can't be corrected any more. */
export function CorrectDepositAmount({ leaseId, name, securityCents, deposit }: {
  leaseId: string; name: string; securityCents: number; deposit: { record: DepositReturnRecord; fromInspection?: boolean };
}) {
  const [open, setOpen] = useState(false);
  const locked = depositAmountLocked(deposit);
  if (locked) {
    return <p className="text-xs text-muted-foreground" data-testid={`deposit-amount-locked-${leaseId}`}>{locked.reason}</p>;
  }
  return (
    <>
      <Button
        size="sm" variant="outline" aria-label={`Correct the security deposit amount: ${name}`}
        data-testid={`button-correct-deposit-${leaseId}`} onClick={() => setOpen(true)}
      >
        Correct the amount
      </Button>
      {open && <CorrectDepositDialog leaseId={leaseId} name={name} securityCents={securityCents} onClose={() => setOpen(false)} />}
    </>
  );
}

function CorrectDepositDialog({ leaseId, name, securityCents, onClose }: {
  leaseId: string; name: string; securityCents: number; onClose: () => void;
}) {
  const inputId = useId();
  const [text, setText] = useState((securityCents / 100).toFixed(2));
  const amount = parseDollarsInput(text);
  const save = useMutation({
    mutationFn: (amountCents: number) => patchJson(`/api/leases/${leaseId}/security-deposit`, { amountCents }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      onClose();
    },
  });
  const cents = amount.kind === "amount" && amount.cents !== securityCents ? amount.cents : null;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Correct the security deposit</DialogTitle>
          <DialogDescription>
            {name}. The record says {formatCents(securityCents)}. Enter what the tenant really paid, or 0 if they never paid one.
            The deadline to return it does not change. {PRODUCT_NAME} corrects the record; it moves no money.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 text-sm">
          <Label htmlFor={inputId}>Security deposit ($)</Label>
          <Input
            id={inputId} inputMode="decimal" value={text}
            onChange={(e) => setText(e.target.value)} data-testid="input-correct-deposit"
          />
          {amount.kind === "invalid" && <p role="alert" className="text-destructive">Enter the amount like 1,500.00.</p>}
          {save.error ? <p role="alert" className="text-destructive" data-testid="correct-deposit-error">{refusalText(save.error)}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={cents === null || save.isPending} data-testid="button-correct-deposit-save"
            onClick={() => { if (cents !== null) save.mutate(cents); }}
          >
            Save amount
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AddDepositDialog({ leaseId, name, over, onClose }: { leaseId: string; name: string; over: boolean; onClose: () => void }) {
  const inputId = useId();
  const [text, setText] = useState("");
  const amount = parseDollarsInput(text);
  const save = useMutation({
    mutationFn: (amountCents: number) => postJson(`/api/leases/${leaseId}/security-deposit`, { amountCents }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      onClose();
    },
  });
  const cents = amount.kind === "amount" && amount.cents > 0 ? amount.cents : null;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add a security deposit</DialogTitle>
          <DialogDescription>
            {name}. Enter what you hold for this tenant. {over
              ? "This lease has ended, so the deadline to return it shows once you save."
              : "The deadline to return it starts when the lease ends."}{" "}
            {PRODUCT_NAME} records the amount; it holds and moves no money.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 text-sm">
          <Label htmlFor={inputId}>Security deposit ($)</Label>
          <Input
            id={inputId} inputMode="decimal" value={text} placeholder="1,500.00"
            onChange={(e) => setText(e.target.value)} data-testid="input-add-deposit"
          />
          {amount.kind === "invalid" && <p role="alert" className="text-destructive">Enter the amount like 1,500.00.</p>}
          {save.error ? <p role="alert" className="text-destructive" data-testid="add-deposit-error">{refusalText(save.error)}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={cents === null || save.isPending} data-testid="button-add-deposit-save"
            onClick={() => { if (cents !== null) save.mutate(cents); }}
          >
            Save deposit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
