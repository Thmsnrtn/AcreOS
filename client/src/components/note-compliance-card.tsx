/**
 * Compliance card for the acquired-note detail page.
 *
 * Two halves: hazard insurance + property-tax escrow with disbursement-
 * due workflow. Both fields are inline-editable on the same card.
 *
 * Linnea: "A note platform without insurance compliance is incomplete."
 * + "Without [a tax disbursement workflow] I miss a tax payment and
 * lose lien priority."
 */

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Shield, Landmark, AlertTriangle, CheckCircle2, CircleHelp } from "lucide-react";

import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/format";
import { parseDollarsInput } from "@/lib/dollars-input";
import { Verbs } from "@/lib/labels";
import { daysUntilDay } from "@shared/dates/calendar";
import { countDays, insuranceStanding, type InsuranceState, type InsuranceStatus } from "@shared/notes/hazardInsurance";

interface ComplianceProps {
  noteId: string;
  /** The organization's day, from the server. */
  today: string;
  insuranceStatus: InsuranceStatus;
  insuranceCarrier: string | null;
  insurancePolicyNumber: string | null;
  insuranceExpiresAt: string | null;
  taxEscrowEnabled: boolean;
  /** Typed by hand. No payment moves it. */
  taxEscrowBalanceCents: number;
  /** The day it was last changed; null when that was never recorded. */
  taxEscrowBalanceChangedOn: string | null;
  /** Escrow in this note's recorded payments; undefined while loading, null when they didn't load. */
  escrowInPaymentsCents: number | null | undefined;
  taxDisbursementDueDate: string | null;
  taxDisbursementAmountCents: number | null;
  taxAuthorityName: string | null;
}

const STATUS_TONE: Record<InsuranceState, { tone: string; icon: typeof CheckCircle2 }> = {
  verified: { tone: "text-acr-pos", icon: CheckCircle2 },
  expiring_soon: { tone: "text-acr-warning", icon: AlertTriangle },
  lapsed: { tone: "text-acr-neg", icon: AlertTriangle },
  force_placed: { tone: "text-acr-warning", icon: Shield },
  not_checked: { tone: "text-muted-foreground", icon: CircleHelp },
};

function fmtUsd(cents: number | null): string {
  if (cents === null) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(cents / 100));
}

/** Cents as the text a dollar box opens with; blank for none. */
const dollarsText = (cents: number | null): string => (cents ? (cents / 100).toFixed(2) : "");

export function NoteComplianceCard(props: ComplianceProps) {
  const { toast } = useToast();
  const [editingInsurance, setEditingInsurance] = useState(false);
  const [editingTax, setEditingTax] = useState(false);

  // Insurance form state (filled when the form opens)
  const [insStatus, setInsStatus] = useState<InsuranceStatus>(props.insuranceStatus);
  const [insCarrier, setInsCarrier] = useState("");
  const [insPolicy, setInsPolicy] = useState("");
  const [insExpiresAt, setInsExpiresAt] = useState("");

  // Tax form state
  const [taxOn, setTaxOn] = useState(props.taxEscrowEnabled);
  const [taxBalance, setTaxBalance] = useState("");
  const [taxDueDate, setTaxDueDate] = useState("");
  const [taxAmount, setTaxAmount] = useState("");
  const [taxAuthority, setTaxAuthority] = useState("");

  const patchMutation = useMutation({
    mutationFn: async (patch: Record<string, unknown>) => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch(`/api/notes/${props.noteId}`, {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": decodeURIComponent(csrfToken),
        },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Save failed" }));
        throw new Error(err.message || "Save failed");
      }
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/notes", props.noteId] });
      // The Compliance watch reads the same fields.
      queryClient.invalidateQueries({ queryKey: ["/api/notes/insurance-watch"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notes/escrow-disbursements"] });
      toast({ title: "Saved" });
    },
    onError: (err: any) => {
      toast({ title: "Couldn't save", description: err.message, variant: "destructive" });
    },
  });

  // A blank box clears what was saved, so each form opens on the values the note
  // holds now. An old copy would wipe a field somebody has filled in since.
  const editInsurance = () => {
    setInsStatus(props.insuranceStatus);
    setInsCarrier(props.insuranceCarrier ?? "");
    setInsPolicy(props.insurancePolicyNumber ?? "");
    setInsExpiresAt(props.insuranceExpiresAt ?? "");
    setEditingInsurance(true);
  };
  const editTax = () => {
    setTaxOn(props.taxEscrowEnabled);
    setTaxBalance(dollarsText(props.taxEscrowBalanceCents));
    setTaxDueDate(props.taxDisbursementDueDate ?? "");
    setTaxAmount(dollarsText(props.taxDisbursementAmountCents));
    setTaxAuthority(props.taxAuthorityName ?? "");
    setEditingTax(true);
  };

  const saveInsurance = () => {
    patchMutation.mutate(
      {
        insuranceStatus: insStatus,
        insuranceCarrier: insCarrier.trim() || null,
        insurancePolicyNumber: insPolicy.trim() || null,
        insuranceExpiresAt: insExpiresAt || null,
      },
      { onSuccess: () => setEditingInsurance(false) },
    );
  };

  const saveTax = () => {
    const balance = parseDollarsInput(taxBalance);
    const amount = parseDollarsInput(taxAmount);
    if (balance.kind === "invalid" || amount.kind === "invalid") {
      toast({
        title: "Couldn't save",
        description: `Enter the ${balance.kind === "invalid" ? "balance" : "disbursement amount"} as dollars, like 1,250.00.`,
        variant: "destructive",
      });
      return;
    }
    patchMutation.mutate(
      {
        taxEscrowEnabled: taxOn,
        taxEscrowBalanceCents: balance.kind === "amount" ? balance.cents : 0,
        taxDisbursementDueDate: taxDueDate || null,
        taxDisbursementAmountCents: amount.kind === "amount" ? amount.cents : null,
        taxAuthorityName: taxAuthority.trim() || null,
      },
      { onSuccess: () => setEditingTax(false) },
    );
  };

  const insurance = insuranceStanding(props, props.today);
  const meta = STATUS_TONE[insurance.state];
  const StatusIcon = meta.icon;
  const expiresInDays = insurance.daysLeft;
  const dueInDays = daysUntilDay(props.taxDisbursementDueDate, props.today);

  const warnings: string[] = [];
  if (insurance.state === "lapsed") {
    warnings.push(`Insurance: ${insurance.summary.toLowerCase()} — uninsured loss risk. Force-place coverage and add the premium to escrow, or enter the new policy's expiry date.`);
  } else if (insurance.state === "expiring_soon") {
    warnings.push(`Insurance: ${insurance.summary.toLowerCase()}.`);
  } else if (insurance.state === "force_placed" && expiresInDays !== null && expiresInDays < 0) {
    warnings.push(`The insurance expiry date on file passed ${countDays(-expiresInDays)} ago. Enter the date the force-placed policy ends.`);
  }
  if (props.taxEscrowEnabled && dueInDays !== null && dueInDays < 0) {
    warnings.push(`Tax disbursement overdue by ${countDays(-dueInDays)}. Lien priority at risk.`);
  } else if (props.taxEscrowEnabled && dueInDays !== null && dueInDays <= 30) {
    warnings.push(dueInDays === 0 ? "Tax disbursement due today." : `Tax disbursement due in ${countDays(dueInDays)}.`);
  }

  return (
    <Card className="mb-6">
      <div className="p-5">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Insurance half */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-primary" aria-hidden="true" />
                <h2 className="text-sm font-semibold">Hazard insurance</h2>
              </div>
              {!editingInsurance && (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={editInsurance}>
                  {Verbs.EDIT}
                </Button>
              )}
            </div>

            {!editingInsurance ? (
              <>
                <div className="flex items-center gap-1.5 mb-3">
                  <StatusIcon className={`w-4 h-4 ${meta.tone}`} aria-hidden="true" />
                  <span className={`text-sm font-medium ${meta.tone}`}>{insurance.summary}</span>
                </div>
                <dl className="space-y-1.5 text-xs">
                  <Row label="Carrier" value={props.insuranceCarrier || "—"} />
                  <Row label="Policy #" value={props.insurancePolicyNumber || "—"} mono />
                  <Row
                    label="Expires"
                    value={formatDate(props.insuranceExpiresAt)}
                    sub={expiresInDays === null ? undefined : expiresInDays < 0 ? `${countDays(-expiresInDays)} ago` : expiresInDays === 0 ? "Today" : `In ${countDays(expiresInDays)}`}
                  />
                </dl>
              </>
            ) : (
              <div className="space-y-2">
                <div className="space-y-1">
                  <Label htmlFor="ins-status" className="text-xs">Status</Label>
                  <Select value={insStatus} onValueChange={(v) => setInsStatus(v as InsuranceStatus)}>
                    <SelectTrigger id="ins-status" className="h-8 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="verified">Verified</SelectItem>
                      <SelectItem value="expiring_soon">Expiring soon</SelectItem>
                      <SelectItem value="lapsed">Lapsed</SelectItem>
                      <SelectItem value="force_placed">Force-placed</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ins-carrier" className="text-xs">Carrier</Label>
                  <Input id="ins-carrier" className="h-8 text-xs" value={insCarrier} onChange={(e) => setInsCarrier(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ins-policy" className="text-xs">Policy number</Label>
                  <Input id="ins-policy" className="h-8 text-xs font-mono" value={insPolicy} onChange={(e) => setInsPolicy(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ins-expires" className="text-xs">Expires</Label>
                  <Input id="ins-expires" type="date" className="h-8 text-xs" value={insExpiresAt} onChange={(e) => setInsExpiresAt(e.target.value)} />
                </div>
                <div className="flex justify-end gap-2 pt-1">
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setEditingInsurance(false)}>{Verbs.CANCEL}</Button>
                  <Button size="sm" className="h-7 text-xs" onClick={saveInsurance} disabled={patchMutation.isPending}>{Verbs.SAVE}</Button>
                </div>
              </div>
            )}
          </div>

          {/* Tax escrow half */}
          <div>
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Landmark className="w-4 h-4 text-primary" aria-hidden="true" />
                <h2 className="text-sm font-semibold">Property-tax escrow</h2>
              </div>
              {!editingTax && (
                <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={editTax}>
                  {Verbs.EDIT}
                </Button>
              )}
            </div>

            {!editingTax ? (
              !props.taxEscrowEnabled ? (
                <p className="text-sm text-muted-foreground">Tax escrow not collected on this note.</p>
              ) : (
                <dl className="space-y-1.5 text-xs">
                  <Row
                    label="Balance you typed in"
                    value={fmtUsd(props.taxEscrowBalanceCents)}
                    sub={props.taxEscrowBalanceChangedOn ? `Last changed ${formatDate(props.taxEscrowBalanceChangedOn)}` : undefined}
                  />
                  <Row
                    label="Escrow in recorded payments"
                    value={props.escrowInPaymentsCents === undefined ? "Loading…" : props.escrowInPaymentsCents === null ? "Didn't load" : fmtUsd(props.escrowInPaymentsCents)}
                    sub="All payments to date, less any that bounced"
                  />
                  <p className="text-micro text-muted-foreground">
                    Payments don't change the balance; only typing a new one does. It may already include this escrow, so don't add the two together.
                  </p>
                  <Row label="Authority" value={props.taxAuthorityName || "—"} />
                  <Row
                    label="Next due"
                    value={formatDate(props.taxDisbursementDueDate)}
                    sub={
                      dueInDays !== null
                        ? dueInDays < 0
                          ? `Overdue by ${countDays(-dueInDays)}`
                          : dueInDays === 0
                            ? "Due today"
                            : `Due in ${countDays(dueInDays)}`
                        : undefined
                    }
                    tone={dueInDays !== null && dueInDays < 0 ? "text-acr-neg" : dueInDays !== null && dueInDays <= 30 ? "text-acr-warning" : undefined}
                  />
                  <Row label="Amount" value={fmtUsd(props.taxDisbursementAmountCents)} />
                </dl>
              )
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="tax-on" className="text-xs">Collecting tax escrow</Label>
                  <Switch id="tax-on" checked={taxOn} onCheckedChange={setTaxOn} />
                </div>
                {taxOn && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="tax-balance" className="text-xs">Escrow balance (payments don't change it)</Label>
                      <Input id="tax-balance" inputMode="decimal" className="h-8 text-xs" value={taxBalance} onChange={(e) => setTaxBalance(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="tax-authority" className="text-xs">Tax authority</Label>
                      <Input id="tax-authority" className="h-8 text-xs" value={taxAuthority} onChange={(e) => setTaxAuthority(e.target.value)} placeholder="County name / state DOR" />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="tax-due-date" className="text-xs">Next disbursement due</Label>
                      <Input id="tax-due-date" type="date" className="h-8 text-xs" value={taxDueDate} onChange={(e) => setTaxDueDate(e.target.value)} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="tax-amount" className="text-xs">Disbursement amount</Label>
                      <Input id="tax-amount" inputMode="decimal" className="h-8 text-xs" value={taxAmount} onChange={(e) => setTaxAmount(e.target.value)} />
                    </div>
                  </>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setEditingTax(false)}>{Verbs.CANCEL}</Button>
                  <Button size="sm" className="h-7 text-xs" onClick={saveTax} disabled={patchMutation.isPending}>{Verbs.SAVE}</Button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Top-of-card warning banner if anything's awry. */}
        {warnings.length > 0 && (
          <>
            <Separator className="my-4" />
            <div className="flex items-start gap-2 text-xs text-acr-warning">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{warnings.join(" ")}</span>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}

function Row({ label, value, sub, tone, mono }: { label: string; value: string; sub?: string; tone?: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`text-right ${mono ? "font-mono" : ""} ${tone ?? ""}`}>
        {value}
        {sub && <span className={`block text-micro ${tone ?? "text-muted-foreground"}`}>{sub}</span>}
      </dd>
    </div>
  );
}
