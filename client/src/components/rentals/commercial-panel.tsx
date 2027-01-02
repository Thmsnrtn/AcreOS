/**
 * COMMERCIAL — the commercial-lease workspace (W2-COMMERCIAL, 2026-11-06).
 * Rendered as the "Commercial" tab of `/leases`, for commercial orgs only (see
 * client/src/pages/leases.tsx).
 *
 * WHERE THIS LIVES, AND WHY THERE
 * A TAB on `/leases`, behind the Rentals module — the same host as Units,
 * Expenses and T-12. No route and no nav entry: the customer nav is exactly five
 * doors and "no new top-level nav entries EVER" is a standing founder hard-stop.
 *
 * WHAT IT IS FOR
 * The commercial engines (Wave 4) shipped with routes and no screen, so none of
 * them was reachable. This is the minimal surface over them, one lease at a time:
 *   - the lease's commercial terms — PATCH /api/leases/:id/commercial-terms, the
 *     only writer of the inputs every figure below needs;
 *   - $/sqft/yr — GET /api/leases/:id/per-sqft;
 *   - rent escalation steps — GET/POST/DELETE /api/leases/:id/rent-schedule;
 *   - CAM pools for the lease's property and this lease's reconciliation —
 *     GET/POST /api/properties/:id/cam-pools, POST /api/cam-pools/:id/
 *     reconciliations/generate, GET /api/cam-pools/:id/reconciliations;
 *   - percentage rent and the contractual late fee — the two cards in
 *     commercial-fees-cards.tsx (record-and-compute only).
 *
 * REFUSE, DON'T FABRICATE — every figure is computed by the server's engine from
 * what the operator recorded, and a refusal is shown as the answer, verbatim. A
 * blank input is sent as "not recorded" (null), never as 0.
 *
 * MONEY POSTURE (founder ruling "be the rail, not the provider") — nothing here
 * moves, holds or collects a cent. A CAM statement is a document the landlord
 * sends on their own; RangeMeridian posts no charge from it.
 */

import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Building2, FileText } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  $, Field, Loading, Pick, msg, parse, show,
  type CommercialLease, type CommercialLeaseType,
} from "./commercial-form-kit";
import { LateFeeCard, PercentageRentCard } from "./commercial-fees-cards";
import {
  PROPERTY_EXPENSE_CATEGORIES,
  PROPERTY_EXPENSE_CATEGORY_LABELS,
  isOperatingCategory,
} from "@shared/rental/propertyExpense";
import { grossUpCents, looksLikeOccupancy, occupancyQuestion } from "@shared/rental/camReconciliation";
import { LEASE_NAME_MISSING } from "@shared/rental/leaseLabel";
import { effectiveBaseRentForMonth, type RentScheduleStepInput } from "@shared/rental/rentEscalation";

type LeaseType = CommercialLeaseType;

interface PerSqft {
  baseRentPerSqftAnnualCents: number | null;
  occupancyCostPerSqftAnnualCents: number | null;
  monthlyRentCentsUsed: number | null;
  asOfMonth: string;
  unavailable: boolean;
}

interface ScheduleStepRow {
  id: string;
  effectiveMonth: string;
  stepType: RentScheduleStepInput["stepType"];
  amountCents: number | null;
  pctBps: number | null;
  cpiIndexBase: string | null;
  cpiIndexCurrent: string | null;
  floorPctBps: number | null;
  ceilingPctBps: number | null;
}

interface CamPool {
  id: string;
  poolKind: string;
  periodStart: string;
  periodEnd: string;
  recoverableCategories: string[];
  totalRentableSqft: number | null;
  adminFeeBps: number | null;
  grossUpPct: string | null;
}

interface CamReconciliation {
  /** Every lease of the tenancy: a tenant who renewed has one statement, shown on each of their leases. */
  leaseIds: string[];
  statementMarkdown: string | null;
  generatedAt: string | null;
  generatedBy: string | null;
}

const LEASE_TYPES: Array<[LeaseType, string]> = [["nnn", "NNN (triple net)"], ["modified_gross", "Modified gross"], ["gross", "Gross"]];
const POOL_KINDS: Array<[string, string]> = [["cam", "CAM"], ["property_tax", "Property tax"], ["insurance", "Insurance"], ["all_in", "All-in"]];
const STEP_TYPES: Array<[RentScheduleStepInput["stepType"], string]> = [["fixed_pct", "Fixed %"], ["fixed_amount", "New monthly rent"], ["cpi", "CPI"]];
const OPERATING = PROPERTY_EXPENSE_CATEGORIES.filter(isOperatingCategory);

export function CommercialPanel() {
  const leases = useQuery<{ leases: CommercialLease[] }>({ queryKey: ["/api/leases"] });
  const [leaseId, setLeaseId] = useState("");
  const lease = leases.data?.leases.find((l) => l.id === leaseId) ?? null;

  if (leases.isLoading) return <Loading />;
  if (leases.isError) {
    return (
      <QueryErrorState
        error={leases.error instanceof Error ? leases.error : null}
        onRetry={() => leases.refetch()}
        isRetrying={leases.isRefetching}
        compact
        title="Couldn't load your leases"
        testId="commercial-leases-error"
      />
    );
  }
  const all = leases.data?.leases ?? [];
  if (all.length === 0) {
    return (
      <EmptyState
        icon={FileText}
        headline="No leases yet"
        subtitle="Commercial terms, rent steps, $/sqft and CAM reconciliation all hang off a lease. Create one on the Leases tab first."
        framed
        // TODO(cta): the Leases tab is one click away on this same page.
        cta={{ label: "", _noOp: true }}
        testId="commercial-no-leases"
      />
    );
  }

  return (
    <div className="space-y-4" data-testid="commercial-panel">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Building2 className="w-4 h-4 text-primary" aria-hidden="true" /> Commercial lease
          </CardTitle>
          <CardDescription>
            Record the lease's commercial terms, its rent steps and its CAM pools. Every figure here is
            computed from what you recorded; where an input is missing RangeMeridian says so instead of guessing.
            Nothing here bills or collects — you send statements and charges on your own.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Pick
            id="commercial-lease"
            label="Lease"
            value={leaseId}
            options={all.map((l) => [l.id, `${l.label ?? LEASE_NAME_MISSING} · ${l.status.replace(/_/g, " ")}`])}
            onChange={setLeaseId}
          />
          <p className="mt-3 text-sm">
            Underwriting an acquisition or a hold on a property like this one?{" "}
            <Link href="/commercial/underwrite" className="underline underline-offset-2" data-testid="commercial-underwrite-link">
              Work out the underwrite
            </Link>{" "}
            from the recorded figures.
          </p>
        </CardContent>
      </Card>

      {lease ? (
        <>
          <TermsCard key={`t${lease.id}`} lease={lease} />
          <PerSqftCard leaseId={lease.id} />
          <ScheduleCard key={`s${lease.id}`} lease={lease} />
          <CamCard key={`c${lease.id}`} lease={lease} />
          <PercentageRentCard key={`p${lease.id}`} lease={lease} />
          <LateFeeCard key={`l${lease.id}`} lease={lease} />
        </>
      ) : (
        <EmptyState
          icon={Building2}
          headline="Pick a lease"
          subtitle="Choose the lease to work on: its terms, $/sqft, rent steps and CAM."
          framed
          cta={{ label: "", _noOp: true }}
          testId="commercial-no-lease"
        />
      )}
    </div>
  );
}

function TermsCard({ lease }: { lease: CommercialLease }) {
  const [sqft, setSqft] = useState(show(lease.rentableSqft));
  const [type, setType] = useState<LeaseType | "">(lease.leaseType ?? "");
  const [share, setShare] = useState(show(lease.camProRataBps, 100));
  const [estimate, setEstimate] = useState(show(lease.camEstimateMonthlyCents, 100));
  const [stop, setStop] = useState(show(lease.camBaseYearStopCents, 100));
  const save = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/leases/${lease.id}/commercial-terms`, {
        rentableSqft: parse(sqft),
        leaseType: type || null,
        camProRataBps: parse(share, 100),
        camEstimateMonthlyCents: parse(estimate, 100),
        camBaseYearStopCents: parse(stop, 100),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      queryClient.invalidateQueries({ queryKey: [`/api/leases/${lease.id}/per-sqft`] });
    },
  });
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Commercial terms</CardTitle>
        <CardDescription>
          From the lease document. Leave a field blank when the lease does not set it — blank is saved as
          not recorded, never as zero.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <Field id="ct-sqft" label="Rentable sqft" value={sqft} onChange={setSqft} />
        <Pick id="ct-type" label="Lease type" value={type} options={LEASE_TYPES} onChange={setType} />
        <Field id="ct-share" label="Fixed CAM share (%)" value={share} onChange={setShare} />
        <Field id="ct-estimate" label="CAM estimate ($/month)" value={estimate} onChange={setEstimate} />
        <Field id="ct-stop" label="Base-year stop ($/year)" value={stop} onChange={setStop} />
        <div className="col-span-full flex items-center gap-3">
          <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()} data-testid="commercial-terms-save">
            Save terms
          </Button>
          {save.isSuccess && <span className="text-xs text-muted-foreground">Saved.</span>}
        </div>
      </CardContent>
    </Card>
  );
}

function PerSqftCard({ leaseId }: { leaseId: string }) {
  const q = useQuery<{ perSqft: PerSqft }>({ queryKey: [`/api/leases/${leaseId}/per-sqft`] });
  const m = q.data?.perSqft;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">$/sqft/year</CardTitle>
      </CardHeader>
      <CardContent className="text-sm" data-testid="commercial-per-sqft">
        {q.isLoading ? <Loading /> : q.isError ? (
          <QueryErrorState error={q.error instanceof Error ? q.error : null} onRetry={() => q.refetch()} compact title="Couldn't load $/sqft" />
        ) : !m ? null : m.unavailable ? (
          <p className="text-muted-foreground">Record the lease's rentable sqft to quote rent per square foot.</p>
        ) : (
          <div className="space-y-1">
            <p>Base rent <strong className="tabular-nums">{$(m.baseRentPerSqftAnnualCents)}</strong> /sqft/yr — on {$(m.monthlyRentCentsUsed)}/month, the rent in effect for {m.asOfMonth}.</p>
            <p>
              Occupancy cost{" "}
              {m.occupancyCostPerSqftAnnualCents == null
                ? <span className="text-muted-foreground">— not stated: record the monthly CAM estimate (or mark the lease gross).</span>
                : <><strong className="tabular-nums">{$(m.occupancyCostPerSqftAnnualCents)}</strong> /sqft/yr</>}
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ScheduleCard({ lease }: { lease: CommercialLease }) {
  const key = `/api/leases/${lease.id}/rent-schedule`;
  const q = useQuery<{ steps: ScheduleStepRow[] }>({ queryKey: [key] });
  const [month, setMonth] = useState("");
  const [type, setType] = useState<RentScheduleStepInput["stepType"]>("fixed_pct");
  const [v, setV] = useState({ amount: "", pct: "", base: "", current: "", floor: "", ceiling: "" });
  const set = (k: keyof typeof v) => (x: string) => setV((s) => ({ ...s, [k]: x }));
  const add = useMutation({
    mutationFn: () =>
      apiRequest("POST", key, {
        effectiveMonth: `${month}-01`,
        stepType: type,
        amountCents: parse(v.amount, 100),
        pctBps: parse(v.pct, 100),
        cpiIndexBase: v.base.trim() === "" ? null : Number(v.base),
        cpiIndexCurrent: v.current.trim() === "" ? null : Number(v.current),
        floorPctBps: parse(v.floor, 100),
        ceilingPctBps: parse(v.ceiling, 100),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [key] });
      queryClient.invalidateQueries({ queryKey: [`/api/leases/${lease.id}/per-sqft`] });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] }); // the rent every other screen shows
    },
  });
  const [removing, setRemoving] = useState<ScheduleStepRow | null>(null);
  const remove = useMutation({
    mutationFn: (stepId: string) => apiRequest("DELETE", `${key}/${stepId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [key] });
      queryClient.invalidateQueries({ queryKey: [`/api/leases/${lease.id}/per-sqft`] });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
    },
  });
  // The rent each step produces, by the same engine the rent-charge generator bills with.
  const steps = (q.data?.steps ?? []).map((s) => ({
    ...s,
    effectiveMonth: String(s.effectiveMonth).slice(0, 10),
    cpiIndexBase: s.cpiIndexBase == null ? null : Number(s.cpiIndexBase),
    cpiIndexCurrent: s.cpiIndexCurrent == null ? null : Number(s.cpiIndexCurrent),
  }));
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Rent steps (escalations)</CardTitle>
        <CardDescription>
          Starting rent {$(lease.monthlyRentCents)}/month. Each step changes the rent from its month on;
          entering a month that already has a step replaces it.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {q.isLoading ? <Loading /> : q.isError ? (
          <QueryErrorState error={q.error instanceof Error ? q.error : null} onRetry={() => q.refetch()} compact title="Couldn't load the rent steps" />
        ) : steps.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="commercial-no-steps">No steps — this lease bills its flat monthly rent.</p>
        ) : (
          <ul className="text-sm divide-y divide-border/40" data-testid="commercial-steps">
            {steps.map((s, i) => (
              <li key={s.id} className="py-1.5 flex flex-wrap items-center justify-between gap-x-3">
                <span>
                  {s.effectiveMonth.slice(0, 7)} · {s.stepType === "fixed_amount" ? `set to ${$(s.amountCents)}` : s.stepType === "fixed_pct" ? `+${(s.pctBps ?? 0) / 100}%` : `CPI ${s.cpiIndexBase} → ${s.cpiIndexCurrent}`}
                </span>
                <span className="flex items-center gap-2">
                  <span className="tabular-nums">{$(effectiveBaseRentForMonth(lease.monthlyRentCents, steps, s.effectiveMonth))}/month</span>
                  <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => setRemoving(q.data!.steps[i])} aria-label={`Remove the ${s.effectiveMonth.slice(0, 7)} rent step`} data-testid={`commercial-step-remove-${s.id}`}>
                    Remove
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {remove.isError && <p className="text-xs text-destructive" role="alert" data-testid="commercial-step-refusal">{msg(remove.error)}</p>}
        <ConfirmDialog
          open={removing !== null}
          onOpenChange={(open) => { if (!open) setRemoving(null); }}
          title="Remove this rent step?"
          description={removing ? `The rent will no longer change from ${String(removing.effectiveMonth).slice(0, 7)}. To put the step back you would add it again.` : ""}
          confirmLabel="Remove step"
          onConfirm={() => {
            if (removing) remove.mutate(removing.id);
            setRemoving(null);
          }}
        />
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
          <Field id="rs-month" label="From month" type="month" value={month} onChange={setMonth} />
          <Pick id="rs-type" label="Step" value={type} options={STEP_TYPES} onChange={setType} />
          {type === "fixed_amount" && <Field id="rs-amount" label="New rent ($/month)" value={v.amount} onChange={set("amount")} />}
          {type === "fixed_pct" && <Field id="rs-pct" label="Increase (%)" value={v.pct} onChange={set("pct")} />}
          {type === "cpi" && (
            <>
              <Field id="rs-base" label="CPI at prior anchor" value={v.base} onChange={set("base")} />
              <Field id="rs-current" label="CPI now" value={v.current} onChange={set("current")} />
              <Field id="rs-floor" label="Floor (%)" value={v.floor} onChange={set("floor")} />
              <Field id="rs-ceiling" label="Ceiling (%)" value={v.ceiling} onChange={set("ceiling")} />
            </>
          )}
          <Button size="sm" disabled={!month || add.isPending} onClick={() => add.mutate()} data-testid="commercial-step-add">
            Add step
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function CamCard({ lease }: { lease: CommercialLease }) {
  const key = `/api/properties/${lease.propertyId}/cam-pools`;
  const q = useQuery<{ pools: CamPool[] }>({ queryKey: [key] });
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState("cam");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [cats, setCats] = useState<string[]>([]);
  const [sqft, setSqft] = useState("");
  const [fee, setFee] = useState("");
  const [grossUp, setGrossUp] = useState("");
  const [asking, setAsking] = useState(false);
  const adds = grossUp.trim() === "" ? null : Number(grossUp);
  const addsReadable = adds === null || (adds >= 0 && adds <= 100);
  // What the pool would start from, read off the recorded expenses.
  const costs = useQuery<{ poolActualCents: number }>({
    queryKey: [`${key}/recorded-costs?from=${from}&to=${to}&categories=${cats.join(",")}`],
    enabled: open && from !== "" && to !== "" && to >= from && cats.length > 0,
    staleTime: 0, // an expense added on the next tab changes it
  });
  const create = useMutation({
    mutationFn: (grossUpConfirmed: boolean) =>
      apiRequest("POST", key, {
        poolKind: kind,
        periodStart: from,
        periodEnd: to,
        recoverableCategories: cats,
        totalRentableSqft: parse(sqft),
        adminFeeBps: parse(fee, 100),
        grossUpPct: adds,
        ...(grossUpConfirmed ? { grossUpConfirmed } : {}),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [key] });
      setOpen(false);
    },
  });
  const pools = q.data?.pools ?? [];
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">CAM reconciliation</CardTitle>
        <CardDescription>
          A pool names which recorded expenses (Expenses tab) are recoverable for this property over a
          period. Reconciling computes this lease's share of them and what is owed against what was
          billed. The statement is yours to send; RangeMeridian posts no charge.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {q.isLoading ? <Loading /> : q.isError ? (
          <QueryErrorState error={q.error instanceof Error ? q.error : null} onRetry={() => q.refetch()} compact title="Couldn't load the CAM pools" />
        ) : pools.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="commercial-no-pools">No CAM pools for this property yet.</p>
        ) : (
          pools.map((p) => <PoolRow key={p.id} pool={p} leaseId={lease.id} poolsKey={key} />)
        )}
        {open ? (
          <div className="rounded-md border border-border p-3 space-y-3" data-testid="commercial-pool-form">
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              <Pick id="cp-kind" label="Pool" value={kind} options={POOL_KINDS} onChange={setKind} />
              <Field id="cp-from" label="Period start" type="date" value={from} onChange={setFrom} />
              <Field id="cp-to" label="Period end" type="date" value={to} onChange={setTo} />
              <Field id="cp-sqft" label="Building rentable sqft" value={sqft} onChange={setSqft} />
              <Field id="cp-fee" label="Admin fee (%)" value={fee} onChange={setFee} />
              <Field id="cp-grossup" label="Gross-up: percent to add to the costs" value={grossUp} onChange={setGrossUp} describedBy="cp-grossup-help" />
            </div>
            <p id="cp-grossup-help" className="text-xs text-muted-foreground" data-testid="commercial-grossup-help">
              This is added on top of the recorded costs. It isn't an occupancy. If your lease says "grossed up to 95%
              occupancy" and the building was 80% full, the costs go up by 95 ÷ 80, so enter 18.75. Leave it blank to add nothing.
            </p>
            <fieldset>
              <legend className="text-xs mb-1">Recoverable categories (the lease decides which — none are preselected)</legend>
              <div className="grid grid-cols-2 md:grid-cols-3 gap-1">
                {OPERATING.map((c) => (
                  <label key={c} className="text-xs flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={cats.includes(c)}
                      onChange={(e) => setCats((s) => (e.target.checked ? [...s, c] : s.filter((x) => x !== c)))}
                    />
                    {PROPERTY_EXPENSE_CATEGORY_LABELS[c]}
                  </label>
                ))}
              </div>
            </fieldset>
            {!addsReadable ? (
              <p className="text-xs text-destructive" role="alert" data-testid="commercial-grossup-range">Enter a gross-up from 0 to 100.</p>
            ) : costs.isError ? (
              <QueryErrorState error={costs.error instanceof Error ? costs.error : null} onRetry={() => costs.refetch()} compact title="Couldn't add up the recorded costs" />
            ) : costs.isLoading ? <Skeleton className="h-9" /> : costs.data && (
              <p className="text-sm" role="status" data-testid="commercial-pool-total">{poolTotalText(costs.data.poolActualCents, adds)}</p>
            )}
            <p className="text-xs text-muted-foreground">
              A pool can't be edited after it is saved, so check it first. A wrong one can be deleted while no statement has been made from it.
            </p>
            <Button
              size="sm"
              disabled={!from || !to || cats.length === 0 || !addsReadable || create.isPending}
              onClick={() => (adds !== null && looksLikeOccupancy(adds) ? setAsking(true) : create.mutate(false))}
              data-testid="commercial-pool-save"
            >
              Save pool
            </Button>
            {create.isError && <p className="text-xs text-destructive" role="alert" data-testid="commercial-pool-refusal">{msg(create.error)}</p>}
            <ConfirmDialog
              open={asking}
              onOpenChange={setAsking}
              title={`Add ${adds ?? 0}% on top of the costs?`}
              description={`${occupancyQuestion(adds ?? 0)}${costs.data && costs.data.poolActualCents > 0 ? ` ${poolTotalText(costs.data.poolActualCents, adds)}` : ""}`}
              confirmLabel={`Add ${adds ?? 0}%`}
              cancelLabel="Change it"
              variant="default"
              onConfirm={() => { setAsking(false); create.mutate(true); }}
            />
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="commercial-pool-new">New pool</Button>
        )}
      </CardContent>
    </Card>
  );
}

/** The pool's total as it stands: the recorded costs, and what the gross-up makes of them. */
function poolTotalText(actualCents: number, adds: number | null): string {
  if (actualCents === 0) {
    return `No costs are recorded yet in these categories for this period.${adds ? ` Every $1,000 you record will count as ${$(grossUpCents(100_000, adds))}.` : ""}`;
  }
  return adds
    ? `${$(actualCents)} is recorded so far. Adding ${adds}% makes this pool's total ${$(grossUpCents(actualCents, adds))}, before any admin fee.`
    : `${$(actualCents)} is recorded so far, and that is this pool's total before any admin fee.`;
}

function PoolRow({ pool, leaseId, poolsKey }: { pool: CamPool; leaseId: string; poolsKey: string }) {
  const key = `/api/cam-pools/${pool.id}/reconciliations`;
  const q = useQuery<{ reconciliations: CamReconciliation[] }>({ queryKey: [key] });
  const [billed, setBilled] = useState("");
  const run = useMutation({
    mutationFn: () => apiRequest("POST", `${key}/generate`, { leaseId, estimatedBilledCents: parse(billed, 100) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [key] }),
  });
  const [deleting, setDeleting] = useState<"pool" | "statement" | null>(null);
  const deletePool = useMutation({
    mutationFn: () => apiRequest("DELETE", `/api/cam-pools/${pool.id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [poolsKey] }),
  });
  const deleteStatement = useMutation({
    mutationFn: () => apiRequest("DELETE", `${key}/${leaseId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [key] });
      run.reset();
      deletePool.reset();
    },
  });
  const adds = pool.grossUpPct != null ? Number(pool.grossUpPct) : null;
  const mine = q.data?.reconciliations.find((r) => r.leaseIds.includes(leaseId));
  const kindLabel = POOL_KINDS.find(([k]) => k === pool.poolKind)?.[1] ?? pool.poolKind;
  return (
    <div className="rounded-md border border-border p-3 space-y-2 text-sm" data-testid={`commercial-pool-${pool.id}`}>
      <p className="font-medium">{kindLabel} · {pool.periodStart} to {pool.periodEnd}</p>
      <p className="text-xs text-muted-foreground">
        Recovers: {pool.recoverableCategories.map((c) => PROPERTY_EXPENSE_CATEGORY_LABELS[c as keyof typeof PROPERTY_EXPENSE_CATEGORY_LABELS] ?? c).join(", ")}
        {pool.totalRentableSqft != null && ` · building ${pool.totalRentableSqft.toLocaleString("en-US")} sqft`}
        {pool.adminFeeBps != null && ` · admin fee ${pool.adminFeeBps / 100}%`}
        {adds !== null && ` · gross-up adds ${adds}% on top of the costs`}
      </p>
      {adds !== null && looksLikeOccupancy(adds) && (
        <p className="text-xs text-acr-warning" data-testid={`commercial-pool-occupancy-${pool.id}`}>
          Check the {adds}%: it is added to the costs. If your lease says "up to {adds}% occupancy", this pool's total is too high. Delete the pool and add it again.
        </p>
      )}
      {q.isLoading ? <Skeleton className="h-9" /> : q.isError ? (
        <QueryErrorState error={q.error instanceof Error ? q.error : null} onRetry={() => q.refetch()} compact title="Couldn't load this pool's reconciliations" />
      ) : mine ? (
        <div>
          <p className="text-xs text-muted-foreground">
            {mine.generatedBy === "engine" ? "Computed by RangeMeridian" : "Entered by hand (not computed by RangeMeridian)"}
            {mine.generatedAt ? ` on ${mine.generatedAt.slice(0, 10)}` : ""} — frozen as generated.
            {mine.leaseIds.length > 1 && " This tenant renewed, so the same statement shows on each of their leases."}
          </p>
          {mine.statementMarkdown && (
            <pre className="whitespace-pre-wrap text-xs bg-muted/40 rounded p-2 mt-1" data-testid="commercial-cam-statement">{mine.statementMarkdown}</pre>
          )}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Not reconciled for this lease yet.</p>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 items-end">
        <Field id={`cp-billed-${pool.id}`} label="CAM estimates you billed this tenant for the period ($) — blank if they are on the ledger" value={billed} onChange={setBilled} />
        <Button size="sm" disabled={run.isPending} onClick={() => run.mutate()} data-testid={`commercial-reconcile-${pool.id}`}>
          {mine ? "Reconcile again" : "Reconcile this lease"}
        </Button>
      </div>
      {run.isError && <p className="text-xs text-destructive" role="alert" data-testid="commercial-reconcile-refusal">{msg(run.error)}</p>}
      <div className="flex flex-wrap gap-2">
        {mine && (
          <Button size="sm" variant="ghost" disabled={deleteStatement.isPending} onClick={() => setDeleting("statement")} data-testid={`commercial-statement-delete-${pool.id}`}>
            Delete this lease's statement
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={deletePool.isPending}
          onClick={() => setDeleting("pool")}
          aria-label={`Delete the ${kindLabel} pool for ${pool.periodStart} to ${pool.periodEnd}`}
          data-testid={`commercial-pool-delete-${pool.id}`}
        >
          Delete pool
        </Button>
      </div>
      {deleteStatement.isError && <p className="text-xs text-destructive" role="alert" data-testid="commercial-statement-delete-refusal">{msg(deleteStatement.error)}</p>}
      {deletePool.isError && <p className="text-xs text-destructive" role="alert" data-testid="commercial-pool-delete-refusal">{msg(deletePool.error)}</p>}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={deleting === "statement" ? "Delete this lease's statement?" : "Delete this pool?"}
        description={
          deleting === "statement"
            ? "The statement is removed from RangeMeridian and can't be brought back. If you already sent it to the tenant, tell them it is withdrawn."
            : `${kindLabel}, ${pool.periodStart} to ${pool.periodEnd}. The expenses it recovers stay on the Expenses tab. A pool that a statement was made from is kept.`
        }
        confirmLabel={deleting === "statement" ? "Delete statement" : "Delete pool"}
        onConfirm={() => {
          if (deleting === "statement") deleteStatement.mutate();
          else deletePool.mutate();
          setDeleting(null);
        }}
      />
    </div>
  );
}
