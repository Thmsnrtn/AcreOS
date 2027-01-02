/**
 * The certificate / deed ledger for one position — V-Tax-1 T3b. Under the
 * redemption clock. Lien amount, rate, deadline and what it rests on,
 * subsequent taxes paid, interest (encoded states only), the notices the
 * operator recorded, and the foreclosure-filing deadline — each with its basis.
 *
 * A notice recorded here by hand is a RECORD of one the operator sent
 * outside RangeMeridian. A notice can also be sent in-product through the
 * Settlement & Documents Rail (the control below the position record):
 * those entries are written from the mail provider's receipt and carry
 * its id. Whether subsequent taxes are reimbursed is the county
 * procedure's rule, shown with its source, never added in by RangeMeridian.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { BookOpen, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { parseDollarsInput } from "@/lib/dollars-input";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import type { CertificateLedger } from "@shared/tax/ledger";
import {
  REDEMPTION_NOTICE_DRAFT_TEXT,
  REDEMPTION_NOTICE_FAILURE_TEXT,
  redemptionNoticeReceiptText,
  redemptionNoticeRefusalText,
  type RedemptionNoticeDelivery,
} from "./redemptionNoticeCopy";
import { CorrectionHistory } from "./CorrectCertificate";
import { OwnerAddressButton } from "./OwnerMailingAddress";

const usd = (c: number) => `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
type Kind = "subsequent_tax_paid" | "redemption_notice_recorded" | "foreclosure_filing_deadline";
const KIND_LABEL: Record<Kind, string> = {
  subsequent_tax_paid: "A subsequent tax you paid",
  redemption_notice_recorded: "A redemption notice you sent",
  foreclosure_filing_deadline: "The foreclosure-filing deadline",
};

/** A payment recorded or taken off changes this record and the costs on the property's tax history. */
function refreshLedgerReads(ledgerKey: string) {
  void queryClient.invalidateQueries({ predicate: ({ queryKey: [k] }) => typeof k === "string" && (k === ledgerKey || k.endsWith("/tax-history")) });
}

export function CertificateLedgerPanel({ certificateId }: { certificateId: string }) {
  const key = `/api/tax-certificates/${certificateId}/ledger`;
  const q = useQuery<{ ledger: CertificateLedger }>({ queryKey: [key] });
  if (q.isLoading) return <Skeleton className="h-32" aria-label="Loading the position record" />;
  if (q.isError || !q.data?.ledger) return <QueryErrorState error={q.error} onRetry={() => void q.refetch()} isRetrying={q.isFetching} title="The position record could not be loaded" />;
  const l = q.data.ledger;
  return (
    <section className="space-y-2 text-sm" aria-label="Position record" data-testid={`certificate-ledger-${certificateId}`}>
      <h3 className="flex items-center gap-2 font-semibold"><BookOpen className="h-4 w-4" aria-hidden="true" />Position record</h3>
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted-foreground">Lien amount</dt><dd><span className="tabular-nums">{usd(l.lienAmount.amountCents)}</span> <span className="text-xs text-muted-foreground">— {l.lienAmount.basis}</span></dd>
        <dt className="text-muted-foreground">Rate</dt><dd>{l.rate.text}</dd>
        <dt className="text-muted-foreground">Redemption deadline</dt><dd>{formatDate(l.redemptionDeadline.date)} <span className="text-xs text-muted-foreground">— {l.redemptionDeadline.basis}</span></dd>
        <dt className="text-muted-foreground">Interest accrued</dt>
        <dd data-testid="ledger-interest">{l.interest.status === "computed" ? l.interest.text : <span className="text-muted-foreground">not computed — {l.interest.why}</span>}</dd>
        <dt className="text-muted-foreground">Subsequent taxes paid</dt>
        <dd data-testid="ledger-subsequent-taxes">
          {l.subsequentTaxes.payments.length === 0 ? (
            <span className="text-muted-foreground">none recorded</span>
          ) : (
            <>
              <span className="tabular-nums">{usd(l.subsequentTaxes.totalCents)}</span>
              <ul className="text-xs text-muted-foreground">
                {l.subsequentTaxes.payments.map((p, i) => <PaymentLine key={p.id ?? i} p={p} certificateId={certificateId} queryKey={key} />)}
              </ul>
            </>
          )}
          <p className="text-xs text-muted-foreground">Reimbursement: {l.subsequentTaxes.reimbursement.status === "stated" ? l.subsequentTaxes.reimbursement.text : l.subsequentTaxes.reimbursement.why}</p>
        </dd>
        <dt className="text-muted-foreground">Notices you sent</dt>
        <dd data-testid="ledger-notices">
          {l.notices.length === 0 ? <span className="text-muted-foreground">none recorded</span> : (
            <ul className="text-xs">{l.notices.map((n, i) => <li key={i}>{formatDate(n.sentOn)} · {n.method}{n.note ? ` · ${n.note}` : ""} — {n.source}{n.viaRail ? <> · {n.simulated === true ? "simulated — not mailed" : n.simulated === false ? "sent through RangeMeridian" : "sent through RangeMeridian — mailing status not recorded"}{n.providerId ? <> · provider id {n.providerId}</> : null}</> : null}{n.correctedSince ? <span className="block text-muted-foreground" data-testid="ledger-notice-old-figures">This notice keeps the old figures: the certificate was corrected on {formatDate(n.correctedSince)}, after it was sent.</span> : null}</li>)}</ul>
          )}
        </dd>
        <dt className="text-muted-foreground">Foreclosure-filing deadline</dt>
        <dd data-testid="ledger-foreclosure">{l.foreclosureFilingDeadline.status === "stated" ? <>{formatDate(l.foreclosureFilingDeadline.date)} <span className="text-xs text-muted-foreground">— {l.foreclosureFilingDeadline.basis}</span></> : <span className="text-muted-foreground">{l.foreclosureFilingDeadline.why}</span>}</dd>
        {l.corrections && <><dt className="text-muted-foreground">Corrections</dt><dd><CorrectionHistory corrections={l.corrections} /></dd></>}
      </dl>
      <RedemptionNoticeControl certificateId={certificateId} queryKey={key} />
      <LedgerEntryForm certificateId={certificateId} queryKey={key} />
    </section>
  );
}

/**
 * One later-tax payment. A mistyped one is taken off the total by a correcting
 * entry linked to it; the line stays, struck through, with the reason.
 */
function PaymentLine({ p, certificateId, queryKey }: { p: CertificateLedger["subsequentTaxes"]["payments"][number]; certificateId: string; queryKey: string }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  // allow-no-invalidation: refreshLedgerReads refreshes this record and the tax history
  const correct = useMutation({
    mutationFn: async () => { await apiRequest("POST", `${queryKey}/${p.id}/correction`, { source: reason.trim() }); },
    onSuccess: () => {
      refreshLedgerReads(queryKey);
      setOpen(false);
      toast({ title: `${usd(p.amountCents)} taken off the total`, description: "If you paid a different amount, record it below." });
    },
    onError: (err) => toast({ title: "Not taken off", description: err instanceof ApiError ? (err.body?.message ?? err.message) : String(err), variant: "destructive" }),
  });
  const what = <>{formatDate(p.paidOn)}{p.taxYear ? ` · ${p.taxYear} taxes` : ""} · <span className="tabular-nums">{usd(p.amountCents)}</span> — {p.source}</>;
  if (p.corrected) return <li data-testid="tax-payment-corrected"><s>{what}</s> · taken off the total {formatDate(p.corrected.on)}: {p.corrected.reason}</li>;
  const id = `correct-${certificateId}-${p.id}`;
  return (
    <li data-testid="tax-payment">
      {what}
      {p.id && !open && <Button type="button" size="sm" variant="ghost" className="ml-1 h-auto px-1 py-0 text-xs underline" aria-label={`Correct the ${usd(p.amountCents)} payment of ${formatDate(p.paidOn)}`} onClick={() => setOpen(true)} data-testid="button-correct-tax-payment">Correct</Button>}
      {open && (
        <form className="my-1 space-y-1 rounded-md border p-2" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) correct.mutate(); }}>
          <Label htmlFor={id} className="text-xs">Why this entry is wrong</Label>
          <Input id={id} className="h-8" maxLength={500} placeholder="Typed $9,000 for $900" value={reason} onChange={(e) => setReason(e.target.value)} />
          <p>This takes {usd(p.amountCents)} off the total and keeps the entry on the record. It can be done once. Then record the right payment below.</p>
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>{Verbs.CANCEL}</Button>
            <Button type="submit" size="sm" disabled={!reason.trim() || correct.isPending} data-testid="button-confirm-correct-tax-payment">{correct.isPending ? "Saving…" : "Take it off the total"}</Button>
          </div>
        </form>
      )}
    </li>
  );
}

type NoticeOutcome =
  | { kind: "sent"; text: string; expectedDeliveryDate: string | null }
  | { kind: "draft" }
  | { kind: "refused"; text: string; needsAddress?: boolean }
  | { kind: "failed" };

type NoticeLane = "certified_mail" | "mail" | "download";
const LANE_LABEL: Record<NoticeLane, string> = {
  certified_mail: "Certified mail",
  mail: "Mail",
  download: "Download a draft (you mail it yourself)",
};

/**
 * Send the statutory redemption notice through the rail (T-P1 / T-DEF-3).
 * The endpoint is fail-closed: a 422 names its reason and nothing was
 * sent; a mail lane answers only with the provider's receipt; download
 * returns a draft and records nothing. The outcome line below renders
 * exactly which of those happened — a refusal or a failure never reads
 * as a send.
 */
function RedemptionNoticeControl({ certificateId, queryKey }: { certificateId: string; queryKey: string }) {
  const [lane, setLane] = useState<NoticeLane>("certified_mail");
  const [amount, setAmount] = useState("");
  const [amountSource, setAmountSource] = useState("");
  const [amountAsOf, setAmountAsOf] = useState("");
  const [outcome, setOutcome] = useState<NoticeOutcome | null>(null);
  const typed = parseDollarsInput(amount);
  const amountProblem =
    typed.kind === "invalid" ? "Enter the amount as dollars and cents, like 1,239.84."
      : (typed.kind === "blank") !== (amountSource.trim() === "") ? "Give both the amount and where it comes from, or leave both blank."
        : typed.kind === "blank" && amountAsOf ? "The date is for the county's figure. Enter the figure too, or clear the date."
          : null;

  const send = useMutation({
    mutationFn: async (): Promise<NoticeOutcome> => {
      const body: Record<string, unknown> = { delivery: lane };
      if (typed.kind === "amount") {
        body.redemptionAmountCents = typed.cents;
        body.redemptionAmountSource = amountSource.trim();
        if (amountAsOf) body.redemptionAmountAsOf = amountAsOf;
      }
      const res = await apiRequest("POST", `/api/tax-certificates/${certificateId}/redemption-notice`, body);
      if (lane === "download") {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `redemption-notice-${certificateId}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        return { kind: "draft" };
      }
      const data = (await res.json()) as { delivery: RedemptionNoticeDelivery };
      return { kind: "sent", text: redemptionNoticeReceiptText(data.delivery), expectedDeliveryDate: data.delivery.expectedDeliveryDate };
    },
    onSuccess: (o) => {
      setOutcome(o);
      if (o.kind === "sent") queryClient.invalidateQueries({ queryKey: [queryKey] });
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 422) {
        const details = err.body?.details as { reason?: unknown } | undefined;
        setOutcome({ kind: "refused", text: redemptionNoticeRefusalText(details?.reason, err.body?.message), needsAddress: details?.reason === "recipient_incomplete" });
      } else if (err instanceof ApiError && err.status === 400 && err.body?.message) {
        // A delivery-lane refusal (e.g. no verified sender identity): the
        // server's message is written for the operator — show it as-is.
        setOutcome({ kind: "refused", text: `Not sent — ${err.body.message}` });
      } else {
        setOutcome({ kind: "failed" });
      }
    },
  });

  const id = `notice-${certificateId}`;
  return (
    <div className="space-y-2 rounded-md border p-3 text-xs" data-testid="redemption-notice-control">
      <h4 className="flex items-center gap-2 text-sm font-semibold"><Send className="h-4 w-4" aria-hidden="true" />Send redemption notice</h4>
      <p className="text-muted-foreground">Drafted from this certificate and the county procedure on record. If the county's requirements are not recorded, the amount cannot be determined, or the owner's address is incomplete, RangeMeridian refuses and nothing is sent.</p>
      <OwnerAddressButton certificateId={certificateId} buttonLabel="Owner's name and address" testId="button-owner-address" />
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-delivery`} className="text-xs">Delivery</Label>
          <select id={`${id}-delivery`} data-testid="notice-delivery" className="h-8 w-full rounded-md border bg-background px-2" value={lane} onChange={(e) => setLane(e.target.value as NoticeLane)}>
            {(Object.keys(LANE_LABEL) as NoticeLane[]).map((k) => <option key={k} value={k}>{LANE_LABEL[k]}</option>)}
          </select>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-amount`} className="text-xs">The county's payoff figure $ (used on the notice instead of our own)</Label>
          <Input id={`${id}-amount`} data-testid="notice-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-8" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-amount-as-of`} className="text-xs">Date of the county's figure (if you know it)</Label>
          <Input id={`${id}-amount-as-of`} data-testid="notice-amount-as-of" type="date" value={amountAsOf} onChange={(e) => setAmountAsOf(e.target.value)} className="h-8" />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-amount-source`} className="text-xs">Where that amount comes from</Label>
          <Input id={`${id}-amount-source`} data-testid="notice-amount-source" value={amountSource} onChange={(e) => setAmountSource(e.target.value)} className="h-8" />
        </div>
      </div>
      <p className="text-muted-foreground">Leave the county's figure blank and the notice states our own: the certificate plus interest. Later taxes you recorded are named on the notice, not added in.</p>
      {amountProblem && <p className="text-muted-foreground" data-testid="notice-amount-problem">{amountProblem}</p>}
      <div className="flex justify-end">
        <Button size="sm" onClick={() => send.mutate()} disabled={send.isPending || amountProblem !== null} data-testid="button-send-notice">{send.isPending ? "Working…" : lane === "download" ? "Download draft" : "Send redemption notice"}</Button>
      </div>
      {outcome?.kind === "sent" && (
        <p data-testid="notice-outcome" role="status">{outcome.text}{outcome.expectedDeliveryDate ? ` Expected delivery: ${formatDate(outcome.expectedDeliveryDate)}.` : ""}</p>
      )}
      {outcome?.kind === "draft" && <p data-testid="notice-outcome" role="status">{REDEMPTION_NOTICE_DRAFT_TEXT}</p>}
      {outcome?.kind === "refused" && <p data-testid="notice-outcome" role="alert" className="text-destructive">{outcome.text}</p>}
      {outcome?.kind === "refused" && outcome.needsAddress && <OwnerAddressButton certificateId={certificateId} buttonLabel="Enter the owner's address" testId="button-enter-owner-address" onSaved={() => setOutcome(null)} />}
      {outcome?.kind === "failed" && <p data-testid="notice-outcome" role="alert" className="text-destructive">{REDEMPTION_NOTICE_FAILURE_TEXT}</p>}
    </div>
  );
}

function LedgerEntryForm({ certificateId, queryKey }: { certificateId: string; queryKey: string }) {
  const { toast } = useToast();
  const [kind, setKind] = useState<Kind>("subsequent_tax_paid");
  const [date, setDate] = useState("");
  const [amount, setAmount] = useState("");
  const [taxYear, setTaxYear] = useState("");
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [source, setSource] = useState("");

  // allow-no-invalidation: refreshLedgerReads refreshes this record and the tax history
  const record = useMutation({
    mutationFn: async () => {
      const body =
        kind === "subsequent_tax_paid"
          ? { kind, paidOn: date, amountCents: Math.round(Number(amount) * 100), taxYear: taxYear.trim() || null, source: source.trim() }
          : kind === "redemption_notice_recorded"
            ? { kind, sentOn: date, method: method.trim(), note: note.trim() || null, source: source.trim() }
            : { kind, date, source: source.trim() };
      return apiRequest("POST", `/api/tax-certificates/${certificateId}/ledger`, body);
    },
    onSuccess: () => {
      refreshLedgerReads(queryKey);
      toast({ title: "Recorded on the position record" });
      setDate("");
      setAmount("");
      setTaxYear("");
      setMethod("");
      setNote("");
      setSource("");
    },
    onError: (err) => toast({ title: "Not recorded", description: err instanceof ApiError ? (err.body?.message ?? err.message) : String(err), variant: "destructive" }),
  });

  const id = `ledger-${certificateId}`;
  return (
    <div className="space-y-2 rounded-md border p-3 text-xs" data-testid="ledger-entry-form">
      <div className="space-y-1 sm:w-1/2">
        <Label htmlFor={`${id}-kind`} className="text-xs">Record</Label>
        <select id={`${id}-kind`} className="h-8 w-full rounded-md border bg-background px-2" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
          {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
        </select>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="space-y-1"><Label htmlFor={`${id}-date`} className="text-xs">{kind === "subsequent_tax_paid" ? "Paid on" : kind === "redemption_notice_recorded" ? "Sent on" : "Deadline"}</Label><Input id={`${id}-date`} type="date" value={date} onChange={(e) => setDate(e.target.value)} className="h-8" /></div>
        {kind === "subsequent_tax_paid" && (
          <>
            <div className="space-y-1"><Label htmlFor={`${id}-amount`} className="text-xs">Amount $</Label><Input id={`${id}-amount`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className="h-8" /></div>
            <div className="space-y-1"><Label htmlFor={`${id}-year`} className="text-xs">Tax year</Label><Input id={`${id}-year`} inputMode="numeric" value={taxYear} onChange={(e) => setTaxYear(e.target.value)} className="h-8" /></div>
          </>
        )}
        {kind === "redemption_notice_recorded" && (
          <>
            <div className="space-y-1"><Label htmlFor={`${id}-method`} className="text-xs">How you sent it</Label><Input id={`${id}-method`} placeholder="Certified mail" value={method} onChange={(e) => setMethod(e.target.value)} className="h-8" /></div>
            <div className="space-y-1"><Label htmlFor={`${id}-note`} className="text-xs">Note</Label><Input id={`${id}-note`} value={note} onChange={(e) => setNote(e.target.value)} className="h-8" /></div>
          </>
        )}
      </div>
      <div className="space-y-1">
        <Label htmlFor={`${id}-source`} className="text-xs">{kind === "foreclosure_filing_deadline" ? "Where the deadline comes from (procedure, statute, county record)" : "Receipt or record"}</Label>
        <Input id={`${id}-source`} value={source} onChange={(e) => setSource(e.target.value)} className="h-8" />
      </div>
      <div className="flex justify-end">
        <Button size="sm" onClick={() => record.mutate()} disabled={record.isPending || !date || !source.trim()} data-testid="button-record-ledger">{record.isPending ? "Recording…" : "Record"}</Button>
      </div>
    </div>
  );
}
