/**
 * What the operator did with a deposit: the entry form, and how a recorded
 * answer reads on the deposit clock. A record only. AcreOS sends no statement,
 * moves no money, and does not say whether what was done was on time or enough.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseDollarsInput } from "@/lib/dollars-input";
import { putJson, refusalText } from "@/lib/lease-form";
import { Verbs } from "@/lib/labels";
import { queryClient } from "@/lib/queryClient";
import { PRODUCT_NAME } from "@shared/brand";
import { formatCents } from "@shared/finance/cents";
import {
  depositUnaccountedCents, type DepositKeptLine, type DepositReturnRecord, type StatementDeliveryMethod,
} from "@shared/rental/depositReturn";

const HOW: Record<StatementDeliveryMethod, string> = { mail: "by mail", hand: "by hand", email: "by email" };

/** "Returned 2027-03-15", or the statement's day when no money went back. */
export function depositAnsweredLabel(r: DepositReturnRecord): string {
  return r.returned ? `Returned ${r.returned.on}` : `Statement delivered ${r.statement?.on ?? ""}`;
}

export function DepositReturnFacts({ record, totalCents }: { record: DepositReturnRecord; totalCents: number }) {
  const left = depositUnaccountedCents(totalCents, record);
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {record.returned && <p>{formatCents(record.returned.amountCents)} returned to the tenant on {record.returned.on}.</p>}
      {record.statement && (
        <p>Itemized statement delivered {record.statement.on}{record.statement.method ? `, ${HOW[record.statement.method]}` : ""}.</p>
      )}
      {record.kept.length > 0 && (
        <ul className="list-disc pl-5">
          {record.kept.map((k, i) => <li key={i}>{formatCents(k.amountCents)} kept: {k.description}</li>)}
        </ul>
      )}
      {left > 0 && <p className="text-acr-warning">{formatCents(left)} of the deposit is not recorded as returned or kept.</p>}
      <p>Recorded by you. {PRODUCT_NAME} moved no money and sent nothing.</p>
    </div>
  );
}

interface KeptDraft { description: string; amount: string; category?: string }

const asDollars = (cents: number) => (cents / 100).toFixed(2);

/** The form as a record, or the one thing to fix first. */
function readForm(f: {
  returnedOn: string; returnedAmount: string; statementOn: string; method: string; kept: KeptDraft[];
}): { record: DepositReturnRecord } | { problem: string } {
  const amount = parseDollarsInput(f.returnedAmount);
  if (amount.kind === "invalid") return { problem: "Enter the amount returned like 1,450.00." };
  const cents = amount.kind === "amount" ? amount.cents : 0;
  if (f.returnedOn && cents === 0) {
    return { problem: "Add the amount you returned. If nothing went back, leave the return date blank and record the statement." };
  }
  if (!f.returnedOn && cents > 0) return { problem: "Add the day you returned the money." };
  const kept: DepositKeptLine[] = [];
  for (const line of f.kept) {
    const description = line.description.trim();
    const value = parseDollarsInput(line.amount);
    if (description === "" && value.kind === "blank") continue;
    if (description === "") return { problem: "Say what each amount was kept for." };
    if (value.kind !== "amount" || value.cents === 0) return { problem: `Enter the amount kept for ${description}, like 120.00.` };
    kept.push({ description, amountCents: value.cents, ...(line.category ? { category: line.category } : {}) });
  }
  if (!f.returnedOn && !f.statementOn) return { problem: "Add the day you returned money or the day you delivered the statement." };
  return {
    record: {
      returned: f.returnedOn ? { on: f.returnedOn, amountCents: cents } : null,
      statement: f.statementOn
        ? { on: f.statementOn, method: f.method === "" ? null : (f.method as StatementDeliveryMethod) }
        : null,
      kept,
    },
  };
}

export function DepositReturnDialog({ leaseId, name, totalCents, record, answered, fromInspection = false, onClose }: {
  leaseId: string; name: string; totalCents: number; record: DepositReturnRecord; answered: boolean;
  /** The amounts kept were worked out from a move-out inspection. */
  fromInspection?: boolean; onClose: () => void;
}) {
  const [returnedOn, setReturnedOn] = useState(record.returned?.on ?? "");
  const [returnedAmount, setReturnedAmount] = useState(record.returned ? asDollars(record.returned.amountCents) : "");
  const [statementOn, setStatementOn] = useState(record.statement?.on ?? "");
  const [method, setMethod] = useState<string>(record.statement?.method ?? "");
  const [kept, setKept] = useState<KeptDraft[]>(() =>
    record.kept.length > 0
      ? record.kept.map((k) => ({ description: k.description, amount: asDollars(k.amountCents), category: k.category }))
      : [{ description: "", amount: "" }]);
  const [problem, setProblem] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const save = useMutation({
    mutationFn: (next: DepositReturnRecord) => putJson(`/api/leases/${leaseId}/security-deposit/return`, next),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      onClose();
    },
  });
  const submit = () => {
    const read = readForm({ returnedOn, returnedAmount, statementOn, method, kept });
    setProblem("problem" in read ? read.problem : null);
    if ("record" in read) save.mutate(read.record);
  };
  const editLine = (i: number, change: Partial<KeptDraft>) =>
    setKept((prev) => prev.map((line, at) => (at === i ? { ...line, ...change } : line)));
  const alert = problem ?? (save.error ? refusalText(save.error) : null);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{answered ? "Correct the deposit record" : "Record what happened to the deposit"}</DialogTitle>
          <DialogDescription>
            {name}. Deposit on record: {formatCents(totalCents)}. This records what you already did; {PRODUCT_NAME} moves no money and
            sends nothing to the tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="deposit-returned-on">Date returned</Label>
              <Input id="deposit-returned-on" type="date" value={returnedOn} onChange={(e) => setReturnedOn(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="deposit-returned-amount">Amount returned ($)</Label>
              <Input id="deposit-returned-amount" inputMode="decimal" value={returnedAmount} onChange={(e) => setReturnedAmount(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="deposit-statement-on">Date the itemized statement was delivered</Label>
              <Input id="deposit-statement-on" type="date" value={statementOn} onChange={(e) => setStatementOn(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="deposit-statement-method">How it was delivered</Label>
              <select
                id="deposit-statement-method"
                value={method}
                disabled={!statementOn}
                onChange={(e) => setMethod(e.target.value)}
                className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="">Not recorded</option>
                <option value="mail">By mail</option>
                <option value="hand">By hand</option>
                <option value="email">By email</option>
              </select>
            </div>
          </div>
          <fieldset className="space-y-2">
            <legend className="font-medium">Kept from the deposit (optional)</legend>
            {kept.map((line, i) => (
              <div key={i} className="flex items-end gap-2">
                <div className="flex-1">
                  <Label htmlFor={`deposit-kept-what-${i}`}>What for</Label>
                  <Input id={`deposit-kept-what-${i}`} value={line.description} onChange={(e) => editLine(i, { description: e.target.value })} />
                </div>
                <div className="w-28">
                  <Label htmlFor={`deposit-kept-amount-${i}`}>Amount ($)</Label>
                  <Input id={`deposit-kept-amount-${i}`} inputMode="decimal" value={line.amount} onChange={(e) => editLine(i, { amount: e.target.value })} />
                </div>
                <Button
                  type="button" size="icon" variant="ghost" aria-label={`Remove amount kept ${i + 1}`}
                  onClick={() => setKept((prev) => prev.filter((_, at) => at !== i))}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            ))}
            <Button type="button" size="sm" variant="outline" onClick={() => setKept((prev) => [...prev, { description: "", amount: "" }])}>
              <Plus className="mr-1 h-4 w-4" aria-hidden="true" /> Add an amount
            </Button>
          </fieldset>
          {alert && <p role="alert" className="text-destructive" data-testid="deposit-return-error">{alert}</p>}
          {answered && (removing ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border p-3">
              <p className="flex-1">
                {fromInspection
                  ? "This clears the dates and the amount returned, and the deadline shows again. The amounts kept stay, because they came from the move-out inspection."
                  : "This clears the dates and amounts, and the deadline shows again."}
              </p>
              <Button
                type="button" size="sm" variant="destructive" disabled={save.isPending} data-testid="button-deposit-remove-confirm"
                onClick={() => { setProblem(null); save.mutate({ returned: null, statement: null, kept: [] }); }}
              >
                Clear it
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => setRemoving(false)}>Keep it</Button>
            </div>
          ) : (
            <Button type="button" size="sm" variant="ghost" onClick={() => setRemoving(true)} data-testid="button-deposit-remove">
              Recorded by mistake? Clear this record
            </Button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button onClick={submit} disabled={save.isPending} data-testid="button-deposit-return-save">Save record</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
