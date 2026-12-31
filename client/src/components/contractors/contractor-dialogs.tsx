/**
 * What an operator does to one contractor: record money already paid, see or
 * take back what was recorded, and fill in the name, address and tax ID a
 * 1099-NEC needs. A record only. Nothing here sends money.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorFor } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { formatCalendarDate } from "@/lib/calendar-date";
import { parseDollarsInput } from "@/lib/dollars-input";
import { Verbs } from "@/lib/labels";
import { deleteJson, patchJson, postJson, refusalText } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { PRODUCT_NAME } from "@shared/brand";
import {
  CONTRACTOR_PAYMENT_METHODS, contractorPaymentMethodLabel, countsToward1099Nec, type ContractorPaymentMethod,
} from "@shared/contractors/payments";
import { formatCents } from "@shared/finance/cents";

export interface ContractorFacts {
  id: string;
  name: string;
  businessName: string | null;
  legalEntityName: string | null;
  email: string | null;
  phone: string | null;
  address: { line1?: string; line2?: string; city?: string; state?: string; zip?: string } | null;
  taxIdMasked: string;
  taxIdType: string | null;
}

interface PaymentRow {
  id: string;
  amountCents: number;
  paidAt: string;
  method: string | null;
  memo: string | null;
  rehabName: string | null;
  excludedFrom1099: boolean;
}

const NO_PROJECT = "none";

async function readJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(`Failed (${res.status})`);
  return res.json();
}

/** The list and each contractor's payments share this prefix; the Today card counts from them. */
function refreshContractors(): void {
  void queryClient.invalidateQueries({ queryKey: ["/api/contractors"] });
  void queryClient.invalidateQueries({ queryKey: ["/api/flipper/dashboard"] });
}

/** `today` is the organization's own day, as the server gave it. */
export function RecordPaymentDialog({ contractor, today, onClose }: {
  contractor: ContractorFacts; today: string; onClose: () => void;
}) {
  const { toast } = useToast();
  // One id for as long as this form is open, so a second click, or a retry
  // after a lost connection, saves the same payment and not another.
  const [id] = useState(() => globalThis.crypto?.randomUUID?.());
  const [amount, setAmount] = useState("");
  const [paidAt, setPaidAt] = useState(today);
  const [method, setMethod] = useState<ContractorPaymentMethod | "">("");
  const [rehabId, setRehabId] = useState(NO_PROJECT);
  const [memo, setMemo] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

  const rehabs = useQuery<{ rehabs: Array<{ id: string; name: string }> }>({
    queryKey: ["/api/rehabs"],
    queryFn: () => readJson("/api/rehabs"),
  });

  // allow-no-invalidation: refreshContractors() invalidates the list, the payments and the Today card.
  const record = useMutation({
    mutationFn: (amountCents: number) =>
      postJson<{ payment: PaymentRow }>(`/api/contractors/${contractor.id}/payments`, {
        id, amountCents, paidAt, method,
        rehabId: rehabId === NO_PROJECT ? undefined : rehabId,
        memo: memo.trim() || undefined,
      }),
    onSuccess: ({ payment }) => {
      refreshContractors();
      onClose();
      toast({
        title: `${formatCents(payment.amountCents)} to ${contractor.name} recorded`,
        description: payment.paidAt.slice(0, 4) === today.slice(0, 4)
          ? undefined
          : `It was paid in ${payment.paidAt.slice(0, 4)}, so it isn't in this year's total.`,
      });
    },
    // A refusal can mean an earlier try did save, so show what is there.
    onError: refreshContractors,
  });

  function save() {
    const typed = parseDollarsInput(amount);
    const found =
      typed.kind === "blank" ? "Enter the amount you paid."
      : typed.kind === "invalid" ? "Enter the amount as dollars and cents, like 1,250.00."
      : typed.cents === 0 ? "Enter an amount more than $0."
      : !paidAt ? "Enter the date you paid."
      : paidAt > today ? "That date hasn't happened yet. Record the payment once you've paid it."
      : !method ? "Choose how it was paid."
      : null;
    setProblem(found);
    if (!found && typed.kind === "amount") record.mutate(typed.cents);
  }

  const shown = problem ?? (record.error ? refusalText(record.error) : null);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Record a payment to {contractor.name}</DialogTitle>
          <DialogDescription>For money you've already paid. {PRODUCT_NAME} doesn't send it.</DialogDescription>
        </DialogHeader>
        <form noValidate className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-pay-amount">Amount paid</Label>
            <Input id="contractor-pay-amount" inputMode="decimal" placeholder="1,250.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-pay-date">Date paid</Label>
            <Input id="contractor-pay-date" type="date" max={today} value={paidAt} onChange={(e) => setPaidAt(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-pay-method">How it was paid</Label>
            <Select value={method} onValueChange={(v) => setMethod(v as ContractorPaymentMethod)}>
              <SelectTrigger id="contractor-pay-method"><SelectValue placeholder="Choose one" /></SelectTrigger>
              <SelectContent>
                {CONTRACTOR_PAYMENT_METHODS.map((m) => (
                  <SelectItem key={m} value={m}>{contractorPaymentMethodLabel(m)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {method && !countsToward1099Nec(method) && (
              <p className="text-xs text-muted-foreground" data-testid="contractor-pay-not-counted">
                Kept on the list but left out of the 1099-NEC total. The card company or app normally reports these
                on its own form, a 1099-K. If you're not sure, ask your tax professional.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-pay-rehab">Rehab project (optional)</Label>
            <Select value={rehabId} onValueChange={setRehabId}>
              <SelectTrigger id="contractor-pay-rehab"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_PROJECT}>No project</SelectItem>
                {(rehabs.data?.rehabs ?? []).map((r) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {rehabs.isError ? "Your rehab projects didn't load. You can still save without one. " : ""}
              This does not add to the rehab's costs. Enter the cost on the rehab page too, so its budget is right.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-pay-memo">Note (optional)</Label>
            <Textarea id="contractor-pay-memo" rows={2} maxLength={2000} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="Check 1042, second half of the roof" />
          </div>
          {shown && <p role="alert" className="text-destructive">{shown}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
            <Button type="submit" disabled={record.isPending}>Record payment</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function PaymentsDialog({ contractor, viewOnly, onClose }: {
  contractor: ContractorFacts; viewOnly: boolean; onClose: () => void;
}) {
  const { toast } = useToast();
  const [takingBack, setTakingBack] = useState<PaymentRow | null>(null);
  const url = `/api/contractors/${contractor.id}/payments`;
  const list = useQuery<{ payments: PaymentRow[] }>({
    queryKey: ["/api/contractors", contractor.id, "payments"],
    queryFn: () => readJson(url),
  });

  // allow-no-invalidation: refreshContractors() invalidates the list, the payments and the Today card.
  const takeBack = useMutation({
    mutationFn: (p: PaymentRow) => deleteJson(`${url}/${p.id}`),
    onSuccess: (_, p) => {
      setTakingBack(null);
      toast({ title: `${formatCents(p.amountCents)} payment taken back` });
    },
    onSettled: refreshContractors,
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Payments to {contractor.name}</DialogTitle>
          <DialogDescription>What you've recorded, newest first.</DialogDescription>
        </DialogHeader>
        {list.isError ? (
          <QueryErrorFor q={list} what="payments" />
        ) : !list.data ? (
          <Skeleton className="h-24" />
        ) : list.data.payments.length === 0 ? (
          <p className="text-sm text-muted-foreground">No payments recorded yet.</p>
        ) : (
          <ul className="divide-y divide-border text-sm">
            {list.data.payments.map((p) => (
              <li key={p.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <p className="font-medium">{formatCents(p.amountCents)}</p>
                  <p className="text-xs text-muted-foreground">
                    {formatCalendarDate(p.paidAt)} · {contractorPaymentMethodLabel(p.method)}
                    {p.rehabName ? ` · ${p.rehabName}` : ""}
                  </p>
                  {p.excludedFrom1099 && <p className="text-xs text-muted-foreground">Not in the 1099-NEC total</p>}
                  {p.memo && <p className="break-words text-xs">{p.memo}</p>}
                </div>
                {!viewOnly && (
                  <Button
                    variant="ghost" size="sm" className="shrink-0"
                    aria-label={`Take back the ${formatCents(p.amountCents)} payment of ${formatCalendarDate(p.paidAt)}`}
                    onClick={() => { takeBack.reset(); setTakingBack(p); }}
                  >
                    Take back
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {takingBack && (
          <ConfirmDialog
            open
            onOpenChange={(o) => { if (!o) setTakingBack(null); }}
            title={`Take back the ${formatCents(takingBack.amountCents)} payment?`}
            description={`Use this if it was entered by mistake. It comes off the list and out of ${contractor.name}'s totals. No money moves.`}
            confirmLabel="Take back"
            isLoading={takeBack.isPending}
            onConfirm={() => takeBack.mutate(takingBack)}
          >
            {takeBack.error ? <p role="alert" className="text-sm text-destructive">{refusalText(takeBack.error)}</p> : null}
          </ConfirmDialog>
        )}
      </DialogContent>
    </Dialog>
  );
}

const DETAIL_FIELDS = [
  ["name", "Name"],
  ["legalEntityName", "Legal name, as on their W-9"],
  ["businessName", "Business name"],
  ["email", "Email"],
  ["phone", "Phone"],
] as const;
const ADDRESS_FIELDS = [
  ["line1", "Street address"],
  ["line2", "Unit or suite"],
  ["city", "City"],
  ["state", "State"],
  ["zip", "ZIP"],
] as const;

export function EditContractorDialog({ contractor, onClose }: { contractor: ContractorFacts; onClose: () => void }) {
  const { toast } = useToast();
  const [details, setDetails] = useState<Record<(typeof DETAIL_FIELDS)[number][0], string>>({
    name: contractor.name,
    legalEntityName: contractor.legalEntityName ?? "",
    businessName: contractor.businessName ?? "",
    email: contractor.email ?? "",
    phone: contractor.phone ?? "",
  });
  const [address, setAddress] = useState<NonNullable<ContractorFacts["address"]>>(contractor.address ?? {});
  const [taxId, setTaxId] = useState("");
  const [taxIdType, setTaxIdType] = useState(contractor.taxIdType ?? "ein");
  const [problem, setProblem] = useState<string | null>(null);
  const hasTaxId = contractor.taxIdMasked !== "—";

  // allow-no-invalidation: refreshContractors() invalidates the contractor list.
  const save = useMutation({
    mutationFn: () =>
      patchJson(`/api/contractors/${contractor.id}`, {
        ...details,
        address,
        ...(taxId.trim() ? { taxIdEncrypted: taxId.trim() } : {}),
        ...(taxId.trim() || hasTaxId ? { taxIdType } : {}),
      }),
    onSuccess: () => {
      refreshContractors();
      onClose();
      toast({ title: `${details.name.trim()} saved` });
    },
  });

  function submit() {
    const found =
      !details.name.trim() ? "Enter the contractor's name."
      : taxId.trim() && !/^\d{9}$/.test(taxId.replace(/[\s-]/g, "")) ? "A tax ID has nine digits. Check it and try again."
      : null;
    setProblem(found);
    if (!found) save.mutate();
  }

  const shown = problem ?? (save.error ? refusalText(save.error) : null);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit {contractor.name}</DialogTitle>
          <DialogDescription>A 1099-NEC needs the legal name, address and tax ID from their W-9.</DialogDescription>
        </DialogHeader>
        <form className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          {DETAIL_FIELDS.map(([key, label]) => (
            <div key={key} className="space-y-1.5">
              <Label htmlFor={`contractor-edit-${key}`}>{label}</Label>
              <Input
                id={`contractor-edit-${key}`} type={key === "email" ? "email" : "text"} value={details[key]}
                onChange={(e) => setDetails((d) => ({ ...d, [key]: e.target.value }))}
              />
            </div>
          ))}
          {ADDRESS_FIELDS.map(([key, label]) => (
            <div key={key} className="space-y-1.5">
              <Label htmlFor={`contractor-edit-${key}`}>{label}</Label>
              <Input
                id={`contractor-edit-${key}`} value={address[key] ?? ""}
                onChange={(e) => setAddress((a) => ({ ...a, [key]: e.target.value }))}
              />
            </div>
          ))}
          <div className="space-y-1.5">
            <Label htmlFor="contractor-edit-tax-type">Tax ID type</Label>
            <Select value={taxIdType} onValueChange={setTaxIdType}>
              <SelectTrigger id="contractor-edit-tax-type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="ein">EIN</SelectItem>
                <SelectItem value="ssn">SSN</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contractor-edit-tax-id">Tax ID</Label>
            <Input id="contractor-edit-tax-id" autoComplete="off" value={taxId} onChange={(e) => setTaxId(e.target.value)} />
            {hasTaxId && (
              <p className="text-xs text-muted-foreground">{contractor.taxIdMasked} is on file. Leave this blank to keep it.</p>
            )}
          </div>
          {shown && <p role="alert" className="text-destructive sm:col-span-2">{shown}</p>}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
            <Button type="submit" disabled={save.isPending}>{Verbs.SAVE}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
