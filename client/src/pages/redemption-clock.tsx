/**
 * /redemption-clock — Marcus's deal-killer surface.
 *
 * Lists every active tax certificate sorted by days-to-deadline ascending.
 * Each row shows: parcel (state/county/APN), sale date, deadline, days
 * remaining, principal + accrued interest = current redemption amount,
 * applied rate (especially for Florida bid-down), and a status pill.
 *
 * Marcus: "Cards with: parcel, certificate number, redemption date, days
 * remaining, current redemption amount (principal + statutory interest
 * accrued), redeemer-of-record. Sort by days-remaining ascending."
 *
 * Per his §8 deal-killer test: surfaces a "preliminary math" banner when
 * any visible cert is in a state whose rules haven't been attorney-reviewed
 * yet. The banner stays until TD-3 lands the reviewed all-50-states database.
 */

import { useEffect, useState } from "react";
import { useSearch } from "wouter";
import { CertificateClockPanel } from "@/components/tax/CertificateClockPanel";
import { ImportCertificatesDialog } from "@/components/tax/ImportCertificatesDialog";
import { EMPTY_OWNER_ADDRESS, OwnerAddressFields, ownerAddressToSend, type OwnerAddressDraft } from "@/components/tax/OwnerMailingAddress";
import { useQuery, useMutation } from "@tanstack/react-query";
import {
  Clock,
  AlertTriangle,
  Plus,
  Upload,
  CheckCircle2,
  ShieldAlert,
} from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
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
import { ListPagination } from "@/components/list-pagination";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { useIsMobile } from "@/hooks/use-mobile";
import { queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";

interface Certificate {
  id: string;
  state: string;
  county: string;
  apn: string;
  certificateNumber: string | null;
  saleType: "lien" | "deed" | "redeemable_deed";
  saleDate: string;
  purchaseAmountCents: number;
  bidDownRateBps: number | null;
  ownerName: string | null;
  redemptionDeadline: string;
  ownerOccupiedAtSale: boolean | null;
  status: "active" | "redeemed" | "expired_to_deed" | "deed_obtained" | "cancelled";
  redeemedAt: string | null;
  redeemedAmountCents: number | null;
  // Server-decorated:
  // null when no redemption rule is encoded for the state — never a guess.
  currentRedemptionAmountCents: number | null;
  currentInterestCents: number | null;
  appliedRateBps: number | null;
  modelUsed: string;
  amountRefusalReason: string | null;
  preliminary: boolean;
  // null once the certificate is not active: it is not counting down or overdue.
  daysRemaining: number | null;
}

interface ListResponse {
  certificates: Certificate[];
  /** Every certificate the filters match, not only this page. */
  total: number;
  page: number;
  pageSize: number;
  asOf: string;
  rulesAttorneyReviewed: boolean;
}

interface SummaryResponse {
  asOf: string;
  activeCount: number;
  overdueCount: number;
  within30Count: number;
  within90Count: number;
  totalCapitalCents: number;
}

const PAGE_SIZE = 100;

function fmtUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function fmtPct(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/**
 * The rate column, honest about what kind of number it is (V-Tax-1 T2b): a
 * flat penalty (TX, GA) is one-time, never shown beside annual rates as if it
 * were one; a monthly rate (IA) says so.
 */
function fmtReturn(bps: number, modelUsed: string): string {
  if (modelUsed === "flat_first_period" || modelUsed === "tiered_yearly") return `${fmtPct(bps)} flat penalty`;
  if (modelUsed === "monthly") return `${fmtPct(bps)}/mo`;
  return `${fmtPct(bps)}/yr`;
}

/** An amount RangeMeridian did not compute (no encoded rule) reads as such, with the reason. */
function Uncomputed({ reason }: { reason: string | null }) {
  return (
    <span className="text-muted-foreground" title={reason ?? undefined} data-testid="redemption-amount-uncomputed">
      not computed<span className="sr-only">{reason ? ` — ${reason}` : ""}</span>
    </span>
  );
}

/**
 * How a certificate that is no longer active ended. It earns nothing and is not
 * overdue, so it has no running total: a redeemed one shows the day and what
 * the county paid, or that the amount was not recorded.
 */
function Outcome({ c }: { c: Certificate }) {
  if (c.status !== "redeemed") return <span className="font-sans text-xs font-normal text-muted-foreground">{STATUS_LABELS[c.status]}</span>;
  return (
    <span data-testid="certificate-redeemed">
      {c.redeemedAmountCents === null
        ? <span className="font-sans text-xs font-normal text-muted-foreground">amount not recorded</span>
        : <>{fmtUsd(c.redeemedAmountCents)} paid</>}
      <span className="block font-sans text-xs font-normal text-muted-foreground">Redeemed {c.redeemedAt ? formatDate(c.redeemedAt) : "(date not recorded)"}</span>
    </span>
  );
}

/** A figure that stopped with the certificate: a dash, with the reason for a screen reader. */
function Stopped({ reason }: { reason: string | null }) {
  return <span className="font-normal text-muted-foreground" title={reason ?? undefined}><span aria-hidden="true">—</span><span className="sr-only">none{reason ? `: ${reason}` : ""}</span></span>;
}

function dayCellTone(days: number | null): string {
  if (days === null) return "";
  if (days < 0) return "text-acr-neg font-bold";
  if (days <= 30) return "text-acr-warning font-semibold";
  if (days <= 90) return "text-foreground";
  return "text-muted-foreground";
}

const STATUS_LABELS: Record<Certificate["status"], string> = {
  active: "Active",
  redeemed: "Redeemed",
  expired_to_deed: "Expired — apply for deed",
  deed_obtained: "Deed obtained",
  cancelled: "Cancelled",
};

export default function RedemptionClockPage() {
  useDocumentTitle("Redemption clock — RangeMeridian");
  const [statusFilter, setStatusFilter] = useState<string>("active");
  // `?action=new` (the quiet-title picker links here when the org has no
  // certificates) opens the Add-certificate dialog straight away.
  const clockSearch = useSearch();
  // `?state=` (a county's "Active certificates" tile) opens filtered to that state.
  const [stateFilter, setStateFilter] = useState<string>(() => new URLSearchParams(clockSearch).get("state") ?? "");
  const [createOpen, setCreateOpen] = useState(new URLSearchParams(clockSearch).get("action") === "new");
  const [clockFor, setClockFor] = useState<{ id: string; label: string } | null>(null);
  // `?import=1` (setup's "Import your certificates") opens the importer.
  const [importOpen, setImportOpen] = useState(new URLSearchParams(clockSearch).get("import") === "1");
  const { isMobile } = useIsMobile();

  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchText.trim()), 300);
    return () => clearTimeout(t);
  }, [searchText]);
  // Another filter is another list: it starts at its first page.
  useEffect(() => setPage(1), [statusFilter, stateFilter, search]);

  const certsQuery = useQuery<ListResponse>({
    queryKey: ["/api/tax-certificates", statusFilter, stateFilter, search, page],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (statusFilter) params.set("status", statusFilter);
      if (stateFilter) params.set("state", stateFilter);
      if (search) params.set("q", search);
      params.set("page", String(page));
      params.set("pageSize", String(PAGE_SIZE));
      const res = await fetch(`/api/tax-certificates?${params}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
    // Turning a page keeps the one being read until the next is here. Another filter does not.
    placeholderData: (prev, q) => (q && [statusFilter, stateFilter, search].every((f, i) => q.queryKey[i + 1] === f) ? prev : undefined),
  });

  const summaryQuery = useQuery<SummaryResponse>({
    queryKey: ["/api/tax-certificates/dashboard/summary"],
    queryFn: async () => {
      const res = await fetch("/api/tax-certificates/dashboard/summary", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const certs = certsQuery.data?.certificates ?? [];
  const summary = summaryQuery.data;
  const narrowed = search !== "" || stateFilter !== "";
  const anyPreliminary = certs.some((c) => c.preliminary);

  return (
    <PageShell label="Redemption clock">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Redemption clock</h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            Every active tax certificate sorted by days-to-deadline. Running
            redemption amount = principal + statutory interest as of today,
            computed per the state's interest model. Later taxes you paid are not in it.
          </p>
          {/* Standing disclaimer — computed deadlines/amounts are an informational worksheet */}
          <RequiredDisclaimer type="worksheet" className="mt-3" />
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={() => setImportOpen(true)} data-testid="import-certificates-button">
            <Upload className="w-4 h-4 mr-1.5" aria-hidden="true" />
            Import certificates
          </Button>
          <Button onClick={() => setCreateOpen(true)} data-testid="add-certificate-button">
            <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
            Add certificate
          </Button>
        </div>
      </div>

      {clockFor && <CertificateClockPanel certificateId={clockFor.id} label={clockFor.label} onClose={() => setClockFor(null)} />}

      {/* Preliminary-math banner — Marcus's §8 deal-killer guard. */}
      {anyPreliminary && (
        <Card className="mb-6 border-acr-warning/30 bg-acr-warning/5">
          <div className="p-4 flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-acr-warning shrink-0 mt-0.5" aria-hidden="true" />
            <div className="flex-1">
              <p className="text-sm font-semibold">Per-state math is preliminary.</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Some certificates use rules that haven't been attorney-reviewed.
                Confirm any redemption quote with the county clerk before relying
                on the dollar figure. Attorney review for the top 15 states ships
                in TD-3.
              </p>
              {/* SCRA caveat (founder decision 2026-09-01: caveat now, tolling
                  later with attorney input). The clock computes as though the
                  redemption period ran — federal law says it pauses for a
                  borrower on active duty, and nothing here models that. */}
              <p className="text-xs text-muted-foreground mt-1.5" data-testid="text-scra-caveat">
                Deadlines shown assume no active-duty tolling: the Servicemembers
                Civil Relief Act pauses redemption for a borrower on active duty
                (plus a period after discharge), and this clock does not model
                it. Check the owner's SCRA status before acting on any date here.
              </p>
            </div>
          </div>
        </Card>
      )}

      {/* Summary cards. Counts that did not load are said, not left out: "Overdue" is one of them. */}
      {summaryQuery.isLoadingError && (
        <div className="mb-6" data-testid="error-state-redemption-summary">
          <QueryErrorFor q={summaryQuery} what="your deadline counts" />
        </div>
      )}
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
          <SummaryCard label="Active" value={summary.activeCount} />
          <SummaryCard label="Overdue" value={summary.overdueCount} tone={summary.overdueCount > 0 ? "neg" : undefined} />
          <SummaryCard label="≤ 30 days" value={summary.within30Count} tone={summary.within30Count > 0 ? "warn" : undefined} />
          <SummaryCard label="≤ 90 days" value={summary.within90Count} />
          <SummaryCard label="Capital deployed" value={fmtUsd(summary.totalCapitalCents)} />
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 mb-6">
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-44" aria-label="Filter by status" data-testid="status-filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="redeemed">Redeemed</SelectItem>
            <SelectItem value="expired_to_deed">Expired — apply for deed</SelectItem>
            <SelectItem value="deed_obtained">Deed obtained</SelectItem>
            <SelectItem value="cancelled">Cancelled</SelectItem>
          </SelectContent>
        </Select>
        <Input
          className="w-32"
          maxLength={2}
          placeholder="State"
          aria-label="Filter by state"
          value={stateFilter}
          onChange={(e) => setStateFilter(e.target.value.toUpperCase())}
        />
        <Input
          type="search"
          className="w-full sm:w-72"
          maxLength={120}
          placeholder="Parcel, county or certificate number"
          aria-label="Search by parcel, county or certificate number"
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          data-testid="certificate-search"
        />
      </div>

      {certsQuery.isError ? (
        <QueryErrorFor q={certsQuery} what="your certificates" />
      ) : certsQuery.isLoading ? (
        <Card><div className="p-5"><Skeleton className="h-40" /></div></Card>
      ) : certs.length === 0 && narrowed ? (
        <EmptyState
          icon={Clock}
          headline="No certificates match"
          subtitle={`Nothing under ${STATUS_LABELS[statusFilter as Certificate["status"]]} matches ${[search && `"${search}"`, stateFilter && `state ${stateFilter}`].filter(Boolean).join(" and ")}. Try another status, or clear the search.`}
          cta={{
            label: "Clear the search",
            onClick: () => { setSearchText(""); setSearch(""); setStateFilter(""); },
            "data-testid": "redemption-clock-clear-search",
          }}
          actionIcon={null}
        />
      ) : certs.length === 0 ? (
        <EmptyState
          icon={Clock}
          headline="No certificates yet"
          subtitle="Add a tax certificate or deed to start tracking the redemption clock. The math runs nightly and surfaces deadlines closest to expiry first."
          cta={{
            label: "Add certificate",
            onClick: () => setCreateOpen(true),
            "data-testid": "redemption-clock-add",
          }}
          actionIcon={null}
        />
      ) : isMobile ? (
        // 2026-05-26 mobile audit fix: the horizontal-scroll table is
        // unusable on a phone. On mobile we render each certificate as
        // a single-column big card so days-remaining + redemption-amount
        // are scannable at a glance.
        <div className="space-y-2">
          {certs.map((c) => {
            const tone =
              c.daysRemaining === null
                ? ""
                : c.daysRemaining <= 7
                  ? "border-acr-neg"
                  : c.daysRemaining <= 30
                    ? "border-acr-warn"
                    : "";
            return (
              // Not clickable: there is no per-certificate detail route yet —
              // the previous role="button" navigated to /redemption-clock/:id,
              // which is unregistered and 404'd on every tap. The card already
              // shows everything the page tracks; re-add navigation only when
              // a real detail surface exists.
              <Card
                key={c.id}
                className={`p-4 ${tone}`}
                data-testid={`certificate-card-${c.id}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-mono text-base font-semibold truncate">
                      {c.apn}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {c.state} · {c.county} · {c.saleType.replace("_", " ")}
                    </div>
                  </div>
                  {c.daysRemaining === null ? (
                    <div className="shrink-0 text-right text-xs font-medium">{STATUS_LABELS[c.status]}</div>
                  ) : (
                  <div className="text-right shrink-0">
                    <div
                      className={`text-2xl font-semibold tabular-nums ${
                        c.daysRemaining < 0
                          ? "text-acr-neg"
                          : c.daysRemaining <= 7
                            ? "text-acr-neg"
                            : c.daysRemaining <= 30
                              ? "text-acr-warn"
                              : ""
                      }`}
                    >
                      {c.daysRemaining < 0 ? `${Math.abs(c.daysRemaining)}d` : `${c.daysRemaining}d`}
                    </div>
                    <div className="text-micro uppercase tracking-wide text-muted-foreground">
                      {c.daysRemaining < 0 ? "overdue" : "to deadline"}
                    </div>
                  </div>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-3 mt-3 text-xs">
                  <div>
                    <div className="text-micro uppercase tracking-wide text-muted-foreground">
                      Deadline
                    </div>
                    <div className="font-medium tabular-nums">{formatDate(c.redemptionDeadline)}</div>
                  </div>
                  <div>
                    <div className="text-micro uppercase tracking-wide text-muted-foreground">
                      Rate
                    </div>
                    <div className={`tabular-nums ${c.preliminary ? "text-acr-warn" : ""}`}>
                      {c.status !== "active" ? <Stopped reason={c.amountRefusalReason} /> : c.appliedRateBps === null ? <Uncomputed reason={c.amountRefusalReason} /> : <>{fmtReturn(c.appliedRateBps, c.modelUsed)}{c.preliminary && "*"}</>}
                      {c.preliminary && c.appliedRateBps !== null && <span className="sr-only"> (preliminary rate — verify with the county clerk)</span>}
                    </div>
                  </div>
                  <div>
                    <div className="text-micro uppercase tracking-wide text-muted-foreground">
                      Principal
                    </div>
                    <div className="tabular-nums">{fmtUsd(c.purchaseAmountCents)}</div>
                  </div>
                  <div>
                    <div className="text-micro uppercase tracking-wide text-muted-foreground">
                      Interest
                    </div>
                    <div className="tabular-nums text-acr-pos">
                      {c.status !== "active" ? <Stopped reason={c.amountRefusalReason} /> : c.currentInterestCents === null ? <Uncomputed reason={c.amountRefusalReason} /> : `+${fmtUsd(c.currentInterestCents)}`}
                    </div>
                  </div>
                </div>
                <Button size="sm" variant="outline" className="mt-3 h-8 w-full text-xs" aria-label={`Open the redemption clock for APN ${c.apn}`} onClick={() => setClockFor({ id: c.id, label: `APN ${c.apn}, ${c.county} County, ${c.state}` })}>Clock</Button>
                <div className="mt-3 pt-3 border-t border-border/40 flex items-baseline justify-between">
                  <div className="text-micro uppercase tracking-wide text-muted-foreground">
                    {c.status === "active" ? "Total redemption" : "Outcome"}
                  </div>
                  <div className="text-right text-base font-semibold tabular-nums">
                    {c.status !== "active" ? <Outcome c={c} /> : c.currentRedemptionAmountCents === null ? <Uncomputed reason={c.amountRefusalReason} /> : fmtUsd(c.currentRedemptionAmountCents)}
                  </div>
                </div>
              </Card>
            );
          })}
          {anyPreliminary && (
            <div className="px-3 py-2 text-caption text-muted-foreground">
              * Rate uses preliminary state-rule data. Verify with the county clerk before quoting a redeemer.
            </div>
          )}
        </div>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground bg-muted/30">
                  <th scope="col" className="px-3 py-2.5 text-left font-medium">Parcel</th>
                  <th scope="col" className="px-3 py-2.5 text-left font-medium">Sale</th>
                  <th scope="col" className="px-3 py-2.5 text-left font-medium">Deadline</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-medium">Days</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-medium">Principal</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-medium">Interest</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-medium">Total redemption</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-medium">Rate</th>
                  <th scope="col" className="px-3 py-2.5 text-left font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {certs.map((c) => (
                  // Same as the card view: no per-certificate detail route
                  // exists, so rows are display-only (the old click 404'd).
                  <tr
                    key={c.id}
                    className="border-t border-border/40"
                    data-testid={`certificate-row-${c.id}`}
                  >
                    <td className="px-3 py-2.5">
                      <div className="font-medium">{c.state} · {c.county}</div>
                      <div className="text-xs text-muted-foreground font-mono">{c.apn}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      <div>{formatDate(c.saleDate)}</div>
                      <div className="text-muted-foreground capitalize">{c.saleType.replace("_", " ")}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs">{formatDate(c.redemptionDeadline)}</td>
                    <td className={`px-3 py-2.5 text-right text-xs ${dayCellTone(c.daysRemaining)}`}>
                      {c.daysRemaining === null ? <Stopped reason={c.amountRefusalReason} /> : c.daysRemaining < 0 ? `${Math.abs(c.daysRemaining)} overdue` : `${c.daysRemaining}`}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono text-xs">{fmtUsd(c.purchaseAmountCents)}</td>
                    <td className="px-3 py-2.5 text-right font-mono text-xs text-acr-pos">{c.status !== "active" ? <Stopped reason={c.amountRefusalReason} /> : c.currentInterestCents === null ? <Uncomputed reason={c.amountRefusalReason} /> : `+${fmtUsd(c.currentInterestCents)}`}</td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold">{c.status !== "active" ? <Outcome c={c} /> : c.currentRedemptionAmountCents === null ? <Uncomputed reason={c.amountRefusalReason} /> : fmtUsd(c.currentRedemptionAmountCents)}</td>
                    <td className="px-3 py-2.5 text-right text-xs">
                      <span className={c.preliminary ? "text-acr-warning" : ""}>
                        {c.status !== "active" ? <Stopped reason={c.amountRefusalReason} /> : c.appliedRateBps === null ? <Uncomputed reason={c.amountRefusalReason} /> : fmtReturn(c.appliedRateBps, c.modelUsed)}
                      </span>
                      {c.preliminary && c.appliedRateBps !== null && (
                        <span className="ml-0.5">
                          *<span className="sr-only"> (preliminary rate — verify with the county clerk)</span>
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-xs">
                      <span className="capitalize">{STATUS_LABELS[c.status]}</span>
                      <Button size="sm" variant="ghost" className="ml-2 h-7 px-2 text-xs" aria-label={`Open the redemption clock for APN ${c.apn}`} onClick={() => setClockFor({ id: c.id, label: `APN ${c.apn}, ${c.county} County, ${c.state}` })}>Clock</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {anyPreliminary && (
            <div className="px-4 py-2 text-caption text-muted-foreground border-t border-border/40 bg-muted/20">
              * Rate uses preliminary state-rule data. Verify with the county clerk before quoting a redeemer.
            </div>
          )}
        </Card>
      )}

      {certsQuery.data && !certsQuery.isError && certsQuery.data.total > certsQuery.data.pageSize && (
        <div data-testid="certificate-pages">
          <ListPagination currentPage={certsQuery.data.page} totalItems={certsQuery.data.total} pageSize={certsQuery.data.pageSize} onPageChange={setPage} />
        </div>
      )}

      <CreateCertificateDialog open={createOpen} onOpenChange={setCreateOpen} />
      <ImportCertificatesDialog open={importOpen} onOpenChange={setImportOpen} />
    </PageShell>
  );
}

function SummaryCard({ label, value, tone }: { label: string; value: string | number; tone?: "neg" | "warn" }) {
  const toneClass = tone === "neg" ? "text-acr-neg" : tone === "warn" ? "text-acr-warning" : "";
  return (
    <Card className="p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-2xl font-semibold tracking-tight mt-1 ${toneClass}`}>{value}</div>
    </Card>
  );
}

function CreateCertificateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (b: boolean) => void }) {
  const { toast } = useToast();
  const [state, setState] = useState("");
  const [county, setCounty] = useState("");
  const [apn, setApn] = useState("");
  const [certificateNumber, setCertificateNumber] = useState("");
  const [saleType, setSaleType] = useState<"lien" | "deed" | "redeemable_deed">("lien");
  const [saleDate, setSaleDate] = useState("");
  const [purchase, setPurchase] = useState("");
  const [bidDownRate, setBidDownRate] = useState("");
  const [ownerOccupied, setOwnerOccupied] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const [ownerAddress, setOwnerAddress] = useState<OwnerAddressDraft>(EMPTY_OWNER_ADDRESS);
  const owner = ownerAddressToSend(ownerAddress);
  // Only when RangeMeridian has no rule to compute the deadline: the county's own
  // deadline, and where it came from. The server refuses one without the other.
  const [countyDeadline, setCountyDeadline] = useState("");
  const [countyDeadlineSource, setCountyDeadlineSource] = useState("");

  const reset = () => {
    setState(""); setCounty(""); setApn(""); setCertificateNumber("");
    setSaleType("lien"); setSaleDate(""); setPurchase("");
    setBidDownRate(""); setOwnerOccupied(false); setOwnerName(""); setOwnerAddress(EMPTY_OWNER_ADDRESS);
    setCountyDeadline(""); setCountyDeadlineSource("");
  };

  const submit = useMutation({
    mutationFn: async () => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const purchaseCents = Math.round(parseFloat(purchase.replace(/[$,\s]/g, "")) * 100);
      const bidDownBps = bidDownRate ? Math.round(parseFloat(bidDownRate) * 100) : undefined;
      const res = await fetch("/api/tax-certificates", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": decodeURIComponent(csrfToken),
        },
        body: JSON.stringify({
          state: state.toUpperCase(),
          county: county.trim(),
          apn: apn.trim(),
          certificateNumber: certificateNumber.trim() || undefined,
          saleType,
          saleDate,
          purchaseAmountCents: purchaseCents,
          bidDownRateBps: bidDownBps,
          ownerName: ownerName.trim() || undefined,
          ownerAddress: owner.address ?? undefined,
          ownerOccupiedAtSale: ownerOccupied,
          redemptionDeadline: countyDeadline.trim() || undefined,
          redemptionDeadlineSource: countyDeadlineSource.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ message: "Failed" }));
        throw new Error(err.message || "Failed");
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Certificate added", description: "Its redemption deadline is now tracked." });
      queryClient.invalidateQueries({ queryKey: ["/api/tax-certificates"] });
      queryClient.invalidateQueries({ queryKey: ["/api/tax-certificates/dashboard/summary"] });
      reset();
      onOpenChange(false);
    },
    onError: (err: any) => toast({ title: "Couldn't add", description: err.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add tax certificate</DialogTitle>
          <DialogDescription>
            Captures what you bought at the sale. Deadline computes per state
            rules; for Florida bid-down sales, enter the rate you won at.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="cert-state" className="text-xs">State *</Label>
              <Input id="cert-state" maxLength={2} value={state} onChange={(e) => setState(e.target.value.toUpperCase())} />
            </div>
            <div className="col-span-2 space-y-1">
              <Label htmlFor="cert-county" className="text-xs">County *</Label>
              <Input id="cert-county" value={county} onChange={(e) => setCounty(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="cert-apn" className="text-xs">Parcel number (APN) *</Label>
              <Input id="cert-apn" className="font-mono" value={apn} onChange={(e) => setApn(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cert-number" className="text-xs">Certificate number</Label>
              <Input id="cert-number" value={certificateNumber} onChange={(e) => setCertificateNumber(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="cert-type" className="text-xs">Type</Label>
              <Select value={saleType} onValueChange={(v) => setSaleType(v as any)}>
                <SelectTrigger id="cert-type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="lien">Lien</SelectItem>
                  <SelectItem value="deed">Deed</SelectItem>
                  <SelectItem value="redeemable_deed">Redeemable deed</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cert-sale-date" className="text-xs">Sale date *</Label>
              <Input id="cert-sale-date" type="date" value={saleDate} onChange={(e) => setSaleDate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cert-purchase" className="text-xs">Purchase $ *</Label>
              <Input id="cert-purchase" inputMode="decimal" placeholder="4200.00" value={purchase} onChange={(e) => setPurchase(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="cert-bid-down" className="text-xs">FL bid-down rate %</Label>
              <Input id="cert-bid-down" inputMode="decimal" placeholder="14.25" value={bidDownRate} onChange={(e) => setBidDownRate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cert-owner" className="text-xs">Owner name</Label>
              <Input id="cert-owner" value={ownerName} onChange={(e) => setOwnerName(e.target.value)} />
            </div>
          </div>
          <OwnerAddressFields idPrefix="cert-owner-address" value={ownerAddress} onChange={setOwnerAddress} />
          <div className="flex items-center gap-2">
            <input
              id="cert-owner-occ"
              type="checkbox"
              checked={ownerOccupied}
              onChange={(e) => setOwnerOccupied(e.target.checked)}
              className="rounded border-border"
            />
            <Label htmlFor="cert-owner-occ" className="text-xs cursor-pointer">
              Owner-occupied at sale (TX 24-mo redemption applies; some states differ)
            </Label>
          </div>
          <fieldset className="space-y-2 rounded-md border border-border/60 p-3">
            <legend className="px-1 text-xs font-medium">County redemption deadline</legend>
            <p className="text-caption text-muted-foreground">
              Only needed when RangeMeridian has no rule to compute the deadline for this state. RangeMeridian will not guess one — enter it from the county's certificate or notice.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="cert-county-deadline" className="text-xs">Deadline</Label>
                <Input id="cert-county-deadline" type="date" value={countyDeadline} onChange={(e) => setCountyDeadline(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="cert-county-deadline-source" className="text-xs">Where it came from</Label>
                <Input id="cert-county-deadline-source" placeholder="County certificate #, notice" value={countyDeadlineSource} onChange={(e) => setCountyDeadlineSource(e.target.value)} />
              </div>
            </div>
          </fieldset>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { reset(); onOpenChange(false); }}>{Verbs.CANCEL}</Button>
          <Button
            onClick={() => submit.mutate()}
            disabled={!state || !county || !apn || !saleDate || !purchase || owner.problem !== null || submit.isPending}
            data-testid="confirm-add-certificate"
          >
            {submit.isPending ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
