/**
 * Close a loss-mit case, and say what that does to the note before it happens.
 * "Modified" asks for the new terms, which are saved with the case or not at
 * all (PATCH /api/loss-mit-cases/:id).
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { formatCents } from "@shared/finance/cents";
import { CASE_OUTCOME_ENDS_NOTE, isEndedNoteStatus, noteStatusLabel } from "@shared/notes/acquiredNoteStatus";
import type { LossMitStatus } from "@shared/schema/notes-vertical";
import { parseHundredths, refreshNoteReads } from "./noteLifecycleForm";

export interface NoteTerms {
  id: string;
  status: string;
  interestRateBps: number;
  paymentAmountCents: number;
  maturityDate: string;
  nextPaymentDate: string | null;
}

const OUTCOMES: ReadonlyArray<{ value: LossMitStatus; label: string }> = [
  { value: "closed_cured", label: "Cured: borrower brought current" },
  { value: "closed_modified", label: "Modified: note terms changed" },
  { value: "closed_dil", label: "Deed-in-lieu accepted" },
  { value: "closed_short_sale", label: "Short sale closed" },
  { value: "closed_foreclosed", label: "Foreclosure completed" },
  { value: "closed_charged_off", label: "Charged off" },
];

function effectOnNote(outcome: LossMitStatus, noteStatus: string): string {
  if (outcome === "closed_modified") return "The new terms are saved on the note when the case closes. The old ones stay in its history.";
  const ends = CASE_OUTCOME_ENDS_NOTE[outcome];
  if (!ends) return "The note stays open. Its status follows its payments, so record what the borrower paid.";
  if (isEndedNoteStatus(noteStatus)) return `The note is already ${noteStatusLabel(noteStatus).toLowerCase()} and stays that way.`;
  const effect = `The note becomes ${noteStatusLabel(ends).toLowerCase()}. It stops aging, gets no more statements or reminders, and its balance is kept as history.`;
  return outcome === "closed_short_sale"
    ? `Record the sale money as a payment on the note first. What is left after that is written off. ${effect}`
    : effect;
}

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;

export function CloseLossMitCaseDialog({ caseId, note, onClose }: { caseId: string; note: NoteTerms; onClose: () => void }) {
  const { toast } = useToast();
  const [outcome, setOutcome] = useState<LossMitStatus>("closed_cured");
  const [rate, setRate] = useState((note.interestRateBps / 100).toFixed(2));
  const [payment, setPayment] = useState((note.paymentAmountCents / 100).toFixed(2));
  const [maturity, setMaturity] = useState(note.maturityDate);
  const [nextDue, setNextDue] = useState(note.nextPaymentDate ?? "");
  const [typedStart, setTypedStart] = useState<string | null>(null);
  const modified = outcome === "closed_modified";

  // The day interest is paid up to, from the payoff engine: a new rate starts there.
  const settled = useQuery<{ accrualStart: string }>({
    queryKey: ["/api/notes", note.id, "payoff", "interest-paid-to"],
    queryFn: async () => (await apiRequest("GET", `/api/notes/${note.id}/payoff`)).json(),
    enabled: modified && !isEndedNoteStatus(note.status),
  });
  const start = typedStart ?? settled.data?.accrualStart ?? "";

  const rateBps = parseHundredths(rate);
  const paymentCents = parseHundredths(payment);
  const terms = {
    interestRateBps: rateBps !== null && rateBps !== note.interestRateBps ? rateBps : undefined,
    paymentAmountCents: paymentCents !== null && paymentCents !== note.paymentAmountCents ? paymentCents : undefined,
    maturityDate: maturity !== "" && maturity !== note.maturityDate ? maturity : undefined,
    nextPaymentDate: nextDue !== "" && nextDue !== note.nextPaymentDate ? nextDue : undefined,
    effectiveDate: start || undefined,
  };
  const changes = [
    terms.interestRateBps !== undefined && `Interest rate: ${pct(note.interestRateBps)} to ${pct(terms.interestRateBps)}`,
    terms.paymentAmountCents !== undefined && `Monthly payment: ${formatCents(note.paymentAmountCents)} to ${formatCents(terms.paymentAmountCents)}`,
    terms.maturityDate !== undefined && `Maturity: ${formatDate(note.maturityDate)} to ${formatDate(terms.maturityDate)}`,
    terms.nextPaymentDate !== undefined &&
      `Next due date: ${note.nextPaymentDate ? formatDate(note.nextPaymentDate) : "not on file"} to ${formatDate(terms.nextPaymentDate)}`,
  ].filter((c): c is string => typeof c === "string");
  const badPayment = paymentCents === null || (paymentCents === 0 && note.paymentAmountCents !== 0);
  const badNumbers = rateBps === null || badPayment;

  // allow-no-invalidation: refreshNoteReads refreshes every note read
  const submit = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("PATCH", `/api/loss-mit-cases/${caseId}`, { status: outcome, ...(modified ? { terms } : {}) });
      return res.json() as Promise<{ note: { status: string } | null }>;
    },
    onSuccess: ({ note: after }) => {
      toast({ title: "Case closed", description: after ? `This note is now ${noteStatusLabel(after.status).toLowerCase()}.` : undefined });
      refreshNoteReads();
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && !submit.isPending && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Close case</DialogTitle>
          <DialogDescription>How did this resolve?</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="case-outcome">Outcome</Label>
            <Select value={outcome} onValueChange={(v) => setOutcome(v as LossMitStatus)}>
              <SelectTrigger id="case-outcome"><SelectValue /></SelectTrigger>
              <SelectContent>
                {OUTCOMES.map((o) => (
                  <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-sm text-muted-foreground" data-testid="case-outcome-effect">{effectOnNote(outcome, note.status)}</p>
          </div>

          {modified && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="terms-rate">Interest rate (% a year)</Label>
                  <Input id="terms-rate" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} aria-invalid={rateBps === null} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="terms-payment">Monthly payment</Label>
                  <Input id="terms-payment" inputMode="decimal" value={payment} onChange={(e) => setPayment(e.target.value)} aria-invalid={badPayment} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="terms-maturity">Maturity date</Label>
                  <Input id="terms-maturity" type="date" value={maturity} onChange={(e) => setMaturity(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="terms-next-due">Next due date</Label>
                  <Input id="terms-next-due" type="date" value={nextDue} onChange={(e) => setNextDue(e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="terms-start">New terms start</Label>
                  <Input id="terms-start" type="date" value={start} onChange={(e) => setTypedStart(e.target.value)} aria-describedby="terms-start-help" />
                </div>
              </div>
              <p id="terms-start-help" className="text-xs text-muted-foreground">
                {settled.isError ? "We couldn't load the day interest is paid up to. Leave the start blank to use that day. " : ""}
                A new rate starts on the day interest is paid up to, because a note holds one rate at a time and earlier days must keep the old one.
              </p>
              {badNumbers && (
                <p role="alert" className="text-sm text-destructive">Enter the rate and payment as plain numbers with at most two decimals, such as 5.25 and 412.50.</p>
              )}
              <div className="text-sm" data-testid="terms-changes">
                {changes.length === 0 ? (
                  <p>No terms change.</p>
                ) : (
                  <>
                    <p className="font-medium">What changes</p>
                    <ul className="list-disc pl-5">{changes.map((c) => <li key={c}>{c}</li>)}</ul>
                  </>
                )}
              </div>
            </>
          )}
          {submit.isError && (
            <p role="alert" className="text-sm text-destructive" data-testid="close-case-refused">{refusalMessage(submit.error)}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={submit.isPending}>{Verbs.CANCEL}</Button>
          <Button onClick={() => submit.mutate()} disabled={submit.isPending || (modified && badNumbers)} data-testid="button-close-case">
            {submit.isPending ? "Closing…" : "Close case"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
