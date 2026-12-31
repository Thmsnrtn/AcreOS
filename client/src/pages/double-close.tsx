/**
 * /double-close — A→B + B→C linked-transaction tracker (W-3).
 *
 * Trey: "I have to buy at 9 AM and sell at 9:01 AM through a transactional
 * funder. RangeMeridian doesn't have a double-close flow."
 *
 * Renders both contract sides side-by-side with the funder fee + net-to-
 * wholesaler computed from the spread. Index page lists all deals; detail
 * page shows the two-side structure, a status picker and an Edit dialog.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useRoute, useLocation, Link } from "wouter";
import { ArrowLeft, GitBranch, Pencil, Plus } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DoubleCloseDialog, REASON_LABELS, type DoubleCloseDeal, type DoubleCloseStatus } from "@/components/wholesale/DoubleCloseDialog";
import { propertyLabel } from "@/components/property-combobox";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorFor } from "@/components/query-error-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { useProperty } from "@/hooks/use-properties";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { formatCalendarDate } from "@/lib/calendar-date";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { doubleCloseNet } from "@shared/wholesale/doubleCloseNet";

const STATUS_LABELS: Record<DoubleCloseStatus, string> = {
  planned: "Planned",
  a_side_under_contract: "A-side under contract",
  bc_side_under_contract: "B-C side under contract",
  a_side_closed: "A-side closed",
  both_closed: "Both closed",
  dead: "Dead",
};

function fmtUsd(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(cents / 100));
}

/**
 * The net, and what it is: with no funder fee recorded, only the figure before
 * that fee is known, and it says so rather than counting the fee as $0.
 */
function netOf(d: DoubleCloseDeal): { cents: number | null; beforeFee: boolean } {
  const { netBeforeFunderFeeCents, netToWholesalerCents } = doubleCloseNet(d);
  const beforeFee = netToWholesalerCents === null && netBeforeFunderFeeCents !== null;
  return { cents: beforeFee ? netBeforeFunderFeeCents : netToWholesalerCents, beforeFee };
}

export default function DoubleClosePage() {
  const [matchDetail, params] = useRoute<{ id: string }>("/double-close/:id");
  if (matchDetail && params?.id) return <DoubleCloseDetail dealId={params.id} />;
  return <DoubleCloseIndex />;
}

function DoubleCloseIndex() {
  useDocumentTitle("Double-close deals — RangeMeridian");
  const [, navigate] = useLocation();
  const [createOpen, setCreateOpen] = useState(false);

  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ deals: DoubleCloseDeal[] }>({
    queryKey: ["/api/double-close"],
    queryFn: async () => {
      const res = await fetch("/api/double-close", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const deals = data?.deals ?? [];

  return (
    <PageShell label="Double-close">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <GitBranch className="w-6 h-6 text-primary" aria-hidden="true" />
            Double-close deals
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            A→B + B→C linked transactions. Used when assignment isn't legal
            (state restriction or non-assignable contract) or strategic
            (FHA-financed seller). Both sides closed same day, transactional
            funder bridges the gap.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)} data-testid="add-double-close">
          <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
          New double-close
        </Button>
      </div>

      {isLoading ? (
        <Card><div className="p-5"><Skeleton className="h-32" /></div></Card>
      ) : isError ? (
        <QueryErrorFor q={{ error, refetch, isRefetching }} what="your double-close deals" />
      ) : deals.length === 0 ? (
        <EmptyState
          icon={GitBranch}
          headline="No double-close deals"
          subtitle="When you can't legally assign, plan a double-close here. Track A→B + B→C contracts side-by-side with the transactional funder fee + net to wholesaler."
          cta={{
            label: "New double-close",
            onClick: () => setCreateOpen(true),
            "data-testid": "double-close-create",
          }}
          actionIcon={null}
        />
      ) : (
        <Card>
          {/* Mobile: stacked deal cards — the 7-column table side-scrolls at
              phone widths. md+ renders the full table below. */}
          <ul className="md:hidden divide-y divide-border/40" data-testid="list-double-close-mobile">
            {deals.map((d) => {
              const { cents: net, beforeFee } = netOf(d);
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => navigate(`/double-close/${d.id}`)}
                    className="w-full text-left px-4 py-3 hover-elevate active:bg-muted/30"
                    data-testid={`card-double-close-${d.id}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium text-sm truncate">
                          {d.aSellerName} → {d.bcBuyerName ?? "—"}
                        </div>
                        <div className="text-xs text-muted-foreground tabular-nums mt-0.5">
                          A-B {fmtUsd(d.aSidePurchasePriceCents)} · B-C {fmtUsd(d.bcSidePurchasePriceCents)}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className={`font-semibold tabular-nums ${net !== null && net < 0 ? "text-acr-neg" : net !== null ? "text-acr-pos" : ""}`}>
                          {fmtUsd(net)}
                        </div>
                        <div className="text-xs text-muted-foreground">{beforeFee ? "before funder fee" : "net"}</div>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3 mt-2 text-xs">
                      <span className="text-muted-foreground tabular-nums">
                        Funder fee {fmtUsd(d.transactionalFunderFeeCents)}
                      </span>
                      <span>{STATUS_LABELS[d.status]}</span>
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>

          {/* Desktop: full table. Hidden on mobile. */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground bg-muted/30">
                  <th className="px-3 py-2.5 text-left font-medium">Seller (A)</th>
                  <th className="px-3 py-2.5 text-right font-medium">A-B price</th>
                  <th className="px-3 py-2.5 text-left font-medium">Buyer (C)</th>
                  <th className="px-3 py-2.5 text-right font-medium">B-C price</th>
                  <th className="px-3 py-2.5 text-right font-medium">Funder fee</th>
                  <th className="px-3 py-2.5 text-right font-medium">Net</th>
                  <th className="px-3 py-2.5 text-left font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {deals.map((d) => {
                  const { cents: net, beforeFee } = netOf(d);
                  return (
                    <tr
                      key={d.id}
                      className="border-t border-border/40 hover:bg-accent/30 cursor-pointer"
                      onClick={() => navigate(`/double-close/${d.id}`)}
                    >
                      <td className="px-3 py-2.5">{d.aSellerName}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtUsd(d.aSidePurchasePriceCents)}</td>
                      <td className="px-3 py-2.5">{d.bcBuyerName ?? "—"}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtUsd(d.bcSidePurchasePriceCents)}</td>
                      <td className="px-3 py-2.5 text-right font-mono">{fmtUsd(d.transactionalFunderFeeCents)}</td>
                      <td className={`px-3 py-2.5 text-right font-mono font-semibold ${net !== null && net < 0 ? "text-acr-neg" : net !== null ? "text-acr-pos" : ""}`}>
                        {fmtUsd(net)}
                        {beforeFee && <div className="text-xs font-normal font-sans text-muted-foreground">before funder fee</div>}
                      </td>
                      <td className="px-3 py-2.5 text-xs">{STATUS_LABELS[d.status]}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {createOpen && <DoubleCloseDialog onClose={() => setCreateOpen(false)} onSaved={(id) => navigate(`/double-close/${id}`)} />}
    </PageShell>
  );
}

function DoubleCloseDetail({ dealId }: { dealId: string }) {
  useDocumentTitle("Double-close deal — RangeMeridian");
  const { toast } = useToast();
  const [editOpen, setEditOpen] = useState(false);
  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<{ deal: DoubleCloseDeal; netToWholesalerCents: number | null; netBeforeFunderFeeCents: number | null }>({
    queryKey: ["/api/double-close", dealId],
    queryFn: async () => {
      const res = await fetch(`/api/double-close/${dealId}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const patch = useMutation({
    mutationFn: async (body: { status: DoubleCloseStatus }) => {
      const res = await apiRequest("PATCH", `/api/double-close/${dealId}`, body);
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Saved" });
      queryClient.invalidateQueries({ queryKey: ["/api/double-close", dealId] });
      queryClient.invalidateQueries({ queryKey: ["/api/double-close"] });
    },
    onError: (err) => toast({ title: "Save failed", description: refusalMessage(err), variant: "destructive" }),
  });

  const property = useProperty(data?.deal.propertyId);

  if (isLoading) {
    return <PageShell><Skeleton className="h-12 w-72 mb-4" /><Skeleton className="h-64" /></PageShell>;
  }
  if (isError) {
    return <PageShell><QueryErrorFor q={{ error, refetch, isRefetching }} what="this deal" /></PageShell>;
  }
  if (!data) {
    return <PageShell><Card><div className="p-6">Not found.</div></Card></PageShell>;
  }
  const { deal } = data;
  const net = netOf(deal);
  const propertyText = !deal.propertyId
    ? "not linked"
    : property.data
      ? propertyLabel(property.data)
      : property.isLoading
        ? "loading…"
        : property.isError
          ? "couldn't be loaded"
          : "no longer on file";

  return (
    <PageShell>
      <Link href="/double-close">
        <Button variant="ghost" size="sm" className="mb-3 -ml-2">
          <ArrowLeft className="w-4 h-4 mr-1.5" aria-hidden="true" /> Back
        </Button>
      </Link>

      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{deal.aSellerName} → {deal.bcBuyerName ?? "(buyer TBD)"}</h1>
          <p className="text-xs text-muted-foreground mt-1">
            Reason: {REASON_LABELS[deal.reason]}{deal.state ? ` · ${deal.state}` : ""}
          </p>
          <p className="text-xs text-muted-foreground mt-1" data-testid="double-close-property">Property: {propertyText}</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Select value={deal.status} onValueChange={(v) => patch.mutate({ status: v as DoubleCloseStatus })}>
            <SelectTrigger className="w-56" aria-label="Status"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Object.entries(STATUS_LABELS).map(([k, l]) => (
                <SelectItem key={k} value={k}>{l}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={() => setEditOpen(true)} data-testid="edit-double-close">
            <Pencil className="w-4 h-4 mr-1.5" aria-hidden="true" />
            {Verbs.EDIT}
          </Button>
        </div>
      </div>

      {/* Two-side layout */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
        <ContractSide
          title="A-side (seller → wholesaler)"
          primary={fmtUsd(deal.aSidePurchasePriceCents)}
          rows={[
            ["Seller", deal.aSellerName],
            ["Contract date", formatCalendarDate(deal.aSideContractDate)],
            ["Closing date", formatCalendarDate(deal.aSideClosingDate)],
            ["Title company", deal.aSideTitleCompany ?? "—"],
          ]}
        />
        <ContractSide
          title="B-C side (wholesaler → buyer)"
          primary={fmtUsd(deal.bcSidePurchasePriceCents)}
          rows={[
            ["Buyer", deal.bcBuyerName ?? "—"],
            ["Contract date", formatCalendarDate(deal.bcSideContractDate)],
            ["Closing date", formatCalendarDate(deal.bcSideClosingDate)],
            ["Title company", deal.bcSideTitleCompany ?? "—"],
          ]}
        />
      </div>

      {/* Funder + net */}
      <Card className="mb-6">
        <div className="p-5">
          <h2 className="text-sm font-semibold mb-3">Transactional funder + net</h2>
          <Separator className="mb-3" />
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 text-sm">
            <KV label="Funder" value={deal.transactionalFunderName ?? "—"} />
            <KV label="Fee" value={fmtUsd(deal.transactionalFunderFeeCents)} mono />
            <KV
              label="Rate"
              value={deal.transactionalFunderRateBps != null ? `${(deal.transactionalFunderRateBps / 100).toFixed(2)}%` : "—"}
              mono
            />
            <KV
              label={net.beforeFee ? "Net before funder fee" : "Net to wholesaler"}
              value={fmtUsd(net.cents)}
              mono
              tone={net.cents === null ? undefined : net.cents < 0 ? "neg" : "pos"}
            />
          </div>
        </div>
      </Card>

      {net.beforeFee && (
        <p className="text-xs text-muted-foreground -mt-4 mb-6" data-testid="double-close-fee-unknown">
          No funder fee is recorded, so this is not your net yet. Edit the deal to add the fee, or enter 0 if there is no funder.
        </p>
      )}

      {deal.notes && (
        <Card>
          <div className="p-5">
            <h2 className="text-sm font-semibold mb-2">Notes</h2>
            <Separator className="mb-3" />
            <p className="text-sm whitespace-pre-wrap text-muted-foreground">{deal.notes}</p>
          </div>
        </Card>
      )}
      {editOpen && <DoubleCloseDialog deal={deal} onClose={() => setEditOpen(false)} />}
    </PageShell>
  );
}

function ContractSide({
  title,
  primary,
  rows,
}: {
  title: string;
  primary: string;
  rows: Array<[string, string]>;
}) {
  return (
    <Card>
      <div className="p-5">
        <h2 className="text-sm font-semibold">{title}</h2>
        <div className="text-3xl font-semibold tracking-tight mt-2">{primary}</div>
        <Separator className="my-3" />
        <dl className="space-y-1.5 text-sm">
          {rows.map(([k, v]) => (
            <div key={k} className="flex items-baseline justify-between gap-3">
              <dt className="text-muted-foreground text-xs">{k}</dt>
              <dd className="text-right">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Card>
  );
}

function KV({ label, value, mono, tone }: { label: string; value: string; mono?: boolean; tone?: "pos" | "neg" }) {
  const toneClass = tone === "pos" ? "text-acr-pos" : tone === "neg" ? "text-acr-neg" : "";
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`mt-0.5 ${mono ? "font-mono" : ""} ${toneClass}`}>{value}</dd>
    </div>
  );
}
