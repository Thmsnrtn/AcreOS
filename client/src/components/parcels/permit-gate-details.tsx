/**
 * The dates, fee, contact and notes of one permit gate, saved through
 * PATCH /api/permit-gates/:gateId. The expected date is what "stalled" is
 * worked out from: without it a submitted gate can't be called late or on time.
 */

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { parseDollarsInput } from "@/lib/dollars-input";
import { Verbs } from "@/lib/labels";

export interface PermitGate {
  id: string;
  sequence: number;
  gateKey: string;
  label: string;
  status: string;
  submittedAt: string | null;
  expectedReturnAt: string | null;
  completedAt: string | null;
  feeCents: number | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  referenceNumber: string | null;
  notes: string | null;
  /** Past its expected date, by the organization's own day. */
  stalled?: boolean;
}

export type GateUpdates = Partial<Omit<PermitGate, "id" | "sequence" | "gateKey" | "label" | "stalled">>;

const FIELDS = [
  { key: "expectedReturnAt", label: "Expected back", type: "date" },
  { key: "submittedAt", label: "Submitted", type: "date" },
  { key: "fee", label: "Fee ($)", type: "text" },
  { key: "referenceNumber", label: "Reference number", type: "text" },
  { key: "contactName", label: "Contact name", type: "text" },
  { key: "contactPhone", label: "Contact phone", type: "tel" },
  { key: "contactEmail", label: "Contact email", type: "email" },
] as const;
type Field = (typeof FIELDS)[number]["key"] | "notes";

export function PermitGateDetails({ gate, isSaving, onSave, onClose }: {
  gate: PermitGate;
  isSaving: boolean;
  onSave: (updates: GateUpdates) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<Record<Field, string>>(() => ({
    expectedReturnAt: gate.expectedReturnAt?.slice(0, 10) ?? "",
    submittedAt: gate.submittedAt?.slice(0, 10) ?? "",
    fee: gate.feeCents === null ? "" : String(gate.feeCents / 100),
    referenceNumber: gate.referenceNumber ?? "",
    contactName: gate.contactName ?? "",
    contactPhone: gate.contactPhone ?? "",
    contactEmail: gate.contactEmail ?? "",
    notes: gate.notes ?? "",
  }));
  const set = (key: Field, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const fee = parseDollarsInput(form.fee);

  return (
    <form
      className="space-y-3 rounded-md border border-border/60 p-3"
      data-testid="permit-gate-details"
      onSubmit={(e) => {
        e.preventDefault();
        if (fee.kind === "invalid") return;
        const { fee: _fee, ...rest } = form;
        const blankIsNull = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, v.trim() || null]));
        onSave({ ...blankIsNull, feeCents: fee.kind === "amount" ? fee.cents : null });
      }}
    >
      <p className="text-sm font-medium">{gate.label}</p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {FIELDS.map((f) => (
          <div key={f.key}>
            <Label className="text-xs" htmlFor={`gate-${gate.id}-${f.key}`}>{f.label}</Label>
            <Input
              id={`gate-${gate.id}-${f.key}`}
              type={f.type}
              value={form[f.key]}
              onChange={(e) => set(f.key, e.target.value)}
              aria-invalid={f.key === "fee" && fee.kind === "invalid"}
              className="h-8 text-xs"
            />
            {f.key === "fee" && fee.kind === "invalid" && (
              <p className="mt-1 text-xs text-acr-neg">Enter the fee in dollars, or leave it blank.</p>
            )}
          </div>
        ))}
        <div className="sm:col-span-2">
          <Label className="text-xs" htmlFor={`gate-${gate.id}-notes`}>Notes</Label>
          <Textarea id={`gate-${gate.id}-notes`} rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} className="text-xs" />
        </div>
      </div>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={isSaving || fee.kind === "invalid"}>{Verbs.SAVE}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={isSaving}>{Verbs.CANCEL}</Button>
      </div>
    </form>
  );
}
