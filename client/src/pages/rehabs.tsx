/**
 * /rehabs — list flips. /rehabs/:id — single rehab w/ line items (FF-2).
 *
 * Devon §5.1: "A real rehabs table + rehab_line_items (category, scope,
 * vendor, budgeted, committed, spent, variance, photos)."
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Hammer, ArrowRight, PlusCircle, LayoutGrid, List, Calculator } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PropertyCombobox } from "@/components/property-combobox";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { TableScroll } from "@/components/ui/table";
import { REHAB_BUDGET_SOURCE_LABEL, type RehabBudget } from "@shared/rehab/budget";

interface RehabRow {
  id: string;
  propertyId: number;
  name: string;
  status: string;
  startedAt: string | null;
  plannedListingDate: string | null;
  purchasePriceCents: number | null;
  /** What the project is budgeted at, and which figure that is (shared/rehab/budget.ts). */
  budget: RehabBudget;
  spentTotalCents: number | null;
  arvCents: number | null;
  updatedAt: string;
}

function fmtUsdCents(c: number | null): string {
  if (c === null || c === undefined) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(c / 100);
}

/** Spent less budget. With no budget there is nothing to be over. */
function overBudgetCents(r: RehabRow): number | null {
  return r.budget.cents === null ? null : (r.spentTotalCents ?? 0) - r.budget.cents;
}

function varianceTone(variance: number | null): string {
  if (variance === null || variance === 0) return "";
  return variance > 0 ? "text-acr-warning" : "text-acr-pos";
}

function statusTone(s: string): "default" | "secondary" | "outline" | "destructive" {
  if (s === "closed") return "secondary";
  if (s === "on_hold") return "destructive";
  if (s === "listed" || s === "under_contract") return "default";
  return "outline";
}

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

const STATUSES = [
  "planning", "demo", "framing", "rough_ins", "drywall",
  "finishes", "punch_list", "listed", "under_contract", "closed", "on_hold",
] as const;

export default function RehabsPage() {
  useDocumentTitle("Active rehabs — RangeMeridian");
  const { toast } = useToast();
  const [view, setView] = useState<"list" | "board">("list");
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState("");
  const [propertyId, setPropertyId] = useState("");
  const [purchasePrice, setPurchasePrice] = useState("");
  const [purchaseClosing, setPurchaseClosing] = useState("");
  const [budgetTotal, setBudgetTotal] = useState("");
  const [arv, setArv] = useState("");
  const [holdingMonthly, setHoldingMonthly] = useState("");

  const list = useQuery<{ rehabs: RehabRow[] }>({
    queryKey: ["/api/rehabs"],
    queryFn: async () => {
      const res = await fetch("/api/rehabs", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/rehabs", {
        method: "POST",
        credentials: "include",
        headers: csrf(),
        body: JSON.stringify({
          propertyId: parseInt(propertyId, 10),
          name,
          purchasePriceCents: purchasePrice ? Math.round(parseFloat(purchasePrice) * 100) : undefined,
          purchaseClosingCents: purchaseClosing ? Math.round(parseFloat(purchaseClosing) * 100) : undefined,
          budgetTotalCents: budgetTotal ? Math.round(parseFloat(budgetTotal) * 100) : undefined,
          arvCents: arv ? Math.round(parseFloat(arv) * 100) : undefined,
          holdingCostMonthlyCents: holdingMonthly ? Math.round(parseFloat(holdingMonthly) * 100) : undefined,
          status: "planning",
        }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Rehab created" });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs"] });
      setShowCreate(false);
      setName(""); setPropertyId(""); setPurchasePrice(""); setPurchaseClosing(""); setBudgetTotal(""); setArv(""); setHoldingMonthly("");
    },
    onError: (err: any) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  return (
    <PageShell label="Active rehabs">
      <div className="flex flex-wrap lg:flex-nowrap items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <Hammer className="w-6 h-6 text-primary" aria-hidden="true" />
            Active rehabs
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            One row per active flip project. Budget vs. spent, days on site,
            holding-cost meter — the morning-dashboard view a flipper actually opens.
          </p>
        </div>
        <div className="flex flex-wrap lg:flex-nowrap items-center gap-2">
          {/* Pre-acquisition entry point: /flip-analyzer computes the MAO from a
              real ARV before you own the house. Discoverable from here because
              the flip module has no room for a new nav entry (five-door rule). */}
          <Button asChild variant="outline" size="sm">
            <Link href="/flip-analyzer">
              <Calculator className="w-4 h-4 mr-1" aria-hidden="true" />
              Flip analyzer (MAO)
            </Link>
          </Button>
          <Button variant={view === "list" ? "secondary" : "ghost"} size="sm" onClick={() => setView("list")} aria-label="List view">
            <List className="w-4 h-4" aria-hidden="true" />
          </Button>
          <Button variant={view === "board" ? "secondary" : "ghost"} size="sm" onClick={() => setView("board")} aria-label="Board view">
            <LayoutGrid className="w-4 h-4" aria-hidden="true" />
          </Button>
          <Button onClick={() => setShowCreate((v) => !v)}>
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {showCreate ? "Cancel" : "New rehab"}
          </Button>
        </div>
      </div>

      {showCreate && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="text-base">New rehab project</CardTitle>
            <CardDescription>
              Tie this rehab to an existing property. Numbers are dollars (no commas). Budget and ARV are your own estimates; RangeMeridian does not verify them. Once you price line items, they become the budget.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <div>
              <Label htmlFor="rehab-property" className="text-xs">Property</Label>
              <PropertyCombobox id="rehab-property" className="h-9 mt-1" value={propertyId ? Number(propertyId) : null} onChange={(id) => setPropertyId(String(id))} placeholder="Choose a property…" aria-label="Property" />
            </div>
            <div className="md:col-span-2">
              <Label htmlFor="rehab-name" className="text-xs">Project name</Label>
              <Input id="rehab-name" value={name} onChange={(e) => setName(e.target.value)} className="h-9" placeholder="1247 Cherokee Pl" />
            </div>
            <div>
              <Label htmlFor="rehab-purchase-price" className="text-xs">Purchase price ($)</Label>
              <Input id="rehab-purchase-price" type="number" value={purchasePrice} onChange={(e) => setPurchasePrice(e.target.value)} className="h-9" placeholder="120000" />
            </div>
            <div>
              <Label htmlFor="rehab-purchase-closing" className="text-xs">Purchase closing costs ($)</Label>
              <Input id="rehab-purchase-closing" type="number" min={0} value={purchaseClosing} onChange={(e) => setPurchaseClosing(e.target.value)} className="h-9" placeholder="Blank if not known yet" />
            </div>
            <div>
              <Label htmlFor="rehab-budget-total" className="text-xs">Budget total, your estimate ($)</Label>
              <Input id="rehab-budget-total" type="number" value={budgetTotal} onChange={(e) => setBudgetTotal(e.target.value)} className="h-9" placeholder="65000" />
            </div>
            <div>
              <Label htmlFor="rehab-arv" className="text-xs">ARV, your estimate ($)</Label>
              <Input id="rehab-arv" type="number" value={arv} onChange={(e) => setArv(e.target.value)} className="h-9" placeholder="245000" />
            </div>
            <div>
              <Label htmlFor="rehab-holding-monthly" className="text-xs">Holding cost / month ($)</Label>
              <Input id="rehab-holding-monthly" type="number" value={holdingMonthly} onChange={(e) => setHoldingMonthly(e.target.value)} className="h-9" placeholder="900" />
            </div>
            <div className="col-span-full">
              <Button disabled={!name || !propertyId || create.isPending} onClick={() => create.mutate()}>
                Create rehab
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {view === "board" && list.isError ? (
        <Card><CardContent className="p-0"><QueryErrorFor q={list} what="rehabs" /></CardContent></Card>
      ) : view === "board" ? (
        <BoardView rehabs={list.data?.rehabs ?? []} loading={list.isLoading} />
      ) : (
      <Card>
        <CardContent className="p-0">
          {list.isError ? (
            <QueryErrorFor q={list} what="rehabs" />
          ) : list.isLoading ? (
            <Skeleton className="h-32 m-4" />
          ) : list.data && list.data.rehabs.length > 0 ? (
            <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                  <th className="px-3 py-2 text-left font-medium">Project</th>
                  <th className="px-3 py-2 text-left font-medium">Status</th>
                  <th className="px-3 py-2 text-right font-medium">Purchase</th>
                  <th className="px-3 py-2 text-right font-medium">Budget (your estimate)</th>
                  <th className="px-3 py-2 text-right font-medium">Spent</th>
                  <th className="px-3 py-2 text-right font-medium">Variance</th>
                  <th className="px-3 py-2 text-right font-medium">ARV (your estimate)</th>
                  <th className="px-3 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {list.data.rehabs.map((r) => {
                  const variance = overBudgetCents(r);
                  return (
                    <tr key={r.id} className="border-b border-border/40">
                      <td className="px-3 py-2 font-medium">{r.name}</td>
                      <td className="px-3 py-2"><Badge variant={statusTone(r.status)} className="text-xs">{r.status.replace(/_/g, " ")}</Badge></td>
                      <td className="px-3 py-2 text-right">{fmtUsdCents(r.purchasePriceCents)}</td>
                      <td className="px-3 py-2 text-right" data-testid={`rehab-budget-${r.id}`}>
                        {fmtUsdCents(r.budget.cents)}
                        {r.budget.source ? (
                          <span className="block text-xs text-muted-foreground">{REHAB_BUDGET_SOURCE_LABEL[r.budget.source]}</span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 text-right">{fmtUsdCents(r.spentTotalCents)}</td>
                      <td className={`px-3 py-2 text-right ${varianceTone(variance)}`} data-testid={`rehab-variance-${r.id}`}>
                        {fmtUsdCents(variance)}
                      </td>
                      <td className="px-3 py-2 text-right">{fmtUsdCents(r.arvCents)}</td>
                      <td className="px-3 py-2 text-right">
                        <Link href={`/rehabs/${r.id}`} className="text-primary inline-flex items-center text-xs gap-1">
                          Open <ArrowRight className="w-3 h-3" aria-hidden="true" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            </TableScroll>
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No active rehabs yet. Create one above to start tracking budget, line items, and contractor draws.
            </div>
          )}
        </CardContent>
      </Card>
      )}
    </PageShell>
  );
}

// Kanban board view (FF-7) — Devon §3 (per-surface friction): "What's
// missing for a flipper: a 'Project status' chip per row — Acquired /
// Demo / Framing / Rough-ins / Drywall / Finishes / Listed / Under
// Contract / Closed."
function BoardView({ rehabs, loading }: { rehabs: RehabRow[]; loading: boolean }) {
  if (loading) return <Skeleton className="h-64" />;
  const buckets = STATUSES.map((s) => ({
    status: s,
    items: rehabs.filter((r) => r.status === s),
  })).filter((b) => b.items.length > 0 || ["demo", "framing", "rough_ins", "drywall", "finishes"].includes(b.status));

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
      {buckets.map((b) => (
        <div key={b.status} className="border rounded-md bg-muted/30">
          <div className="px-3 py-2 border-b border-border bg-background">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {b.status.replace(/_/g, " ")} <span className="ml-1 font-normal">{b.items.length}</span>
            </p>
          </div>
          <div className="p-2 space-y-2 min-h-[100px]">
            {b.items.map((r) => {
              const variance = overBudgetCents(r);
              return (
                <Link key={r.id} href={`/rehabs/${r.id}`}>
                  <div className="border bg-background rounded p-2 text-xs cursor-pointer hover:border-primary transition-colors">
                    <p className="font-medium truncate">{r.name}</p>
                    <div className="flex items-center justify-between mt-1 text-muted-foreground">
                      <span>
                        {r.budget.source
                          ? `${fmtUsdCents(r.budget.cents)} budget (your estimate, ${REHAB_BUDGET_SOURCE_LABEL[r.budget.source]})`
                          : "No budget yet"}
                      </span>
                      <span className={varianceTone(variance)}>
                        {variance ? fmtUsdCents(variance) : ""}
                      </span>
                    </div>
                  </div>
                </Link>
              );
            })}
            {b.items.length === 0 && (
              <p className="text-xs text-muted-foreground text-center py-2 italic">empty</p>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
