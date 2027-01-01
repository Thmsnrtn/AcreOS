/**
 * COMMERCIAL FEES — percentage rent and the contractual late fee, as two cards
 * on the Commercial tab of `/leases` (client/src/components/rentals/
 * commercial-panel.tsx). No route and no nav entry: the customer nav is exactly
 * five doors.
 *
 * WHAT IT IS FOR
 * Both engines shipped with server routes and no screen:
 *   - percentage rent — the lease's terms (PATCH /api/leases/:id/commercial-
 *     terms), the tenant's reported sales (GET/POST /api/leases/:id/sales-
 *     reports) and the overage for a period (POST /api/leases/:id/percentage-
 *     rent/compute);
 *   - the contractual late fee — the lease's terms (same PATCH) and a fee
 *     proposal for one overdue charge (GET /api/leases/:id/ledger, POST
 *     /api/rent-charges/:id/commercial-late-fee).
 *
 * RECORD AND COMPUTE ONLY (founder ruling "be the rail, not the provider") —
 * the server computes; nothing here posts a charge, bills a tenant, collects
 * or moves a cent. A figure shown is a proposal the landlord invoices on their
 * own. A blank input is sent as "not recorded" (null), never as 0, and a server
 * refusal is shown as the answer, in a plain sentence.
 */

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Percent, Receipt } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { listed, overlappingReports, periodName } from "@shared/rental/salesPeriods";
import { $, Field, Loading, Pick, msg, parse, show, type CommercialLease } from "./commercial-form-kit";

type Breakpoint = "natural" | "artificial";
type Frequency = "monthly" | "quarterly" | "annual";
type LateFeeType = "flat" | "pct_of_overdue" | "per_diem" | "none";
type ReportSource = "tenant_statement" | "operator_entered";

const BREAKPOINTS: Array<[Breakpoint, string]> = [["natural", "Natural (base rent ÷ rate)"], ["artificial", "Artificial (a stated figure)"]];
const FREQUENCIES: Array<[Frequency, string]> = [["monthly", "Monthly"], ["quarterly", "Quarterly"], ["annual", "Annual"]];
const LATE_FEE_TYPES: Array<[LateFeeType, string]> = [
  ["flat", "Flat fee"], ["pct_of_overdue", "Percent of the overdue balance"], ["per_diem", "Per day late"], ["none", "No late fee"],
];
const REPORT_SOURCES: Array<[ReportSource, string]> = [["tenant_statement", "Tenant's statement"], ["operator_entered", "Entered by me"]];

interface SalesReport {
  id: string;
  periodStart: string;
  periodEnd: string;
  grossSalesCents: number;
  reportedBy: string | null;
  reportSource: string | null;
}

interface PercentageRentOutcome {
  percentageRent: {
    applicable: boolean;
    breakpointCents: number | null;
    breakpointBasis: Breakpoint | null;
    reportedGrossSalesCents: number | null;
    overageSalesCents: number | null;
    percentageRentCents: number | null;
  };
  period: { start: string; end: string; months: number };
  salesReportCount: number;
  /** The reports the figure was worked out from. */
  reportsCounted?: SalesReport[];
  /** Reports that run past the period's start or end, so none of them was counted. */
  reportsLeftOut?: SalesReport[];
}

interface LedgerCharge {
  id: string;
  chargedForMonth: string;
  dueDate: string;
  chargeType: string;
  balanceCents: number;
  voidedAt?: string | null;
  payments?: Array<{ receivedAt: string; amountCents: number }>;
}

/** Settled now, by a payment that came after the due date. */
const paidLate = (c: LedgerCharge): boolean =>
  c.balanceCents <= 0 && !c.voidedAt && (c.payments ?? []).some((p) => p.amountCents > 0 && p.receivedAt > c.dueDate);

interface LateFeeOutcome {
  /** Set when the charge was paid off by the day asked about. */
  paidOn?: string | null;
  proposal: {
    applicable: boolean;
    lateFeeCents: number | null;
    basis: LateFeeType | null;
    withinGrace: boolean;
    cappedByMax: boolean;
  };
  charge: { id: string; balanceCents: number; dueDate: string; daysLate: number; tenantUnpaidCents?: number };
}

const BASIS_WORDS: Record<LateFeeType, string> = {
  flat: "a flat fee",
  pct_of_overdue: "a percentage of the overdue balance",
  per_diem: "a per-day fee past the grace period",
  none: "no late fee",
};

export function PercentageRentCard({ lease }: { lease: CommercialLease }) {
  const reportsKey = `/api/leases/${lease.id}/sales-reports`;
  const reports = useQuery<{ salesReports: SalesReport[] }>({ queryKey: [reportsKey] });

  // The lease's percentage-rent terms.
  const [rate, setRate] = useState(show(lease.pctRentBps, 100));
  const [breakpoint, setBreakpoint] = useState<Breakpoint | "">(lease.pctRentBreakpointType ?? "");
  const [artificial, setArtificial] = useState(show(lease.pctRentArtificialBreakpointCents, 100));
  const [frequency, setFrequency] = useState<Frequency | "">(lease.pctRentFrequency ?? "");
  const saveTerms = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/leases/${lease.id}/commercial-terms`, {
        pctRentBps: parse(rate, 100),
        pctRentBreakpointType: breakpoint || null,
        pctRentArtificialBreakpointCents: parse(artificial, 100),
        pctRentFrequency: frequency || null,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      queryClient.invalidateQueries({ queryKey: [`/api/leases/${lease.id}/per-sqft`] });
    },
  });

  // One period drives both the sales report and the computation.
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [gross, setGross] = useState("");
  const [source, setSource] = useState<ReportSource | "">("");
  const [reportedBy, setReportedBy] = useState("");
  const [notes, setNotes] = useState("");
  // allow-no-invalidation: read-and-compute — the route persists nothing, so no cached read goes stale.
  const compute = useMutation({
    mutationFn: async (): Promise<PercentageRentOutcome> => {
      const res = await apiRequest("POST", `/api/leases/${lease.id}/percentage-rent/compute`, { periodStart: from, periodEnd: to });
      return res.json();
    },
  });
  const record = useMutation({
    mutationFn: () =>
      apiRequest("POST", reportsKey, {
        periodStart: from,
        periodEnd: to,
        grossSalesCents: parse(gross, 100),
        reportedBy: reportedBy.trim() || null,
        reportSource: source || null,
        notes: notes.trim() || null,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [reportsKey] });
      setGross("");
      setNotes("");
      compute.reset();
    },
  });
  const [removing, setRemoving] = useState<SalesReport | null>(null);
  const remove = useMutation({
    mutationFn: (reportId: string) => apiRequest("DELETE", `${reportsKey}/${reportId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [reportsKey] });
      compute.reset();
    },
  });
  const out = compute.data?.percentageRent;
  const rows = reports.data?.salesReports ?? [];
  const overlapping = overlappingReports(rows);
  const withSales = (list: SalesReport[]) => listed(list.map((r) => `${periodName(r)} (${$(r.grossSalesCents)})`));

  return (
    <Card data-testid="commercial-pct-rent">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Percent className="w-4 h-4 text-primary" aria-hidden="true" /> Percentage rent
        </CardTitle>
        <CardDescription>
          Retail leases often add a share of the tenant's sales above a breakpoint. Record the lease's
          terms and the sales the tenant reported, and RangeMeridian works out the overage. It computes only: no
          charge is posted and nothing is billed — you invoice it on your own.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
          <Field id="pr-rate" label="Rate on sales above the breakpoint (%)" value={rate} onChange={setRate} />
          <Pick id="pr-breakpoint" label="Breakpoint" value={breakpoint} options={BREAKPOINTS} onChange={setBreakpoint} />
          {breakpoint === "artificial" && (
            <Field id="pr-artificial" label="Breakpoint (sales, $)" value={artificial} onChange={setArtificial} />
          )}
          <Pick id="pr-frequency" label="Reconciled" value={frequency} options={FREQUENCIES} onChange={setFrequency} />
          <div className="col-span-full flex items-center gap-3">
            <Button size="sm" disabled={saveTerms.isPending} onClick={() => saveTerms.mutate()} data-testid="pct-terms-save">
              Save percentage-rent terms
            </Button>
            {saveTerms.isSuccess && <span className="text-xs text-muted-foreground">Saved.</span>}
            {saveTerms.isError && <span className="text-xs text-destructive" role="alert" data-testid="pct-terms-refusal">{msg(saveTerms.error)}</span>}
          </div>
        </div>

        <div className="space-y-2">
          <h4 className="text-sm font-medium">Sales the tenant reported</h4>
          {reports.isLoading ? <Loading /> : reports.isError ? (
            <QueryErrorState error={reports.error instanceof Error ? reports.error : null} onRetry={() => reports.refetch()} compact title="Couldn't load the sales reports" />
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="pct-no-reports">No sales reported yet — percentage rent cannot be computed without them.</p>
          ) : (
            <ul className="text-sm divide-y divide-border/40" data-testid="pct-reports">
              {rows.map((r) => (
                <li key={r.id} className="py-1.5 flex flex-wrap items-center justify-between gap-x-3">
                  <span>{periodName(r)}{r.reportedBy ? ` · ${r.reportedBy}` : ""}</span>
                  <span className="flex items-center gap-2">
                    <span className="tabular-nums">{$(r.grossSalesCents)}</span>
                    <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => setRemoving(r)} aria-label={`Remove the sales report for ${periodName(r)}`} data-testid={`pct-report-remove-${r.id}`}>
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {overlapping.length > 0 && (
            <p className="text-xs text-acr-warning" role="status" data-testid="pct-reports-overlap">
              The reports for {listed(overlapping.map(periodName))} overlap, so some sales would be counted twice. Remove
              the one that is wrong. No amount is worked out for a period that has both.
            </p>
          )}
          {remove.isError && <p className="text-xs text-destructive" role="alert" data-testid="pct-remove-refusal">{msg(remove.error)}</p>}
          <ConfirmDialog
            open={removing !== null}
            onOpenChange={(open) => { if (!open) setRemoving(null); }}
            title="Remove this sales report?"
            description={removing ? `${periodName(removing)}, ${$(removing.grossSalesCents)} in sales. It stops counting toward percentage rent. To put it back you would record it again.` : ""}
            confirmLabel="Remove report"
            onConfirm={() => {
              if (removing) remove.mutate(removing.id);
              setRemoving(null);
            }}
          />
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 gap-3 items-end">
          <Field id="pr-from" label="Period start" type="date" value={from} onChange={setFrom} />
          <Field id="pr-to" label="Period end" type="date" value={to} onChange={setTo} />
          <Field id="pr-gross" label="Gross sales for the period ($)" value={gross} onChange={setGross} />
          <Pick id="pr-source" label="Source" value={source} options={REPORT_SOURCES} onChange={setSource} />
          <Field id="pr-reported-by" label="Reported by" type="text" value={reportedBy} onChange={setReportedBy} />
          <Field id="pr-notes" label="Notes" type="text" value={notes} onChange={setNotes} />
          <div className="col-span-full flex flex-wrap items-center gap-3">
            <Button size="sm" variant="outline" disabled={!from || !to || gross.trim() === "" || record.isPending} onClick={() => record.mutate()} data-testid="pct-report-save">
              Record these sales
            </Button>
            <Button size="sm" disabled={!from || !to || compute.isPending} onClick={() => compute.mutate()} data-testid="pct-compute">
              Compute percentage rent for this period
            </Button>
          </div>
        </div>
        {record.isError && <p className="text-xs text-destructive" role="alert" data-testid="pct-report-refusal">{msg(record.error)}</p>}
        {compute.isError && <p className="text-xs text-destructive" role="alert" data-testid="pct-refusal">{msg(compute.error)}</p>}
        {out && !out.applicable && (
          <p className="text-sm text-muted-foreground" data-testid="pct-not-applicable">
            This lease records no percentage-rent term, so there is nothing to compute. Enter the rate above first.
          </p>
        )}
        {out?.applicable && (
          <div className="rounded-md border border-border p-3 text-sm space-y-1" data-testid="pct-result">
            <p>Reported sales {$(out.reportedGrossSalesCents)} against a {out.breakpointBasis ?? ""} breakpoint of {$(out.breakpointCents)}.</p>
            <p>Sales above the breakpoint: {$(out.overageSalesCents)}.</p>
            <p>
              Percentage rent for {compute.data!.period.start} to {compute.data!.period.end}:{" "}
              <strong className="tabular-nums" data-testid="pct-owed">{$(out.percentageRentCents)}</strong>
            </p>
            {(compute.data!.reportsCounted ?? []).length > 0 && (
              <p data-testid="pct-counted">Sales reports counted: {withSales(compute.data!.reportsCounted!)}.</p>
            )}
            {(compute.data!.reportsLeftOut ?? []).length > 0 && (
              <p className="text-acr-warning" data-testid="pct-left-out">
                Not counted, because part of it falls outside this period: {withSales(compute.data!.reportsLeftOut!)}.
              </p>
            )}
            <p className="text-xs text-muted-foreground">A figure, not a charge: nothing was posted or billed.</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function LateFeeCard({ lease }: { lease: CommercialLease }) {
  const ledgerKey = `/api/leases/${lease.id}/ledger`;
  const ledger = useQuery<{ charges: LedgerCharge[] }>({ queryKey: [ledgerKey] });

  // The lease's contractual late-fee terms.
  const [type, setType] = useState<LateFeeType | "">(lease.lateFeeType ?? "");
  const [flat, setFlat] = useState(show(lease.lateFeeFlatCents, 100));
  const [pct, setPct] = useState(show(lease.lateFeePctBps, 100));
  const [grace, setGrace] = useState(show(lease.lateFeeGraceDays));
  const [max, setMax] = useState(show(lease.lateFeeMaxCents, 100));
  const [perDay, setPerDay] = useState(show(lease.lateFeePerDayCents, 100));
  const saveTerms = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/leases/${lease.id}/commercial-terms`, {
        lateFeeType: type || null,
        lateFeeFlatCents: parse(flat, 100),
        lateFeePctBps: parse(pct, 100),
        lateFeeGraceDays: parse(grace),
        lateFeeMaxCents: parse(max, 100),
        lateFeePerDayCents: parse(perDay, 100),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      queryClient.invalidateQueries({ queryKey: [`/api/leases/${lease.id}/per-sqft`] });
    },
  });

  // A fee proposal for one overdue charge.
  const [chargeId, setChargeId] = useState("");
  const [asOf, setAsOf] = useState("");
  // allow-no-invalidation: a proposal only — the route posts no charge and writes nothing.
  const propose = useMutation({
    mutationFn: async (): Promise<LateFeeOutcome> => {
      const res = await apiRequest("POST", `/api/rent-charges/${chargeId}/commercial-late-fee`, asOf ? { asOf } : {});
      return res.json();
    },
  });
  const feeable = (ledger.data?.charges ?? []).filter((c) => c.balanceCents > 0 || paidLate(c));
  const out = propose.data;

  return (
    <Card data-testid="commercial-late-fee">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Receipt className="w-4 h-4 text-primary" aria-hidden="true" /> Late fee (from the lease)
        </CardTitle>
        <CardDescription>
          A commercial late fee is whatever the lease says, not a state formula. Record its terms, then ask
          for a proposal on an overdue charge. It computes only: no fee is charged to the tenant — you add
          it to your own books if you decide to charge it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3 items-end">
          <Pick id="lf-type" label="Late fee is" value={type} options={LATE_FEE_TYPES} onChange={setType} />
          {type === "flat" && <Field id="lf-flat" label="Flat fee ($)" value={flat} onChange={setFlat} />}
          {type === "pct_of_overdue" && <Field id="lf-pct" label="Percent of overdue balance (%)" value={pct} onChange={setPct} />}
          {type === "per_diem" && <Field id="lf-per-day" label="Fee per day late ($)" value={perDay} onChange={setPerDay} />}
          {type !== "none" && <Field id="lf-grace" label="Grace period (days)" value={grace} onChange={setGrace} />}
          {type !== "none" && <Field id="lf-max" label="Most the fee can reach ($)" value={max} onChange={setMax} />}
          <div className="col-span-full flex items-center gap-3">
            <Button size="sm" disabled={saveTerms.isPending} onClick={() => saveTerms.mutate()} data-testid="lf-terms-save">
              Save late-fee terms
            </Button>
            {saveTerms.isSuccess && <span className="text-xs text-muted-foreground">Saved.</span>}
            {saveTerms.isError && <span className="text-xs text-destructive" role="alert" data-testid="lf-terms-refusal">{msg(saveTerms.error)}</span>}
          </div>
        </div>

        <div className="space-y-2">
          <h4 className="text-sm font-medium">Propose a fee on an overdue charge</h4>
          {ledger.isLoading ? <Loading /> : ledger.isError ? (
            <QueryErrorState error={ledger.error instanceof Error ? ledger.error : null} onRetry={() => ledger.refetch()} compact title="Couldn't load this lease's charges" />
          ) : feeable.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="lf-no-charges">No charge on this lease is unpaid or was paid late.</p>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3 items-end">
              <Pick
                id="lf-charge"
                label="Charge"
                value={chargeId}
                options={feeable.map((c) => [c.id, `${c.chargedForMonth.slice(0, 7)} · ${c.chargeType.replace(/_/g, " ")} · ${c.balanceCents > 0 ? `${$(c.balanceCents)} open` : "paid late"}, due ${c.dueDate}`])}
                onChange={setChargeId}
              />
              <Field id="lf-as-of" label="As of (blank = today)" type="date" value={asOf} onChange={setAsOf} />
              <Button size="sm" disabled={!chargeId || propose.isPending} onClick={() => propose.mutate()} data-testid="lf-propose">
                Propose a late fee
              </Button>
            </div>
          )}
          {propose.isError && <p className="text-xs text-destructive" role="alert" data-testid="lf-refusal">{msg(propose.error)}</p>}
          {out && (
            <div className="rounded-md border border-border p-3 text-sm space-y-1" data-testid="lf-result">
              {out.paidOn && <p data-testid="lf-paid-on">This charge was paid off on {out.paidOn}. The fee is worked out on what was owed until then.</p>}
              <p>
                {out.charge.daysLate} day{out.charge.daysLate === 1 ? "" : "s"} past due on a {$(out.charge.balanceCents)} balance (due {out.charge.dueDate}).
                {out.charge.tenantUnpaidCents !== undefined && ` A housing authority pays part of this rent, so only the tenant's own unpaid ${$(out.charge.tenantUnpaidCents)} counts as overdue.`}
              </p>
              {out.proposal.withinGrace ? (
                <p>Still inside the lease's grace period — no fee yet.</p>
              ) : (
                <p>
                  Proposed fee <strong className="tabular-nums" data-testid="lf-owed">{$(out.proposal.lateFeeCents)}</strong>
                  {out.proposal.basis ? `, ${BASIS_WORDS[out.proposal.basis]}` : ""}
                  {out.proposal.cappedByMax ? ", held to the lease's maximum" : ""}.
                </p>
              )}
              <p className="text-xs text-muted-foreground">A proposal, not a charge: nothing was posted to the tenant's account.</p>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
