/**
 * /earnest-money — EMD inspection-period dashboard (W-2).
 *
 * Trey: "EMD becomes non-refundable in 48 hours — confirm inspection
 * results or back out. Saves me $1,000 per blown deal."
 *
 * Top of page surfaces the at-risk view (currently held EMD with
 * refundable-until ≤ 7 days). Below, the full org-wide ledger of all
 * EMD holds with status filter + per-row terminal action buttons
 * (Release / Refund / Forfeit). The refundable-until date is the one the
 * contract gives: the person enters it, and can change it while the money is held.
 */

import { useId, useState } from "react";
import { Link, useSearch } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Banknote, AlertTriangle, Plus, Phone, ShieldAlert } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/empty-state";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { refusalMessage } from "@/lib/error-utils";
import { calendarDaysUntil, formatCalendarDate, todayForInput } from "@/lib/calendar-date";
import { Verbs } from "@/lib/labels";
import { DealCombobox } from "@/components/record-pickers";
import {
  contractDateOf,
  countedFromDeposit,
  dealIdFromSearch,
  lastRefundableDay,
  type DealContract,
} from "@/lib/earnest-money-deal";

type Status =
  | "pending"
  | "held"
  | "non_refundable"
  | "released_to_seller"
  | "refunded_to_buyer"
  | "forfeited";

interface Hold {
  id: string;
  dealId: number | null;
  propertyId: number | null;
  amountCents: number;
  titleCompany: string | null;
  referenceNumber: string | null;
  depositedAt: string;
  inspectionPeriodDays: number;
  refundableUntilAt: string;
  status: Status;
  statusChangedAt: string | null;
  finalDispositionAmountCents: number | null;
  notes: string | null;
  createdAt?: string;
}

interface AtRiskResponse {
  holds: Hold[];
  asOf: string;
  horizonIso: string;
  withinDays: number;
  totalAtRiskCents: number;
}

const STATUS_LABELS: Record<Status, string> = {
  pending: "Pending",
  held: "Held — refundable",
  non_refundable: "Non-refundable",
  released_to_seller: "Released",
  refunded_to_buyer: "Refunded",
  forfeited: "Forfeited",
};

function fmtUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(cents / 100));
}

/**
 * The status to show. Nothing rewrites a stored "held" when its refundable-until
 * date passes, so the page reads the date: once that day is over, a held deposit
 * IS non-refundable, whatever the row still says.
 */
function shownStatus(h: Hold): Status {
  const days = calendarDaysUntil(h.refundableUntilAt);
  return h.status === "held" && days !== null && days < 0 ? "non_refundable" : h.status;
}

/** "5d left" / "today" / "ended 7d ago" for a deposit still held; null otherwise. */
function refundWindow(h: Hold): { days: number; label: string } | null {
  const days = h.status === "held" ? calendarDaysUntil(h.refundableUntilAt) : null;
  if (days === null) return null;
  return { days, label: days < 0 ? `ended ${-days}d ago` : days === 0 ? "today" : `${days}d left` };
}

export default function EarnestMoneyPage() {
  useDocumentTitle("Earnest money — RangeMeridian");
  const forDealId = dealIdFromSearch(useSearch());
  const [statusFilter, setStatusFilter] = useState<string>("active");
  const [createOpen, setCreateOpen] = useState(false);

  const atRisk = useQuery<AtRiskResponse>({
    queryKey: ["/api/earnest-money/at-risk"],
    queryFn: async () => {
      const res = await fetch("/api/earnest-money/at-risk?withinDays=7", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const list = useQuery<{ holds: Hold[] }>({
    queryKey: ["/api/earnest-money", statusFilter],
    queryFn: async () => {
      const params = new URLSearchParams();
      // Held and non-refundable are told apart by date on this page (shownStatus),
      // so those two filters read every hold and are applied below.
      if (!["all", "active", "held", "non_refundable"].includes(statusFilter)) params.set("status", statusFilter);
      const res = await fetch(`/api/earnest-money?${params}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  let holds = list.data?.holds ?? [];
  if (statusFilter === "active") {
    holds = holds.filter((h) => h.status === "held" || h.status === "pending" || h.status === "non_refundable");
  }
  if (statusFilter === "held" || statusFilter === "non_refundable") {
    holds = holds.filter((h) => shownStatus(h) === statusFilter);
  }
  if (forDealId !== null) holds = holds.filter((h) => h.dealId === forDealId);

  // The at-risk read also returns deposits whose date has already passed. Those
  // are no longer at risk, so the banner counts only the ones still refundable.
  const closing = (atRisk.data?.holds ?? []).flatMap((h) => {
    const period = refundWindow(h);
    return period && period.days >= 0 && period.days <= 7 ? [{ h, period }] : [];
  });

  return (
    <PageShell label="Earnest money">
      {/*
        Mae Vasquez (title-ops audit, 2026-05-27): wire fraud at closing is the
        #1 dollar-loss vector in real estate. ALTA Pillar 2 requires
        out-of-band verification before funds move. The fraud_gate item lives
        in the closing checklist (closingChecklistGenerator.ts), but this
        banner surfaces the requirement on the surface where operators
        actually queue wires.
      */}
      <Card
        className="mb-6 border-acr-neg/40 bg-acr-neg-soft"
        role="alert"
        aria-label="Wire fraud prevention reminder"
      >
        <div className="p-4 flex items-start gap-3">
          <ShieldAlert className="w-5 h-5 text-acr-neg flex-shrink-0 mt-0.5" aria-hidden="true" />
          <div className="flex-1 text-sm">
            <p className="font-semibold flex items-center gap-2">
              <Phone className="w-3.5 h-3.5" aria-hidden="true" />
              Before wiring EMD: verify routing + account by voice
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Call the title company at a phone number you looked up
              independently (their website — NEVER the email signature on
              the wire instructions). Confirm bank, routing, and account
              verbally. RangeMeridian doesn't hold or send the deposit, so
              nothing here can stop a wire sent to the wrong account.
            </p>
          </div>
        </div>
      </Card>
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Banknote className="w-6 h-6 text-primary" aria-hidden="true" />
            Earnest money
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Per-deal EMD lifecycle. Inspection-period timer flags holds becoming
            non-refundable so you can decide to proceed or back out before
            losing the deposit.
          </p>
          {forDealId !== null && (
            <p className="text-sm mt-2" data-testid="emd-deal-filter">
              Showing earnest money for deal #{forDealId}.{" "}
              <Link href="/earnest-money" className="underline underline-offset-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                Show all deals
              </Link>
            </p>
          )}
        </div>
        <Button onClick={() => setCreateOpen(true)} data-testid="record-emd-button">
          <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
          Record EMD
        </Button>
      </div>

      {/* At-risk banner — Trey's specific request. */}
      {atRisk.isError && (
        <div className="mb-6" data-testid="emd-at-risk-error">
          <QueryErrorFor q={atRisk} what="deposits about to become non-refundable" />
        </div>
      )}
      {closing.length > 0 && (
        <Card className="mb-6 border-acr-warning/30 bg-acr-warning/5" data-testid="emd-at-risk">
          <div className="p-5">
            <div className="flex items-center gap-2 mb-3">
              <AlertTriangle className="w-5 h-5 text-acr-warning" aria-hidden="true" />
              <h2 className="text-sm font-semibold">
                {closing.length} EMD{closing.length === 1 ? "" : "s"} becoming non-refundable in ≤ 7 days
              </h2>
              <span className="ml-auto text-sm font-mono">{fmtUsd(closing.reduce((sum, { h }) => sum + h.amountCents, 0))} at risk</span>
            </div>
            <ul className="space-y-1 text-sm">
              {closing.map(({ h, period }) => (
                <li key={h.id} className="flex items-center justify-between gap-3">
                  <span className="font-mono text-xs">
                    {h.referenceNumber ?? h.id.slice(0, 8)} · {h.titleCompany ?? "—"}
                  </span>
                  <span className="text-xs text-muted-foreground">{fmtUsd(h.amountCents)}</span>
                  <span className={`text-xs font-semibold ${period.days <= 2 ? "text-acr-neg" : "text-acr-warning"}`}>
                    {period.label}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </Card>
      )}

      {/* Filter bar */}
      <div className="flex items-center gap-3 mb-4">
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="active">Active (pending/held/non-ref)</SelectItem>
            <SelectItem value="all">All statuses</SelectItem>
            {Object.entries(STATUS_LABELS).map(([k, l]) => (
              <SelectItem key={k} value={k}>{l}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {list.isError ? (
        <QueryErrorFor q={list} what="earnest-money holds" />
      ) : list.isLoading ? (
        <Card><div className="p-5"><Skeleton className="h-32" /></div></Card>
      ) : holds.length === 0 ? (
        <EmptyState
          icon={Banknote}
          headline="No EMD holds"
          subtitle="Record an earnest-money deposit when you wire to title. Once its refundable-until date has passed, it shows here as non-refundable."
          cta={{
            label: "Record EMD",
            onClick: () => setCreateOpen(true),
            "data-testid": "earnest-money-record",
          }}
          actionIcon={null}
        />
      ) : (
        <Card>
          {/* Mobile: stacked EMD cards — the 7-column table side-scrolls at
              phone widths. md+ renders the full table below. */}
          <ul className="md:hidden divide-y divide-border/40" data-testid="list-emd-mobile">
            {holds.map((h) => {
              const period = refundWindow(h);
              return (
                <li key={h.id} className="px-4 py-3" data-testid={`card-emd-${h.id}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium text-sm truncate">{h.titleCompany ?? "—"}</div>
                      <div className="font-mono text-xs text-muted-foreground mt-0.5">
                        {h.referenceNumber ?? h.id.slice(0, 8)}
                      </div>
                    </div>
                    <div className="font-semibold tabular-nums shrink-0">{fmtUsd(h.amountCents)}</div>
                  </div>
                  <div className="flex items-center justify-between gap-3 mt-2 text-xs">
                    <span className="text-muted-foreground">
                      Deposited {formatCalendarDate(h.depositedAt)} · Refundable until {formatCalendarDate(h.refundableUntilAt)}
                      {period && (
                        <span className={`ml-1 ${period.days < 0 ? "text-acr-neg font-semibold" : period.days <= 2 ? "text-acr-warning" : ""}`}>
                          ({period.label})
                        </span>
                      )}
                    </span>
                    <span className="shrink-0">{STATUS_LABELS[shownStatus(h)]}</span>
                  </div>
                  <RefundDateActions hold={h} />
                  {(h.status === "held" || h.status === "non_refundable" || h.status === "pending") && (
                    <div className="mt-2">
                      <TerminalActions holdId={h.id} amountCents={h.amountCents} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>

          {/* Desktop: full table. Hidden on mobile. */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground bg-muted/30">
                  <th className="px-3 py-2.5 text-left font-medium">Title co.</th>
                  <th className="px-3 py-2.5 text-left font-medium">Reference</th>
                  <th className="px-3 py-2.5 text-right font-medium">Amount</th>
                  <th className="px-3 py-2.5 text-left font-medium">Deposited</th>
                  <th className="px-3 py-2.5 text-left font-medium">Refundable until</th>
                  <th className="px-3 py-2.5 text-left font-medium">Status</th>
                  <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {holds.map((h) => {
                  const period = refundWindow(h);
                  return (
                    <tr key={h.id} className="border-t border-border/40">
                      <td className="px-3 py-2.5 text-xs">{h.titleCompany ?? "—"}</td>
                      <td className="px-3 py-2.5 text-xs font-mono">{h.referenceNumber ?? h.id.slice(0, 8)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtUsd(h.amountCents)}</td>
                      <td className="px-3 py-2.5 text-xs">{formatCalendarDate(h.depositedAt)}</td>
                      <td className="px-3 py-2.5 text-xs">
                        {formatCalendarDate(h.refundableUntilAt)}
                        {period && (
                          <span className={`ml-1.5 text-micro ${period.days < 0 ? "text-acr-neg font-semibold" : period.days <= 2 ? "text-acr-warning" : "text-muted-foreground"}`}>
                            ({period.label})
                          </span>
                        )}
                        <RefundDateActions hold={h} />
                      </td>
                      <td className="px-3 py-2.5 text-xs">{STATUS_LABELS[shownStatus(h)]}</td>
                      <td className="px-3 py-2.5 text-right">
                        {(h.status === "held" || h.status === "non_refundable" || h.status === "pending") && (
                          <TerminalActions holdId={h.id} amountCents={h.amountCents} />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <RecordEmdDialog open={createOpen} onOpenChange={setCreateOpen} defaultDealId={forDealId} />
    </PageShell>
  );
}

/** Under the refundable-until date of a deposit still out: change it, and say so when it was counted from the deposit day. */
function RefundDateActions({ hold }: { hold: Hold }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(hold.refundableUntilAt);
  const inputId = useId();

  const save = useMutation({
    mutationFn: () => apiRequest("PATCH", `/api/earnest-money/${hold.id}`, { refundableUntilAt: day }),
    onSuccess: () => {
      toast({ title: "Date changed", description: `Refundable until ${formatCalendarDate(day)}.` });
      setOpen(false);
    },
    onError: (err) => toast({ title: "Couldn't change the date", description: refusalMessage(err), variant: "destructive" }),
    // Refused or not, show what is stored: the deposit may have been released meanwhile.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["/api/earnest-money"] }),
  });

  if (hold.status !== "held" && hold.status !== "pending") return null;
  const fromDeposit = countedFromDeposit(hold);
  return (
    <div className="mt-1">
      {fromDeposit && (
        <p className="text-xs text-muted-foreground max-w-xs" data-testid={`emd-counted-from-deposit-${hold.id}`}>
          This date was counted from the deposit day. Check it against the contract.
        </p>
      )}
      <Button
        variant="ghost"
        size="sm"
        className="-ml-3 min-h-11 pointer-fine:min-h-7 pointer-fine:h-7 text-xs"
        onClick={() => { setDay(hold.refundableUntilAt); setOpen(true); }}
        data-testid={`emd-change-date-${hold.id}`}
      >
        Change the date
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change the refundable-until date</DialogTitle>
            <DialogDescription>
              Enter the last day the contract, or a signed change to it, lets you
              back out and get the deposit back.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5 py-2">
            <Label htmlFor={inputId} className="text-xs">Refundable until *</Label>
            <Input id={inputId} type="date" value={day} onChange={(e) => setDay(e.target.value)} data-testid="emd-new-date" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>{Verbs.CANCEL}</Button>
            <Button onClick={() => save.mutate()} disabled={!day || save.isPending} data-testid="emd-save-date">
              {save.isPending ? "Saving…" : "Save date"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TerminalActions({ holdId, amountCents }: { holdId: string; amountCents: number }) {
  const { toast } = useToast();
  // Trust gap: prior to this change, Release / Refund / Forfeit all fired
  // instantly on click — Trey: "I'd forfeit a $10K EMD with one misclick
  // and no warning." Each terminal disposition now confirms first.
  const [pending, setPending] = useState<null | "release" | "refund" | "forfeit">(null);

  const action = useMutation({
    mutationFn: async (kind: "release" | "refund" | "forfeit") => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch(`/api/earnest-money/${holdId}/${kind}`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": decodeURIComponent(csrfToken),
        },
        body: JSON.stringify({ finalDispositionAmountCents: amountCents }),
      });
      if (!res.ok) throw new Error("Failed");
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Updated" });
      queryClient.invalidateQueries({ queryKey: ["/api/earnest-money"] });
      queryClient.invalidateQueries({ queryKey: ["/api/earnest-money/at-risk"] });
    },
    onError: (err: any) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  const confirmCopy: Record<"release" | "refund" | "forfeit", { title: string; description: string }> = {
    release: {
      title: `Release ${fmtUsd(amountCents)} to seller?`,
      description: `Marks this EMD as released to the seller — final disposition, cannot be undone from the UI. Confirm the wire from title before clicking through.`,
    },
    refund: {
      title: `Refund ${fmtUsd(amountCents)} to buyer?`,
      description: `Marks this EMD as refunded to the buyer — final disposition, cannot be undone from the UI. Confirm with title that the wire-back has cleared.`,
    },
    forfeit: {
      title: `Forfeit ${fmtUsd(amountCents)}?`,
      description: `Marks this EMD as forfeited — final disposition, cannot be undone from the UI. This is the disposition you choose when the buyer walked after the inspection period and the deposit is non-refundable.`,
    },
  };

  return (
    <div className="flex items-center gap-1 justify-end">
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 pointer-fine:min-h-7 pointer-fine:h-7 text-xs text-acr-pos"
        onClick={() => setPending("release")}
        disabled={action.isPending}
        data-testid={`emd-release-${holdId}`}
      >
        Released
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 pointer-fine:min-h-7 pointer-fine:h-7 text-xs text-muted-foreground"
        onClick={() => setPending("refund")}
        disabled={action.isPending}
        data-testid={`emd-refund-${holdId}`}
      >
        Refunded
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="min-h-11 pointer-fine:min-h-7 pointer-fine:h-7 text-xs text-acr-neg"
        onClick={() => setPending("forfeit")}
        disabled={action.isPending}
        data-testid={`emd-forfeit-${holdId}`}
      >
        Forfeit
      </Button>
      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => { if (!open) setPending(null); }}
        title={pending ? confirmCopy[pending].title : ""}
        description={pending ? confirmCopy[pending].description : ""}
        confirmLabel={pending === "forfeit" ? "Forfeit deposit" : pending === "release" ? "Release to seller" : "Refund to buyer"}
        variant="destructive"
        isLoading={action.isPending}
        onConfirm={() => {
          if (pending) {
            action.mutate(pending, { onSettled: () => setPending(null) });
          }
        }}
      />
    </div>
  );
}

function RecordEmdDialog({ open, onOpenChange, defaultDealId }: { open: boolean; onOpenChange: (b: boolean) => void; defaultDealId: number | null }) {
  const { toast } = useToast();
  const [amount, setAmount] = useState("");
  const [titleCompany, setTitleCompany] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [depositedAt, setDepositedAt] = useState(() => todayForInput());
  const [refundableUntil, setRefundableUntil] = useState("");
  const [inspectionDays, setInspectionDays] = useState("");
  const [dealId, setDealId] = useState(defaultDealId !== null ? String(defaultDealId) : "");

  const reset = () => {
    setAmount(""); setTitleCompany(""); setReferenceNumber("");
    setDepositedAt(todayForInput());
    setRefundableUntil(""); setInspectionDays("");
    setDealId(defaultDealId !== null ? String(defaultDealId) : "");
  };

  // The date the contract on this deal carries, if one was recorded. With the
  // days it gives, that is the date to offer. Without it nothing is offered.
  const contracts = useQuery<DealContract[]>({
    queryKey: [`/api/deals/${dealId}/assignments`],
    enabled: open && dealId !== "",
  });
  const contractDate = dealId ? contractDateOf(contracts.data) : null;
  const offered = lastRefundableDay(contractDate, inspectionDays);
  // Another deal has another contract: a date taken from the last one goes.
  const pickDeal = (id: string) => {
    if (offered !== null && offered === refundableUntil) setRefundableUntil("");
    setInspectionDays("");
    setDealId(id);
  };

  const submit = useMutation({
    mutationFn: async () => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const amountCents = Math.round(parseFloat(amount.replace(/[$,\s]/g, "")) * 100);
      const res = await fetch("/api/earnest-money", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": decodeURIComponent(csrfToken),
        },
        body: JSON.stringify({
          amountCents,
          titleCompany: titleCompany.trim() || undefined,
          referenceNumber: referenceNumber.trim() || undefined,
          depositedAt,
          refundableUntilAt: refundableUntil,
          // Only when the date is the one those days give.
          inspectionPeriodDays: offered !== null && offered === refundableUntil ? Number(inspectionDays) : undefined,
          dealId: dealId ? parseInt(dealId, 10) : undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.message || "Failed");
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "EMD recorded" });
      queryClient.invalidateQueries({ queryKey: ["/api/earnest-money"] });
      queryClient.invalidateQueries({ queryKey: ["/api/earnest-money/at-risk"] });
      reset();
      onOpenChange(false);
    },
    onError: (err: any) => toast({ title: "Couldn't record", description: err.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Record earnest-money deposit</DialogTitle>
          <DialogDescription>
            Enter the last day the contract lets you back out and get the
            deposit back. It is often counted from the contract date, not from
            the day you sent the money.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="emd-amount" className="text-xs">Amount $ *</Label>
              <Input id="emd-amount" inputMode="decimal" placeholder="1000" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="emd-deal" className="text-xs">Deal (optional)</Label>
              <DealCombobox id="emd-deal" value={dealId ? Number(dealId) : null} onChange={(id) => pickDeal(String(id))} onClear={() => pickDeal("")} aria-label="Deal" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="emd-title" className="text-xs">Title company</Label>
            <Input id="emd-title" placeholder="Old Republic — Phoenix" value={titleCompany} onChange={(e) => setTitleCompany(e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="emd-ref" className="text-xs">Reference (wire/check)</Label>
              <Input id="emd-ref" value={referenceNumber} onChange={(e) => setReferenceNumber(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="emd-deposited" className="text-xs">Deposited *</Label>
              <Input id="emd-deposited" type="date" value={depositedAt} onChange={(e) => setDepositedAt(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="emd-refundable" className="text-xs">Refundable until *</Label>
            <Input id="emd-refundable" type="date" value={refundableUntil} onChange={(e) => setRefundableUntil(e.target.value)} />
          </div>
          {dealId !== "" && contracts.isError && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="emd-contract-date-error">
              Couldn't read the contract date from this deal. Enter the date from the contract.
            </p>
          )}
          {contractDate !== null && (
            <div className="space-y-1.5" data-testid="emd-contract-date">
              <Label htmlFor="emd-days" className="text-xs">
                Inspection days, counted from the contract date, {formatCalendarDate(contractDate)}
              </Label>
              <div className="flex flex-wrap items-center gap-2">
                <Input id="emd-days" className="w-24" inputMode="numeric" value={inspectionDays} onChange={(e) => setInspectionDays(e.target.value)} />
                {offered !== null && offered !== refundableUntil && (
                  <Button variant="outline" className="min-h-11" onClick={() => setRefundableUntil(offered)} data-testid="emd-use-offered-date">
                    Use {formatCalendarDate(offered)}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { reset(); onOpenChange(false); }}>{Verbs.CANCEL}</Button>
          <Button onClick={() => submit.mutate()} disabled={!amount || !depositedAt || !refundableUntil || submit.isPending} data-testid="emd-record-submit">
            {submit.isPending ? "Recording…" : "Record EMD"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
