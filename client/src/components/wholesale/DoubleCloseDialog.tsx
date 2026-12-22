/**
 * The double-close record form: the same fields to create one and to correct
 * one later. Record-keeping only — it writes no contract and signs nothing.
 *
 * Mount it only while open (`{open && <DoubleCloseDialog … />}`): the fields
 * are read from `deal` once, on mount.
 */
import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { PropertyCombobox } from "@/components/property-combobox";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { readNumber } from "./readNumber";

export type DoubleCloseStatus =
  | "planned"
  | "a_side_under_contract"
  | "bc_side_under_contract"
  | "a_side_closed"
  | "both_closed"
  | "dead";

type Reason = "state_restriction" | "non_assignable_contract" | "fha_financed" | "operator_choice" | "other";

export interface DoubleCloseDeal {
  id: string;
  propertyId: number | null;
  reason: Reason;
  aSellerName: string;
  aSidePurchasePriceCents: number;
  aSideContractDate: string | null;
  aSideClosingDate: string | null;
  aSideTitleCompany: string | null;
  bcBuyerName: string | null;
  bcSidePurchasePriceCents: number | null;
  bcSideContractDate: string | null;
  bcSideClosingDate: string | null;
  bcSideTitleCompany: string | null;
  transactionalFunderName: string | null;
  transactionalFunderFeeCents: number | null;
  transactionalFunderRateBps: number | null;
  status: DoubleCloseStatus;
  state: string | null;
  notes: string | null;
}

export const REASON_LABELS: Record<Reason, string> = {
  state_restriction: "State restriction (W-1)",
  non_assignable_contract: "Non-assignable contract",
  fha_financed: "FHA-financed seller",
  operator_choice: "Operator choice",
  other: "Other",
};

const fromCents = (cents: number | null | undefined) => (cents == null ? "" : String(cents / 100));
const orNull = (s: string) => s.trim() || null;

function initialForm(d?: DoubleCloseDeal) {
  return {
    reason: d?.reason ?? ("operator_choice" as Reason),
    state: d?.state ?? "",
    aSellerName: d?.aSellerName ?? "",
    aPrice: fromCents(d?.aSidePurchasePriceCents),
    aContract: d?.aSideContractDate ?? "",
    aClosing: d?.aSideClosingDate ?? "",
    aTitle: d?.aSideTitleCompany ?? "",
    bcBuyer: d?.bcBuyerName ?? "",
    bcPrice: fromCents(d?.bcSidePurchasePriceCents),
    bcContract: d?.bcSideContractDate ?? "",
    bcClosing: d?.bcSideClosingDate ?? "",
    bcTitle: d?.bcSideTitleCompany ?? "",
    funder: d?.transactionalFunderName ?? "",
    fee: fromCents(d?.transactionalFunderFeeCents),
    rate: d?.transactionalFunderRateBps == null ? "" : String(d.transactionalFunderRateBps / 100),
    notes: d?.notes ?? "",
  };
}

type Form = ReturnType<typeof initialForm>;

/** The request body, or the first thing wrong with the form. */
function readForm(f: Form, propertyId: number | null): { body: Record<string, unknown> } | { error: string } {
  if (!f.aSellerName.trim()) return { error: "Enter the seller's name." };
  const aPrice = readNumber(f.aPrice);
  if (aPrice == null) return { error: "Enter the A→B price as a dollar amount." };
  const bcPrice = readNumber(f.bcPrice);
  if (bcPrice === undefined) return { error: "The B-C price is not a dollar amount." };
  const fee = readNumber(f.fee);
  if (fee === undefined) return { error: "The funder fee is not a dollar amount." };
  const rate = readNumber(f.rate);
  if (rate === undefined || (rate !== null && rate > 100)) return { error: "The funder rate must be a percentage from 0 to 100." };
  const state = f.state.trim().toUpperCase();
  if (state && !/^[A-Z]{2}$/.test(state)) return { error: "Use the two-letter state code." };
  const cents = (dollars: number | null) => (dollars === null ? null : Math.round(dollars * 100));
  return {
    body: {
      propertyId,
      reason: f.reason,
      state: state || null,
      aSellerName: f.aSellerName.trim(),
      aSidePurchasePriceCents: cents(aPrice),
      aSideContractDate: f.aContract || null,
      aSideClosingDate: f.aClosing || null,
      aSideTitleCompany: orNull(f.aTitle),
      bcBuyerName: orNull(f.bcBuyer),
      bcSidePurchasePriceCents: cents(bcPrice),
      bcSideContractDate: f.bcContract || null,
      bcSideClosingDate: f.bcClosing || null,
      bcSideTitleCompany: orNull(f.bcTitle),
      transactionalFunderName: orNull(f.funder),
      transactionalFunderFeeCents: cents(fee),
      transactionalFunderRateBps: rate === null ? null : Math.round(rate * 100),
      notes: orNull(f.notes),
    },
  };
}

export function DoubleCloseDialog({
  deal,
  onClose,
  onSaved,
}: {
  /** The record being edited; omit to create one. */
  deal?: DoubleCloseDeal;
  onClose: () => void;
  onSaved?: (id: string) => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<Form>(() => initialForm(deal));
  const [propertyId, setPropertyId] = useState<number | null>(deal?.propertyId ?? null);
  const [error, setError] = useState<string | null>(null);
  const set = (key: keyof Form) => (value: string) => setForm((f) => ({ ...f, [key]: value }));

  const save = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      const res = await apiRequest(deal ? "PATCH" : "POST", deal ? `/api/double-close/${deal.id}` : "/api/double-close", body);
      return res.json() as Promise<{ deal: DoubleCloseDeal }>;
    },
    onSuccess: ({ deal: saved }) => {
      toast({ title: deal ? "Double-close saved" : "Double-close created" });
      queryClient.invalidateQueries({ queryKey: ["/api/double-close"] });
      onClose();
      onSaved?.(saved.id);
    },
    onError: (err) => setError(refusalMessage(err)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const read = readForm(form, propertyId);
    if ("error" in read) return setError(read.error);
    setError(null);
    save.mutate(read.body);
  };

  const field = (key: keyof Form, id: string, label: string, props: { type?: string; inputMode?: "decimal"; maxLength?: number; hint?: string } = {}) => {
    const { hint, ...input } = props;
    return (
      <div className="space-y-1.5">
        <Label htmlFor={id} className="text-xs">{label}</Label>
        <Input id={id} value={form[key]} onChange={(e) => set(key)(e.target.value)} aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
        {hint && <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>}
      </div>
    );
  };

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{deal ? "Edit double-close" : "New double-close"}</DialogTitle>
          <DialogDescription>
            Your record of both sides and the funder. Leave blank what you don't know yet; you can fill it in later.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4" data-testid="double-close-form">
          <div className="space-y-1.5">
            <Label htmlFor="dc-property" className="text-xs">Property</Label>
            <PropertyCombobox id="dc-property" value={propertyId} onChange={(id) => setPropertyId(id)} onClear={() => setPropertyId(null)} placeholder="Choose a property…" aria-label="Property" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="dc-reason" className="text-xs">Reason</Label>
              <Select value={form.reason} onValueChange={set("reason")}>
                <SelectTrigger id="dc-reason"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(REASON_LABELS).map(([k, l]) => (
                    <SelectItem key={k} value={k}>{l}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {field("state", "dc-state", "State", { maxLength: 2 })}
          </div>
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">A-side: you buy from the seller</legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {field("aSellerName", "dc-aseller", "A seller name *")}
              {field("aPrice", "dc-aprice", "A→B price $ *", { inputMode: "decimal" })}
              {field("aContract", "dc-acontract", "A-side contract date", { type: "date" })}
              {field("aClosing", "dc-aclosing", "A-side closing date", { type: "date" })}
              {field("aTitle", "dc-atitle", "A-side title company")}
            </div>
          </fieldset>
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">B-C side: you sell to your buyer</legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {field("bcBuyer", "dc-bcbuyer", "B-C buyer name")}
              {field("bcPrice", "dc-bcprice", "B-C price $", { inputMode: "decimal" })}
              {field("bcContract", "dc-bccontract", "B-C contract date", { type: "date" })}
              {field("bcClosing", "dc-bcclosing", "B-C closing date", { type: "date" })}
              {field("bcTitle", "dc-bctitle", "B-C title company")}
            </div>
          </fieldset>
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold">Transactional funder</legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {field("funder", "dc-funder", "Funder name")}
              {field("fee", "dc-fee", "Funder fee $", { inputMode: "decimal", hint: "Enter 0 if there is no funder. Blank means not known yet." })}
              {field("rate", "dc-rate", "Funder rate %", { inputMode: "decimal" })}
            </div>
          </fieldset>
          <div className="space-y-1.5">
            <Label htmlFor="dc-notes" className="text-xs">Notes</Label>
            <Textarea id="dc-notes" value={form.notes} onChange={(e) => set("notes")(e.target.value)} />
          </div>
          {error && <p role="alert" className="text-sm text-destructive" data-testid="double-close-form-error">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
            <Button type="submit" disabled={save.isPending} data-testid="double-close-save">
              {save.isPending ? "Saving…" : deal ? Verbs.SAVE : Verbs.CREATE}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
