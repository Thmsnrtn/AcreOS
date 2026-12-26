/**
 * Form 1098 — the lender's list for one tax year: which forms are ready, which
 * are missing what, and which have been issued. The lender records a missing
 * borrower tax id here, opens each form, and issues them. A borrower can
 * download their copy from the portal only after that.
 *
 * Nothing on this panel is worked out in the browser. The server derives every
 * line (server/services/form1098Batch.ts) or says what it is missing.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { AlertTriangle, CheckCircle2, Download, FileText, Loader2, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { formatDate, usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { formatTaxIdAsTyped, isValidTaxId, taxIdFormatHint, type TaxIdType } from "@shared/taxIdentity";

interface Loan1098 {
  source: "originated" | "acquired";
  loanId: string | null;
  noteRef: string;
  borrowerName: string;
  borrowerTaxIdMasked: string | null;
  status: "ready" | "missing" | "not_required";
  missing: string[];
  missingCodes: string[];
  notRequiredReason: string | null;
  box1Cents: number | null;
  box2Cents: number | null;
  issuedAt: string | null;
  /** The records have moved since it was issued: it needs issuing again. */
  changedSinceIssued: boolean;
}

interface Batch1098 {
  taxYear: number;
  loans: Loan1098[];
  formPdfs: Array<{ noteRef: string; pdfBase64: string }>;
}

/** The last three years that have ended. A running year has no form yet. */
const LAST_ENDED_YEAR = new Date().getFullYear() - 1;
const YEARS = [LAST_ENDED_YEAR, LAST_ENDED_YEAR - 1, LAST_ENDED_YEAR - 2];

const loanLabel = (loan: Loan1098) =>
  `${loan.borrowerName || "No borrower on file"} · ${loan.source === "originated" ? `Note #${loan.loanId}` : loan.noteRef.replace(/^ANOTE-/, "Note ")}`;

const errorText = (err: unknown) =>
  (err instanceof ApiError ? err.body?.message : null) ?? "We couldn't reach the server. Check your connection and try again.";
const needsOwnTaxDetails = (err: unknown) => err instanceof ApiError && err.body?.error === "tax_identity_missing";

export function Form1098Panel() {
  const { toast } = useToast();
  const [taxYear, setTaxYear] = useState(LAST_ENDED_YEAR);
  const [batch, setBatch] = useState<Batch1098 | null>(null);

  // allow-no-invalidation: the list renders from this mutation's result; no cached query reads it
  const check = useMutation({
    mutationFn: async (year: number) => (await apiRequest("POST", `/api/accounting/1098-batch?taxYear=${year}`)).json() as Promise<Batch1098>,
    onSuccess: setBatch,
  });

  // allow-no-invalidation: the list is read again from the server through `check`
  const issue = useMutation({
    mutationFn: async (noteRefs: string[]) =>
      (await apiRequest("POST", "/api/accounting/1098-batch/issue", { taxYear, noteRefs })).json(),
    onSuccess: (_data, noteRefs) => {
      toast({
        title: noteRefs.length === 1 ? "Form issued" : `${noteRefs.length} forms issued`,
        description: "Borrowers with a portal link can download their copy now. Nothing was sent to them or to the IRS.",
      });
      check.mutate(taxYear);
    },
  });

  const ready = batch?.loans.filter((l) => l.status === "ready") ?? [];
  const missing = batch?.loans.filter((l) => l.status === "missing") ?? [];
  const notRequired = batch?.loans.filter((l) => l.status === "not_required") ?? [];
  const isIssued = (l: Loan1098) => l.issuedAt !== null && !l.changedSinceIssued;
  const toIssue = ready.filter((l) => !isIssued(l));

  return (
    <Card className="mb-6" id="form-1098" data-testid="form-1098-panel">
      <div className="p-5 space-y-4">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Form 1098 — mortgage interest you received</h2>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Checks every loan for the year and lists which forms are ready and which are missing something. A form is
            never filled in with a guess. A borrower can download their copy from the portal once you issue it.
          </p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="form-1098-year">Tax year</Label>
            <Select
              value={String(taxYear)}
              onValueChange={(v) => {
                setTaxYear(Number(v));
                setBatch(null);
                check.reset();
              }}
            >
              <SelectTrigger id="form-1098-year" className="w-32" data-testid="form-1098-year">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {YEARS.map((y) => (
                  <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={() => check.mutate(taxYear)} disabled={check.isPending} data-testid="button-check-1098s">
            {check.isPending ? (
              <Loader2 className="w-4 h-4 mr-1.5 animate-spin" aria-hidden="true" />
            ) : (
              <FileText className="w-4 h-4 mr-1.5" aria-hidden="true" />
            )}
            {batch ? "Check again" : "Check Form 1098s"}
          </Button>
          {toIssue.length > 0 && (
            <Button
              variant="outline"
              onClick={() => issue.mutate(toIssue.map((l) => l.noteRef))}
              disabled={issue.isPending || check.isPending}
              data-testid="button-issue-all-1098s"
            >
              Issue all {toIssue.length} ready
            </Button>
          )}
        </div>

        {check.isError && (
          <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive/50 bg-destructive/5 p-3 text-sm" data-testid="form-1098-error">
            <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
            <p>
              {needsOwnTaxDetails(check.error) ? (
                <>
                  A Form 1098 names you as the lender, and your own tax details are not complete yet.{" "}
                  <Link href="/settings/tax-identity" className="underline underline-offset-2">Add them in Settings</Link>, then check again.
                </>
              ) : (
                errorText(check.error)
              )}
            </p>
          </div>
        )}

        {batch && batch.loans.length === 0 && (
          <p className="text-sm text-muted-foreground" data-testid="form-1098-empty">There are no loans in your book to check.</p>
        )}

        {ready.length > 0 && (
          <section aria-labelledby="form-1098-ready">
            <h3 id="form-1098-ready" className="text-sm font-semibold mb-2">Ready ({ready.length})</h3>
            <ul className="divide-y divide-border">
              {ready.map((loan) => (
                <li key={loan.noteRef} className="py-3 flex flex-wrap items-center justify-between gap-3" data-testid={`form-1098-ready-${loan.noteRef}`}>
                  <div>
                    <p className="font-medium">{loanLabel(loan)}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      Interest received {usd((loan.box1Cents ?? 0) / 100)} · Principal {usd((loan.box2Cents ?? 0) / 100)} · Tax ID {loan.borrowerTaxIdMasked}
                    </p>
                    {loan.changedSinceIssued && (
                      <p className="text-xs text-acr-warn mt-1" data-testid={`form-1098-changed-${loan.noteRef}`}>
                        The records have changed since you issued this form. The borrower can't download a copy until you issue it again.
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <DownloadForm batch={batch!} loan={loan} />
                    {loan.issuedAt && isIssued(loan) ? (
                      <span className="inline-flex items-center gap-1 text-sm text-acr-pos" data-testid={`form-1098-issued-${loan.noteRef}`}>
                        <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                        Issued {formatDate(loan.issuedAt)}
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        onClick={() => issue.mutate([loan.noteRef])}
                        disabled={issue.isPending || check.isPending}
                        aria-label={`${loan.changedSinceIssued ? "Issue again" : "Issue"}: Form 1098 for ${loanLabel(loan)}`}
                        data-testid={`button-issue-1098-${loan.noteRef}`}
                      >
                        {loan.changedSinceIssued ? "Issue again" : "Issue"}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {missing.length > 0 && (
          <section aria-labelledby="form-1098-missing">
            <h3 id="form-1098-missing" className="text-sm font-semibold mb-2">Missing something ({missing.length})</h3>
            <ul className="divide-y divide-border">
              {missing.map((loan) => (
                <li key={loan.noteRef} className="py-3 space-y-2" data-testid={`form-1098-missing-${loan.noteRef}`}>
                  <p className="font-medium">{loanLabel(loan)}</p>
                  <ul className="list-disc pl-5 text-sm text-muted-foreground">
                    {loan.missing.map((m) => (
                      <li key={m}>{m.charAt(0).toUpperCase() + m.slice(1)}.</li>
                    ))}
                  </ul>
                  {loan.missingCodes.some((c) => c.startsWith("BORROWER_TIN")) &&
                    (loan.source === "originated" ? (
                      <BorrowerTaxIdForm loan={loan} onSaved={() => check.mutate(taxYear)} />
                    ) : (
                      <Button asChild size="sm" variant="outline">
                        <Link href={`/notes/${loan.loanId}`}>Add the tax ID on the note</Link>
                      </Button>
                    ))}
                </li>
              ))}
            </ul>
          </section>
        )}

        {notRequired.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm">
              No form needed ({notRequired.length})
            </summary>
            <ul className="mt-2 space-y-1 text-sm text-muted-foreground">
              {notRequired.map((loan) => (
                <li key={loan.noteRef}>{loanLabel(loan)}: {loan.notRequiredReason}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Card>
  );
}

function DownloadForm({ batch, loan }: { batch: Batch1098; loan: Loan1098 }) {
  const pdf = batch.formPdfs.find((p) => p.noteRef === loan.noteRef);
  if (!pdf) return null;
  return (
    <Button asChild size="sm" variant="outline">
      <a
        href={`data:application/pdf;base64,${pdf.pdfBase64}`}
        download={`1098-${batch.taxYear}-${loan.noteRef}.pdf`}
        aria-label={`Download Form 1098 for ${loanLabel(loan)}`}
        data-testid={`link-1098-pdf-${loan.noteRef}`}
      >
        <Download className="w-4 h-4 mr-1.5" aria-hidden="true" /> PDF
      </a>
    </Button>
  );
}

function BorrowerTaxIdForm({ loan, onSaved }: { loan: Loan1098; onSaved: () => void }) {
  const [type, setType] = useState<TaxIdType>("SSN");
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const fieldId = `tax-id-${loan.noteRef}`;

  // allow-no-invalidation: no cached query carries a borrower's tax id; onSaved reads the list again
  const save = useMutation({
    mutationFn: async () =>
      (await apiRequest("PUT", "/api/accounting/1098-batch/borrower-tax-id", { noteId: Number(loan.loanId), taxIdType: type, taxId: value })).json(),
    onSuccess: () => {
      setValue("");
      onSaved();
    },
    onError: (err) => setProblem(errorText(err)),
  });

  return (
    <form
      className="flex flex-wrap items-end gap-3 rounded-md border border-primary/20 bg-primary/5 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        setProblem(null);
        if (!isValidTaxId(value, type)) {
          setProblem(taxIdFormatHint(type));
          return;
        }
        save.mutate();
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={`${fieldId}-type`}>Type</Label>
        <Select value={type} onValueChange={(v) => { setType(v as TaxIdType); setValue(formatTaxIdAsTyped(value, v as TaxIdType)); }}>
          <SelectTrigger id={`${fieldId}-type`} className="w-24"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="SSN">SSN</SelectItem>
            <SelectItem value="ITIN">ITIN</SelectItem>
            <SelectItem value="EIN">EIN</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor={fieldId}>Borrower's tax ID, from their Form W-9</Label>
        <Input
          id={fieldId}
          inputMode="numeric"
          autoComplete="off"
          value={value}
          onChange={(e) => setValue(formatTaxIdAsTyped(e.target.value, type))}
          aria-invalid={problem ? true : undefined}
          aria-describedby={`${fieldId}-note`}
          data-testid={`input-borrower-tax-id-${loan.noteRef}`}
        />
      </div>
      <Button type="submit" size="sm" disabled={!value || save.isPending} data-testid={`button-save-tax-id-${loan.noteRef}`}>
        {save.isPending ? "Saving…" : Verbs.SAVE}
      </Button>
      <p id={`${fieldId}-note`} className="basis-full text-xs text-muted-foreground flex items-center gap-1.5">
        {problem ? (
          <span role="alert" className="text-destructive">{problem}</span>
        ) : (
          <>
            <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
            Stored encrypted. Only the last four digits are shown after you save it.
          </>
        )}
      </p>
    </form>
  );
}
