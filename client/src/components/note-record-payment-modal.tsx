/**
 * Record-payment modal for the acquired-note detail page.
 *
 * Implements the full ledger-discipline matrix from the Linnea persona
 * walkthrough: regular / partial / extra-principal / payoff / NSF-reversal
 * / apply-held-funds. Each type has its own input shape — partial sends
 * everything to unapplied, extra-principal is principal-only, payoff
 * preflights the per-diem calculator, etc.
 *
 * Cents are entered as dollars in the UI (Linnea: "I'm typing payments,
 * not cents") and converted just before POST.
 */

import { useState, useMemo } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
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
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import type { AcquiredNote, NotePayment, NotePaymentType } from "@/pages/note-detail";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { useOperationKey } from "@/hooks/use-operation-key";
import { isEndedNoteStatus, noteStatusLabel } from "@shared/notes/acquiredNoteStatus";
import { todayForInput } from "@/lib/calendar-date";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  note: AcquiredNote;
}

const TYPE_OPTIONS: Array<{ value: NotePaymentType; label: string; help: string }> = [
  {
    value: "regular",
    label: "Regular payment",
    help: "Standard P&I payment. Splits per amort schedule.",
  },
  {
    value: "partial",
    label: "Partial — held in unapplied",
    help: "Borrower sent less than P&I. Funds sit in unapplied until the next deposit makes them whole.",
  },
  {
    value: "extra_principal",
    label: "Extra principal (curtailment)",
    help: "Earmarked principal-only. Doesn't advance the next payment date.",
  },
  {
    value: "payoff",
    label: "Payoff",
    help: "Final settle. Use the payoff calculator first to compute per-diem accurately.",
  },
  {
    value: "unapplied_apply",
    label: "Apply held funds",
    help: "Consume previously held unapplied funds toward a regular payment. The amounts below must add up to what you draw.",
  },
  {
    value: "nsf_reversal",
    label: "Reversal (bounced payment or held funds)",
    help: "Back out a payment that bounced (NSF), or take back an \"Apply held funds\" entry.",
  },
];

function dollarsToCents(s: string): number {
  if (!s) return 0;
  const n = parseFloat(s.replace(/[$,\s]/g, ""));
  if (!isFinite(n)) return 0;
  return Math.round(n * 100);
}

/** Entries that can still be reversed: not a reversal, and not already reversed. */
function reversiblePayments(all: NotePayment[]): NotePayment[] {
  const reversed = new Set(all.map((p) => p.originalPaymentId).filter((id): id is string => !!id));
  return all.filter((p) => p.paymentType !== "nsf_reversal" && !reversed.has(p.id));
}

function formatPaymentChoice(p: NotePayment): string {
  // It moved money already held, so what came in is $0. Name what it drew.
  if (p.paymentType === "unapplied_apply") return `${p.paymentDate} · ${fmtUsd(-p.unappliedCents)} · held funds applied`;
  const cents = p.principalCents + p.interestCents + p.escrowCents + p.lateFeeCents + p.unappliedCents;
  return `${p.paymentDate} · ${fmtUsd(cents)} · ${p.paymentType.replace(/_/g, " ")}`;
}

/** The server could not work out what the note was paid through, and asks. */
function asksForPaidThrough(err: unknown): boolean {
  const details = err instanceof ApiError ? err.body?.details : null;
  return typeof details === "object" && details !== null && "needs" in details && details.needs === "paidThroughDate";
}

export function NoteRecordPaymentModal({ open, onOpenChange, note }: Props) {
  const { toast } = useToast();
  const [paymentType, setPaymentType] = useState<NotePaymentType>("regular");
  const [paymentDate, setPaymentDate] = useState(() => todayForInput());
  const [paymentMethod, setPaymentMethod] = useState<"ach" | "check" | "wire" | "cash" | "other">("ach");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [paymentNotes, setPaymentNotes] = useState("");
  const [originalPaymentId, setOriginalPaymentId] = useState("");
  // Asked for only when the server says the records can't answer it.
  const [askPaidThrough, setAskPaidThrough] = useState(false);
  const [paidThroughDate, setPaidThroughDate] = useState("");
  // The note's own recorded entries, so a bounced one is picked from a list
  // (date, amount, kind) rather than named by a copied row id. Same endpoint and
  // cache entry the note page reads.
  const paymentsQuery = useQuery<{ payments: NotePayment[] }>({
    queryKey: ["/api/notes", note.id, "payments"],
    enabled: open && paymentType === "nsf_reversal",
    queryFn: async () => {
      const res = await fetch(`/api/notes/${note.id}/payments`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load payments (${res.status})`);
      return res.json();
    },
  });

  const reversing = paymentsQuery.data?.payments.find((p) => p.id === originalPaymentId);
  const undoesApply = reversing?.paymentType === "unapplied_apply";

  // Per-bucket dollar inputs
  const [principalDollars, setPrincipalDollars] = useState("");
  const [interestDollars, setInterestDollars] = useState("");
  const [escrowDollars, setEscrowDollars] = useState("");
  const [lateFeeDollars, setLateFeeDollars] = useState("");
  const [partialDollars, setPartialDollars] = useState("");
  const [unappliedApplyDollars, setUnappliedApplyDollars] = useState("");

  const reset = () => {
    setPaymentType("regular");
    setPaymentDate(todayForInput());
    setPaymentMethod("ach");
    setReferenceNumber("");
    setPaymentNotes("");
    setOriginalPaymentId("");
    setAskPaidThrough(false);
    setPaidThroughDate("");
    setPrincipalDollars("");
    setInterestDollars("");
    setEscrowDollars("");
    setLateFeeDollars("");
    setPartialDollars("");
    setUnappliedApplyDollars("");
  };

  const handleClose = () => {
    reset();
    onOpenChange(false);
  };

  const typeMeta = useMemo(
    () => TYPE_OPTIONS.find((t) => t.value === paymentType)!,
    [paymentType],
  );

  // Derived totals — Linnea's #1 trust ask: "show me what I'm about to
  // commit before I commit it." We compute the gross cash applied, the
  // delta to current balance, and the delta to unapplied so a payment
  // operator can sanity-check before clicking Record.
  const preview = useMemo(() => {
    const principal = dollarsToCents(principalDollars);
    const interest = dollarsToCents(interestDollars);
    const escrow = dollarsToCents(escrowDollars);
    const lateFee = dollarsToCents(lateFeeDollars);
    const partial = dollarsToCents(partialDollars);
    const apply = dollarsToCents(unappliedApplyDollars);

    let principalApplied = 0;
    let unappliedDelta = 0;
    let grossCash = 0;

    if (paymentType === "partial") {
      grossCash = partial;
      unappliedDelta = partial;
    } else if (paymentType === "unapplied_apply") {
      principalApplied = principal;
      unappliedDelta = -apply;
      grossCash = 0;
    } else if (paymentType === "extra_principal") {
      principalApplied = principal;
      grossCash = principal;
    } else if (paymentType === "nsf_reversal") {
      principalApplied = -principal;
      grossCash = -(principal + interest + escrow + lateFee);
    } else {
      // regular | payoff
      principalApplied = principal;
      grossCash = principal + interest + escrow + lateFee;
    }

    const newCurrentBalance = Math.max(
      0,
      (note.currentBalanceCents ?? 0) - principalApplied,
    );
    const newUnappliedBalance = Math.max(
      0,
      (note.unappliedBalanceCents ?? 0) + unappliedDelta,
    );

    // Validation flags — surface to user, not just block the submit.
    const exceedsUnapplied =
      paymentType === "unapplied_apply" &&
      apply > (note.unappliedBalanceCents ?? 0);
    const applyTotal = principal + interest + escrow + lateFee;
    const applyMismatch = paymentType === "unapplied_apply" && (apply > 0 || applyTotal > 0) && apply !== applyTotal;
    const exceedsBalance =
      principalApplied > (note.currentBalanceCents ?? 0) &&
      paymentType !== "nsf_reversal";
    const payoffMismatch =
      paymentType === "payoff" &&
      principal > 0 &&
      principal !== (note.currentBalanceCents ?? 0);
    const noteAlreadyPaidOff =
      isEndedNoteStatus(note.status) &&
      paymentType !== "nsf_reversal";
    // A reversal carries no typed amounts (the server derives them from the
    // original), so it is "empty" only until the original payment is named.
    const everythingZero =
      paymentType === "nsf_reversal"
        ? originalPaymentId.trim() === "" || (askPaidThrough && paidThroughDate === "")
        : grossCash === 0 && unappliedDelta === 0 && principalApplied === 0;

    return {
      principal,
      interest,
      escrow,
      lateFee,
      grossCash,
      principalApplied,
      unappliedDelta,
      newCurrentBalance,
      newUnappliedBalance,
      exceedsUnapplied,
      applyTotal,
      applyMismatch,
      exceedsBalance,
      payoffMismatch,
      noteAlreadyPaidOff,
      everythingZero,
    };
  }, [
    paymentType,
    principalDollars,
    interestDollars,
    escrowDollars,
    lateFeeDollars,
    partialDollars,
    unappliedApplyDollars,
    originalPaymentId,
    askPaidThrough,
    paidThroughDate,
    note.currentBalanceCents,
    note.unappliedBalanceCents,
    note.status,
  ]);

  const operationKey = useOperationKey();
  const submitMutation = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = {
        paymentDate,
        paymentMethod,
        paymentType,
        referenceNumber: referenceNumber || undefined,
        notes: paymentNotes || undefined,
      };

      if (paymentType === "partial") {
        body.unappliedCents = dollarsToCents(partialDollars);
      } else if (paymentType === "unapplied_apply") {
        body.unappliedCents = -dollarsToCents(unappliedApplyDollars);
        body.principalCents = dollarsToCents(principalDollars);
        body.interestCents = dollarsToCents(interestDollars);
        body.escrowCents = dollarsToCents(escrowDollars);
        body.lateFeeCents = dollarsToCents(lateFeeDollars);
      } else if (paymentType === "extra_principal") {
        body.principalCents = dollarsToCents(principalDollars);
      } else if (paymentType === "nsf_reversal") {
        // NSF reversal: the server backs out EXACTLY what the original
        // payment posted (every bucket, including unapplied funds). Re-typed
        // dollar figures used to be trusted as-is, so a reversal could move
        // the balance by an amount no payment ever posted.
        body.originalPaymentId = originalPaymentId.trim();
        if (askPaidThrough) body.paidThroughDate = paidThroughDate;
      } else {
        // regular | payoff
        body.principalCents = dollarsToCents(principalDollars);
        body.interestCents = dollarsToCents(interestDollars);
        body.escrowCents = dollarsToCents(escrowDollars);
        body.lateFeeCents = dollarsToCents(lateFeeDollars);
      }

      // Route via apiRequest so we inherit:
      //   - centralized CSRF (csrf_token cookie → x-csrf-token header)
      //   - Idempotency-Key (mandatory here — every ledger write is
      //     irreversible without an explicit NSF reversal, so a
      //     mid-flight network retry must collapse to one effect)
      //   - 401 → Clerk session-touch → retry
      //   - 30s timeout + standardized error envelope parsing
      const res = await apiRequest(
        "POST",
        `/api/notes/${note.id}/payments`,
        body,
        // Held across retries of THIS payment (a new key per click recorded
        // a timed-out payment twice).
        { idempotencyKey: operationKey.keyFor({ noteId: note.id, ...body }) },
      );
      return res.json();
    },
    onSuccess: (recorded: { nextPaymentDate?: string | null; status?: string }) => {
      operationKey.settle();
      if (paymentType === "nsf_reversal") {
        toast({
          title: undoesApply ? "Held funds put back" : "Bounced payment reversed",
          description: `${undoesApply && reversing ? `${fmtUsd(-reversing.unappliedCents)} is held again. ` : ""}${
            recorded.nextPaymentDate
              ? `The next payment due is now ${formatDate(recorded.nextPaymentDate)}.`
              : "The balance is restored."
          }`,
        });
      } else {
        toast({ title: "Payment recorded", description: `${typeMeta.label} logged.${recorded.status === "paid_off" ? " The note is now paid off." : ""}` });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/notes", note.id] });
      queryClient.invalidateQueries({ queryKey: ["/api/notes", note.id, "payments"] });
      queryClient.invalidateQueries({ queryKey: ["/api/notes"] });
      handleClose();
    },
    onError: (err: Error) => {
      if (asksForPaidThrough(err)) {
        setAskPaidThrough(true);
        return;
      }
      toast({ title: "Couldn't record payment", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Record payment</DialogTitle>
          <DialogDescription>
            Logged against note {note.noteNumber} ({note.payerName}).
            Current balance {fmtUsd(note.currentBalanceCents)}.
            {note.unappliedBalanceCents > 0 && (
              <> Unapplied funds on hand: <span className="font-semibold">{fmtUsd(note.unappliedBalanceCents)}</span>.</>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="payment-type">Type</Label>
            <Select value={paymentType} onValueChange={(v) => setPaymentType(v as NotePaymentType)}>
              <SelectTrigger id="payment-type"><SelectValue /></SelectTrigger>
              <SelectContent>
                {TYPE_OPTIONS.map((t) => (
                  <SelectItem key={t.value} value={t.value}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">{typeMeta.help}</p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="payment-date">Date</Label>
              <Input
                id="payment-date"
                type="date"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="payment-method">Method</Label>
              <Select value={paymentMethod} onValueChange={(v) => setPaymentMethod(v as typeof paymentMethod)}>
                <SelectTrigger id="payment-method"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="ach">ACH</SelectItem>
                  <SelectItem value="check">Check</SelectItem>
                  <SelectItem value="wire">Wire</SelectItem>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="other">Other</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {paymentType === "partial" && (
            <div className="space-y-1.5">
              <Label htmlFor="partial">Amount (held in unapplied)</Label>
              <Input
                id="partial"
                inputMode="decimal"
                placeholder="0.00"
                value={partialDollars}
                onChange={(e) => setPartialDollars(e.target.value)}
              />
            </div>
          )}

          {paymentType === "extra_principal" && (
            <div className="space-y-1.5">
              <Label htmlFor="extra-principal">Principal (extra)</Label>
              <Input
                id="extra-principal"
                inputMode="decimal"
                placeholder="0.00"
                value={principalDollars}
                onChange={(e) => setPrincipalDollars(e.target.value)}
              />
            </div>
          )}

          {paymentType === "unapplied_apply" && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="apply-from">Amount to draw from unapplied</Label>
                <Input
                  id="apply-from"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={unappliedApplyDollars}
                  onChange={(e) => setUnappliedApplyDollars(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  Available: {fmtUsd(note.unappliedBalanceCents)}
                </p>
              </div>
              <BucketsGrid
                principalDollars={principalDollars} setPrincipalDollars={setPrincipalDollars}
                interestDollars={interestDollars} setInterestDollars={setInterestDollars}
                escrowDollars={escrowDollars} setEscrowDollars={setEscrowDollars}
                lateFeeDollars={lateFeeDollars} setLateFeeDollars={setLateFeeDollars}
              />
            </>
          )}

          {(paymentType === "regular" || paymentType === "payoff") && (
            <BucketsGrid
              principalDollars={principalDollars} setPrincipalDollars={setPrincipalDollars}
              interestDollars={interestDollars} setInterestDollars={setInterestDollars}
              escrowDollars={escrowDollars} setEscrowDollars={setEscrowDollars}
              lateFeeDollars={lateFeeDollars} setLateFeeDollars={setLateFeeDollars}
            />
          )}

          {paymentType === "nsf_reversal" && (
            <div className="space-y-1.5">
              <Label htmlFor="orig-id">Entry to reverse</Label>
              <Select
                value={originalPaymentId}
                onValueChange={(v) => {
                  setOriginalPaymentId(v);
                  setAskPaidThrough(false);
                  setPaidThroughDate("");
                }}
              >
                <SelectTrigger id="orig-id" aria-label="Entry to reverse">
                  <SelectValue placeholder={paymentsQuery.isLoading ? "Loading payments…" : "Choose the entry"} />
                </SelectTrigger>
                <SelectContent>
                  {reversiblePayments(paymentsQuery.data?.payments ?? []).map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {formatPaymentChoice(p)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {paymentsQuery.isError ? (
                <p className="text-xs text-destructive" role="alert">Couldn't load this note's payments. Close and reopen to try again.</p>
              ) : paymentsQuery.data && reversiblePayments(paymentsQuery.data.payments).length === 0 ? (
                <p className="text-xs text-muted-foreground">There are no recorded payments on this note to reverse.</p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {undoesApply
                  ? "The money goes back to held funds and comes off the loan. Any month it paid is due again. If the part payment itself bounced, reverse that next."
                  : "The reversal backs out exactly what that entry posted — you don't re-enter the amounts. Any month it paid is due again. If its money was held and then applied, reverse the \"Apply held funds\" entry first."}
              </p>
              {askPaidThrough && (
                <div className="space-y-1.5 pt-2" role="alert">
                  <Label htmlFor="paid-through">Paid through, without that payment</Label>
                  <Input
                    id="paid-through"
                    type="date"
                    value={paidThroughDate}
                    onChange={(e) => setPaidThroughDate(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    This note's records don't show what it was paid through before that payment. Nothing was recorded.
                    Enter the due date of the last month that is fully paid, then record again.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Trust banner: warn before user commits when something is off.
              Linnea: "if the math doesn't reconcile I want to know before
              I hit the button, not after." Soft warnings (yellow) don't
              block; hard blockers (red) disable submit. */}
          {(preview.exceedsUnapplied ||
            preview.applyMismatch ||
            preview.exceedsBalance ||
            preview.payoffMismatch ||
            preview.noteAlreadyPaidOff) && (
            <div
              role="alert"
              data-testid="record-payment-warning"
              className={`rounded-md border p-3 text-sm flex items-start gap-2 ${
                preview.exceedsUnapplied || preview.applyMismatch || preview.noteAlreadyPaidOff
                  ? "border-destructive/40 bg-destructive/5 text-foreground"
                  : "border-acr-warning/30 bg-acr-warning/5 text-foreground"
              }`}
            >
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-acr-warning" aria-hidden="true" />
              <div className="space-y-1">
                {preview.noteAlreadyPaidOff && (
                  <p>
                    This note is <strong>{noteStatusLabel(note.status).toLowerCase()}</strong>. Recording
                    a new payment will create an orphan ledger entry and corrupt the
                    year's interest totals. Use Reversal instead if a prior payment bounced.
                  </p>
                )}
                {preview.exceedsUnapplied && (
                  <p>
                    Draw of {fmtUsd(dollarsToCents(unappliedApplyDollars))} exceeds the{" "}
                    {fmtUsd(note.unappliedBalanceCents)} held in unapplied funds.
                  </p>
                )}
                {preview.applyMismatch && (
                  <p>
                    You are drawing {fmtUsd(dollarsToCents(unappliedApplyDollars))}, but principal, interest, escrow and
                    late fee add up to {fmtUsd(preview.applyTotal)}. They must match.
                  </p>
                )}
                {preview.exceedsBalance && (
                  <p>
                    Principal of {fmtUsd(preview.principal)} exceeds the current
                    balance of {fmtUsd(note.currentBalanceCents)} — did you mean to
                    record a payoff instead?
                  </p>
                )}
                {preview.payoffMismatch && (
                  <p>
                    Payoff principal of {fmtUsd(preview.principal)} doesn't match
                    the current balance of {fmtUsd(note.currentBalanceCents)}. Use
                    the payoff calculator to compute per-diem first if the difference is
                    intentional; otherwise this will leave a stub balance behind.
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Preview totals — the "before you commit" panel. Visible
              whenever any input has a value so the operator can sanity-check
              the math before the irreversible submit. */}
          {/* A reversal's amounts come from the original payment on the
              server; a preview built from the (hidden, zero) inputs would show
              "no change" right before an irreversible reversal. */}
          {!preview.everythingZero && paymentType !== "nsf_reversal" && (
            <div
              className="rounded-md border bg-muted/30 p-3 text-sm space-y-1.5"
              data-testid="record-payment-preview"
              aria-label="Payment preview"
            >
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">Gross cash applied</span>
                <span className="tabular-nums">
                  {fmtUsd(preview.grossCash)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">New current balance</span>
                <span className="tabular-nums">
                  {fmtUsd(preview.newCurrentBalance)}{" "}
                  <span className="text-xs text-muted-foreground">
                    ({preview.principalApplied >= 0 ? "−" : "+"}
                    {fmtUsd(Math.abs(preview.principalApplied))})
                  </span>
                </span>
              </div>
              {preview.unappliedDelta !== 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">New unapplied balance</span>
                  <span className="tabular-nums">
                    {fmtUsd(preview.newUnappliedBalance)}{" "}
                    <span className="text-xs text-muted-foreground">
                      ({preview.unappliedDelta >= 0 ? "+" : "−"}
                      {fmtUsd(Math.abs(preview.unappliedDelta))})
                    </span>
                  </span>
                </div>
              )}
              {preview.newCurrentBalance === 0 && preview.principalApplied > 0 && !preview.noteAlreadyPaidOff && (
                <p data-testid="record-payment-closes-note">This clears the balance, so the note will be marked paid off.</p>
              )}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ref">Reference</Label>
              <Input
                id="ref"
                placeholder="Check #, ACH trace, etc."
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="pay-notes">Notes</Label>
              <Input
                id="pay-notes"
                placeholder="Optional"
                value={paymentNotes}
                onChange={(e) => setPaymentNotes(e.target.value)}
              />
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>{Verbs.CANCEL}</Button>
          <Button
            onClick={() => submitMutation.mutate()}
            disabled={
              submitMutation.isPending ||
              preview.everythingZero ||
              preview.exceedsUnapplied ||
              preview.applyMismatch ||
              preview.noteAlreadyPaidOff
            }
            aria-disabled={
              submitMutation.isPending ||
              preview.everythingZero ||
              preview.exceedsUnapplied ||
              preview.applyMismatch ||
              preview.noteAlreadyPaidOff
            }
            data-testid="record-payment-submit"
          >
            {submitMutation.isPending ? "Recording…" : "Record payment"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BucketsGrid(props: {
  principalDollars: string; setPrincipalDollars: (s: string) => void;
  interestDollars: string; setInterestDollars: (s: string) => void;
  escrowDollars: string; setEscrowDollars: (s: string) => void;
  lateFeeDollars: string; setLateFeeDollars: (s: string) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3">
      <div className="space-y-1.5">
        <Label htmlFor="b-principal">Principal</Label>
        <Input id="b-principal" inputMode="decimal" placeholder="0.00" value={props.principalDollars} onChange={(e) => props.setPrincipalDollars(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="b-interest">Interest</Label>
        <Input id="b-interest" inputMode="decimal" placeholder="0.00" value={props.interestDollars} onChange={(e) => props.setInterestDollars(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="b-escrow">Escrow</Label>
        <Input id="b-escrow" inputMode="decimal" placeholder="0.00" value={props.escrowDollars} onChange={(e) => props.setEscrowDollars(e.target.value)} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="b-latefee">Late fee</Label>
        <Input id="b-latefee" inputMode="decimal" placeholder="0.00" value={props.lateFeeDollars} onChange={(e) => props.setLateFeeDollars(e.target.value)} />
      </div>
    </div>
  );
}

function fmtUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(cents / 100);
}
