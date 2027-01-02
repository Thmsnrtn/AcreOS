/**
 * "Subdivision" tab on /parcels/:id (SD-2).
 *
 * Brigid §4 (per-surface friction): "A 'Subdivision' tab here would change
 * my life: plan list, child-lot table, permit checklist, document-version
 * stack, cost-basis allocation, asking-price grid. One tab. One day, the
 * most important tab in the app."
 *
 * This v1 ships the child-lot table + parent rollup metrics + an inline
 * "Add lots" form. Permit checklist (SD-3), basis allocation (SD-4),
 * pricing grid (SD-5), and plans (SD-7) land in subsequent PRs.
 */

import { useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { Layers, PlusCircle, AlertTriangle, ArrowRight, ClipboardList, Clock, Trash2 } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useUserPermissions } from "@/hooks/use-organization";
import { useDeleteProperty } from "@/hooks/use-properties";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { PermitGateDetails, type GateUpdates, type PermitGate } from "@/components/parcels/permit-gate-details";
import { QueryErrorFor } from "@/components/query-error-state";
import { SubdivisionPlanEditor } from "@/components/parcels/subdivision-plan-editor";
import { BuildabilityScreenSection } from "@/components/parcels/buildability-screen";
import { SubdivisionDecisionDeskSection } from "@/components/parcels/subdivision-decision-desk";
import { Verbs } from "@/lib/labels";
import { todayForInput } from "@/lib/calendar-date";
import { formatDate } from "@/lib/format";

interface ChildLot {
  id: number;
  childLotNumber: string | null;
  apn: string;
  sizeAcres: string | null;
  status: string;
  listPrice: string | null;
  soldPrice: string | null;
  soldDate: string | null;
  buyerId: number | null;
  daysOnMarket: number | null;
  allocatedBasisCents: number | null;
  allocationMethod: string | null;
  /** The lot's own purchase price: a cost typed there wins over the split. */
  purchasePrice?: string | null;
  /** How the cost was made, in words: "6 of 100 acres". */
  costHow?: string | null;
  /** null while unsold. A null figure inside it was not recorded. */
  sale?: { priceCents: number | null; costCents: number | null; gainCents: number | null } | null;
}

interface SubdivisionResponse {
  parent: {
    id: number;
    apn: string;
    address: string | null;
    county: string;
    state: string;
    sizeAcres: string | null;
    purchasePrice: string | null;
    purchaseDate: string | null;
  };
  children: ChildLot[];
  metrics: {
    childCount: number;
    totalChildAcres: number;
    totalParentAcres: number | null;
    parentBasisCents: number | null;
    soldChildCount: number;
    soldWithoutPriceCount: number;
    soldProceedsCents: number;
    remainingChildCount: number;
    remainingChildAcres: number;
    /** The lots' part of the parcel's cost; the land not in a lot keeps the rest. */
    lotsCostCents?: number | null;
    keptLand?: KeptLand | null;
    blendedCostPerRemainingAcreCents: number | null;
    breakevenAtCurrentAskingCents: number | null;
    pipelineCounts: Record<string, number>;
  };
  /** What is missing or doesn't fit in the split of the cost, one sentence each. */
  costNotes?: string[];
}

interface KeptLand {
  acres: number;
  costCents: number;
  how: string;
}

function fmtUsdCents(cents: number | null): string {
  if (cents === null || cents === undefined) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(cents / 100);
}

function fmtUsdString(s: string | null): string {
  if (!s) return "—";
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}

function fmtAcres(s: string | number | null): string {
  if (s === null || s === undefined) return "—";
  const n = typeof s === "string" ? parseFloat(s) : s;
  if (!Number.isFinite(n)) return "—";
  return `${n.toFixed(2)} ac`;
}

function statusBadge(status: string): { label: string; tone: "default" | "secondary" | "outline" | "destructive" } {
  const s = status.toLowerCase();
  if (s === "sold") return { label: "Sold", tone: "secondary" };
  if (s === "under_contract") return { label: "Under contract", tone: "default" };
  if (s === "listed") return { label: "Listed", tone: "outline" };
  if (s === "owned") return { label: "Held", tone: "outline" };
  return { label: status, tone: "outline" };
}

export function SubdivisionTab({ parentParcelId }: { parentParcelId: number }) {
  const { toast } = useToast();
  const [showAdd, setShowAdd] = useState(false);
  const [removing, setRemoving] = useState<ChildLot | null>(null);
  const permissions = useUserPermissions().data?.permissions;
  const mayRemove = permissions?.canDeleteProperties === true;
  // The server refuses every change from a read-only member; the page says so first.
  const readOnly = permissions?.canEditProperties === false;
  const removeLot = useDeleteProperty();
  const [draftLots, setDraftLots] = useState<Array<{ childLotNumber: string; sizeAcres: string; listPrice: string }>>([
    { childLotNumber: "", sizeAcres: "", listPrice: "" },
  ]);

  const { data, isLoading, error } = useQuery<SubdivisionResponse>({
    queryKey: ["/api/parcels", parentParcelId, "subdivision"],
    queryFn: async () => {
      const res = await fetch(`/api/parcels/${parentParcelId}/subdivision`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const createLots = useMutation({
    mutationFn: async (lots: Array<{ childLotNumber: string; sizeAcres: number; listPrice?: number }>) => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch(`/api/parcels/${parentParcelId}/lots`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(csrfToken) },
        body: JSON.stringify({ lots, inheritFromParent: true }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (r) => {
      toast({ title: `${r.created.length} lot${r.created.length === 1 ? "" : "s"} created` });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "subdivision"] });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "basis-allocation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/lots/economics-summary"] });
      setShowAdd(false);
      setDraftLots([{ childLotNumber: "", sizeAcres: "", listPrice: "" }]);
    },
    onError: (err: any) => toast({ title: "Could not create lots", description: err.message, variant: "destructive" }),
  });

  const totalDraftAcres = useMemo(
    () => draftLots.reduce((sum, l) => sum + (parseFloat(l.sizeAcres) || 0), 0),
    [draftLots],
  );

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-32" />
        <Skeleton className="h-48" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <Card>
        <CardContent className="py-8 text-sm text-muted-foreground flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-acr-warn" aria-hidden="true" />
          Could not load subdivision data.
        </CardContent>
      </Card>
    );
  }

  const m = data.metrics;
  // Of the lots' part of the cost, as Breakeven beside it: the land kept is not being sold.
  const recovered = m.lotsCostCents ? ` (${Math.round((m.soldProceedsCents / m.lotsCostCents) * 100)}% recovered)` : "";
  // Proceeds are unknown for these lots, so nothing derived from the total is
  // stated as if it were complete.
  const unpriced = m.soldWithoutPriceCount;
  const unpricedNote = `Sold price not recorded on ${unpriced} lot${unpriced === 1 ? "" : "s"}`;
  const kept = m.keptLand && m.keptLand.acres > 0 ? m.keptLand : null;
  const lotsCostUnknown = m.childCount > 0 && m.parentBasisCents !== null && m.lotsCostCents === null;
  const costNotes = data.costNotes ?? [];

  return (
    <div className="space-y-4">
      {readOnly && <p className="text-sm text-muted-foreground" role="status">Your role can look at this subdivision but not change it.</p>}
      {/* Rollup metrics */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Layers className="w-4 h-4" aria-hidden="true" />
            Subdivision rollup
          </CardTitle>
          <CardDescription>
            Parent {fmtAcres(data.parent.sizeAcres)} → {m.childCount} child lot{m.childCount === 1 ? "" : "s"} ({fmtAcres(m.totalChildAcres)} cut)
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Tile label="Parent basis" value={fmtUsdCents(m.parentBasisCents)} sub={kept && m.lotsCostCents != null ? `${fmtUsdCents(m.lotsCostCents)} on the lots` : undefined} />
            {kept && <Tile label="Land not in a lot" value={fmtUsdCents(kept.costCents)} sub={`${kept.how}. Includes any roads and easements.`} />}
            <Tile
              label="Sold proceeds"
              value={unpriced > 0 && unpriced === m.soldChildCount ? "Not recorded" : fmtUsdCents(m.soldProceedsCents)}
              sub={unpriced > 0
                ? `${m.soldChildCount} of ${m.childCount} sold. ${unpricedNote}`
                : `${m.soldChildCount} of ${m.childCount} sold${recovered}`}
            />
            <Tile label="Cost / remaining acre" value={fmtUsdCents(m.blendedCostPerRemainingAcreCents)} sub={lotsCostUnknown ? "Not known yet" : fmtAcres(m.remainingChildAcres) + " left in lots" + (unpriced > 0 ? `. ${unpricedNote}` : "")} />
            <Tile
              label="Breakeven gap"
              value={fmtUsdCents(m.breakevenAtCurrentAskingCents)}
              sub={unpriced > 0 ? unpricedNote : lotsCostUnknown ? "Not known yet" : m.childCount === 0 ? "No lots yet" : m.breakevenAtCurrentAskingCents !== null && m.breakevenAtCurrentAskingCents <= 0 ? "above breakeven at asking" : "still below breakeven"}
              tone={m.breakevenAtCurrentAskingCents !== null && m.breakevenAtCurrentAskingCents <= 0 ? "pos" : "warn"}
            />
          </div>
          {costNotes.length > 0 && (
            <ul className="space-y-1 text-xs text-muted-foreground" data-testid="lot-cost-notes">
              {costNotes.map((note) => <li key={note}>{note}</li>)}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* Pipeline counts */}
      {Object.keys(m.pipelineCounts).length > 0 && (
        <div className="flex flex-wrap gap-2">
          {Object.entries(m.pipelineCounts).map(([status, count]) => {
            const b = statusBadge(status);
            return (
              <Badge key={status} variant={b.tone}>
                {b.label}: {count}
              </Badge>
            );
          })}
        </div>
      )}

      {/* Child lots */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle className="text-base">Child lots</CardTitle>
            <CardDescription>One row per recorded child lot.</CardDescription>
          </div>
          <Button size="sm" variant="outline" disabled={readOnly} onClick={() => setShowAdd((v) => !v)}>
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {showAdd ? "Cancel" : "Add lots"}
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {showAdd && (
            <div className="border border-dashed rounded-md p-3 space-y-3 bg-muted/30">
              <p className="text-xs text-muted-foreground">
                Bulk add. County / state / zoning inherit from the parent. Acreage required; pricing optional.
              </p>
              <div className="space-y-2">
                {draftLots.map((d, idx) => (
                  <div key={idx} className="grid grid-cols-3 gap-2">
                    <div>
                      <Label className="text-xs" htmlFor={`draft-lot-${idx}-number`}>Lot #</Label>
                      <Input
                        id={`draft-lot-${idx}-number`}
                        value={d.childLotNumber}
                        onChange={(e) => {
                          const next = [...draftLots]; next[idx] = { ...next[idx], childLotNumber: e.target.value }; setDraftLots(next);
                        }}
                        placeholder="Lot 1"
                        className="h-8"
                      />
                    </div>
                    <div>
                      <Label className="text-xs" htmlFor={`draft-lot-${idx}-acres`}>Acres</Label>
                      <Input
                        id={`draft-lot-${idx}-acres`}
                        type="number"
                        step="0.01"
                        value={d.sizeAcres}
                        onChange={(e) => {
                          const next = [...draftLots]; next[idx] = { ...next[idx], sizeAcres: e.target.value }; setDraftLots(next);
                        }}
                        placeholder="2.5"
                        className="h-8"
                      />
                    </div>
                    <div>
                      <Label className="text-xs" htmlFor={`draft-lot-${idx}-price`}>List price (optional)</Label>
                      <Input
                        id={`draft-lot-${idx}-price`}
                        type="number"
                        value={d.listPrice}
                        onChange={(e) => {
                          const next = [...draftLots]; next[idx] = { ...next[idx], listPrice: e.target.value }; setDraftLots(next);
                        }}
                        placeholder="55000"
                        className="h-8"
                      />
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDraftLots((d) => [...d, { childLotNumber: "", sizeAcres: "", listPrice: "" }])}
                >
                  + another row
                </Button>
                <p className="text-xs text-muted-foreground">
                  {totalDraftAcres > 0
                    ? `${totalDraftAcres.toFixed(2)} ac (${
                        data.parent.sizeAcres
                          ? `${((totalDraftAcres / parseFloat(data.parent.sizeAcres)) * 100).toFixed(0)}% of parent`
                          : ""
                      })`
                    : ""}
                </p>
                <Button
                  size="sm"
                  disabled={createLots.isPending || draftLots.some((d) => !d.childLotNumber || !parseFloat(d.sizeAcres))}
                  onClick={() => {
                    createLots.mutate(
                      draftLots.map((d) => ({
                        childLotNumber: d.childLotNumber.trim(),
                        sizeAcres: parseFloat(d.sizeAcres),
                        listPrice: d.listPrice ? parseFloat(d.listPrice) : undefined,
                      })),
                    );
                  }}
                >
                  {Verbs.CREATE} {draftLots.length} lot{draftLots.length === 1 ? "" : "s"}
                </Button>
              </div>
            </div>
          )}

          {data.children.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">
              No child lots yet. Add lots above once the plat is recorded (or earlier, with placeholder APNs).
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-muted-foreground border-b border-border">
                    <th className="px-2 py-2 text-left font-medium">Lot</th>
                    <th className="px-2 py-2 text-left font-medium">APN</th>
                    <th className="px-2 py-2 text-right font-medium">Acres</th>
                    <th className="px-2 py-2 text-left font-medium">Status</th>
                    <th className="px-2 py-2 text-right font-medium">List</th>
                    <th className="px-2 py-2 text-right font-medium">Sold</th>
                    <th className="px-2 py-2 text-right font-medium">Basis</th>
                    <th className="px-2 py-2 text-right font-medium">DOM</th>
                    <th className="px-2 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {data.children.map((c) => {
                    const b = statusBadge(c.status);
                    return (
                      <tr key={c.id} className="border-b border-border/40">
                        <td className="px-2 py-2 font-medium">{c.childLotNumber ?? "—"}</td>
                        <td className="px-2 py-2 text-xs font-mono text-muted-foreground truncate max-w-[8rem]">{c.apn}</td>
                        <td className="px-2 py-2 text-right">{fmtAcres(c.sizeAcres)}</td>
                        <td className="px-2 py-2"><Badge variant={b.tone}>{b.label}</Badge></td>
                        <td className="px-2 py-2 text-right">{fmtUsdString(c.listPrice)}</td>
                        <td className="px-2 py-2 text-right">{c.status === "sold" && !c.soldPrice ? "Not recorded" : fmtUsdString(c.soldPrice)}</td>
                        <td className="px-2 py-2 text-right text-muted-foreground">{fmtUsdCents(c.allocatedBasisCents)}</td>
                        <td className="px-2 py-2 text-right text-muted-foreground">{c.daysOnMarket ?? "—"}</td>
                        <td className="px-2 py-2 text-right whitespace-nowrap">
                          <a href={`/parcels/${c.id}`} className="text-primary inline-flex items-center text-xs gap-1">
                            Open <ArrowRight className="w-3 h-3" aria-hidden="true" />
                          </a>
                          {mayRemove && c.status !== "sold" && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="ml-1 h-8 w-8"
                              aria-label={`Remove lot ${c.childLotNumber ?? c.apn}`}
                              onClick={() => setRemoving(c)}
                            >
                              <Trash2 className="w-4 h-4" aria-hidden="true" />
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove lot ${removing?.childLotNumber ?? removing?.apn ?? ""}?`}
        description={`It leaves this subdivision and your properties, and can't be brought back.${
          data.children.some((c) => c.allocatedBasisCents !== null) ? " Its acres go back to the land not in a lot, and the cost is split again." : ""
        }`}
        confirmLabel="Remove lot"
        isLoading={removeLot.isPending}
        onConfirm={() => {
          if (!removing) return;
          removeLot.mutate(removing.id, {
            onSettled: () => {
              setRemoving(null);
              queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId] });
            },
          });
        }}
      />

      {/* Subdivision V1 Legs 1–2: the buildability screen and lot-yield estimate — the intake gate, ahead of permits, basis and plans */}
      <BuildabilityScreenSection parentParcelId={parentParcelId} />

      {/* Subdivision V1 Leg 4: the decision desk — preview a stated scenario, record pursue / pass with a review date, entitlement path */}
      <SubdivisionDecisionDeskSection parentParcelId={parentParcelId} />

      {/* Permit checklists (SD-3) */}
      <PermitChecklistsSection parentParcelId={parentParcelId} readOnly={readOnly} />

      {/* Cost-basis allocation (SD-4) */}
      <BasisAllocationSection
        readOnly={readOnly}
        parentParcelId={parentParcelId}
        parentBasisCents={data.metrics.parentBasisCents}
        children={data.children}
      />

      {/* SD-7: subdivision plans (A/B) */}
      <SubdivisionPlansSection parentParcelId={parentParcelId} readOnly={readOnly} />

      {/* SD-5: pricing grid link */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Asking-price grid</CardTitle>
          <CardDescription>
            Define premium rules (corner +10%, frontage &gt; 150ft +8%, water +15%, …)
            and apply them across every child lot.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <a
            href={`/lot-pricing?parcelId=${parentParcelId}`}
            className="text-sm text-primary inline-flex items-center gap-1"
          >
            Open pricing rules editor <ArrowRight className="w-3 h-3" aria-hidden="true" />
          </a>
        </CardContent>
      </Card>
    </div>
  );
}

// ---------- SD-3: permit checklists section ----------

interface PermitChecklist {
  id: string;
  title: string | null;
  countyState: string;
  countyName: string;
  templateKey: string | null;
  completedAt: string | null;
  completedCount: number;
  stalledCount: number;
  gates: PermitGate[];
}

interface PermitTemplate {
  templateKey: string;
  state: string;
  county: string;
  description: string;
  gateCount: number;
}

const GATE_STATUS_OPTIONS = [
  "not_started", "submitted", "in_review", "approved", "rejected", "on_hold", "skipped",
] as const;

function gateBadge(status: string): { label: string; tone: "default" | "secondary" | "outline" | "destructive" } {
  if (status === "approved") return { label: "Approved", tone: "secondary" };
  if (status === "submitted") return { label: "Submitted", tone: "default" };
  if (status === "in_review") return { label: "In review", tone: "default" };
  if (status === "rejected") return { label: "Rejected", tone: "destructive" };
  if (status === "on_hold") return { label: "On hold", tone: "destructive" };
  if (status === "skipped") return { label: "N/A", tone: "outline" };
  return { label: "Not started", tone: "outline" };
}

function PermitChecklistsSection({ parentParcelId, readOnly }: { parentParcelId: number; readOnly: boolean }) {
  const { toast } = useToast();
  const [detailsOf, setDetailsOf] = useState<string | null>(null);
  const [templateKey, setTemplateKey] = useState<string>("");

  const checklists = useQuery<{ checklists: PermitChecklist[] }>({
    queryKey: ["/api/parcels", parentParcelId, "permits"],
    queryFn: async () => {
      const res = await fetch(`/api/parcels/${parentParcelId}/permits`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const templates = useQuery<{ templates: PermitTemplate[] }>({
    queryKey: ["/api/permit-templates"],
    queryFn: async () => {
      const res = await fetch("/api/permit-templates", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const createChecklist = useMutation({
    mutationFn: async (key: string) => {
      const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "");
      const res = await fetch(`/api/parcels/${parentParcelId}/permits`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify({ templateKey: key }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Permit checklist created" });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "permits"] });
      setTemplateKey("");
    },
    onError: (err: any) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  const updateGate = useMutation({
    mutationFn: async (vars: { gateId: string; updates: GateUpdates; closes?: boolean }) => {
      const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "");
      const res = await fetch(`/api/permit-gates/${vars.gateId}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify(vars.updates),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (_gate, { closes }) => {
      if (closes) setDetailsOf(null);
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "permits"] });
      // What is stalled is also counted on /permits and on Today.
      queryClient.invalidateQueries({ queryKey: ["/api/permits/stalled"] });
      queryClient.invalidateQueries({ queryKey: ["/api/subdivider/dashboard"] });
    },
    onError: (err: any) => toast({ title: "Could not update gate", description: err.message, variant: "destructive" }),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ClipboardList className="w-4 h-4" aria-hidden="true" />
          Permit checklists
        </CardTitle>
        <CardDescription>
          Each county's subdivision steps. Add the date you expect each one back,
          and it shows as stalled here and on the Permits page once that day comes.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {checklists.isLoading ? (
          <Skeleton className="h-24" />
        ) : checklists.data && checklists.data.checklists.length > 0 ? (
          <div className="space-y-4">
            {checklists.data.checklists.map((cl) => (
              <div key={cl.id} className="border rounded-md p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <p className="text-sm font-medium">{cl.title ?? `${cl.countyName}, ${cl.countyState}`}</p>
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {cl.completedCount} / {cl.gates.length} done
                    </Badge>
                    {cl.stalledCount > 0 && (
                      <Badge variant="destructive" className="text-xs">
                        {cl.stalledCount} stalled
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="text-muted-foreground border-b border-border/60">
                        <th className="px-2 py-1 text-left font-medium w-12">#</th>
                        <th className="px-2 py-1 text-left font-medium">Gate</th>
                        <th className="px-2 py-1 text-left font-medium">Status</th>
                        <th className="px-2 py-1 text-left font-medium">Submitted</th>
                        <th className="px-2 py-1 text-left font-medium">Expected back</th>
                        <th className="px-2 py-1"><span className="sr-only">Details</span></th>
                      </tr>
                    </thead>
                    <tbody>
                      {cl.gates.map((g) => {
                        const b = gateBadge(g.status);
                        const stalled = g.stalled === true;
                        const waiting = g.status === "submitted" || g.status === "in_review";
                        return (
                          <tr key={g.id} className="border-b border-border/40">
                            <td className="px-2 py-1 text-muted-foreground">{g.sequence}</td>
                            <td className="px-2 py-1">
                              <span className="font-medium">{g.label}</span>
                              {g.feeCents !== null && (
                                <span className="text-muted-foreground ml-2">${(g.feeCents / 100).toLocaleString()}</span>
                              )}
                            </td>
                            <td className="px-2 py-1">
                              <Select
                                value={g.status}
                                disabled={readOnly}
                                onValueChange={(next) => {
                                  const updates: GateUpdates = { status: next };
                                  if (next === "submitted" && !g.submittedAt) {
                                    updates.submittedAt = todayForInput();
                                  }
                                  if (next === "approved" && !g.completedAt) {
                                    updates.completedAt = todayForInput();
                                  }
                                  updateGate.mutate({ gateId: g.id, updates });
                                  // Without this date nothing can say whether it is late.
                                  if (next === "submitted" && !g.expectedReturnAt) setDetailsOf(g.id);
                                }}
                              >
                                <SelectTrigger className="h-7 w-[140px] text-xs" aria-label={`Status of ${g.label}`}>
                                  <SelectValue>
                                    <Badge variant={b.tone} className="text-xs">{b.label}</Badge>
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectContent>
                                  {GATE_STATUS_OPTIONS.map((s) => (
                                    <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </td>
                            <td className="px-2 py-1 text-muted-foreground">{g.submittedAt ?? "—"}</td>
                            <td className={`px-2 py-1 ${stalled ? "text-acr-warning font-semibold" : "text-muted-foreground"}`}>
                              {g.expectedReturnAt ?? (waiting ? "No date yet" : "—")}
                              {stalled && (
                                <span className="ml-1 inline-flex items-center"><Clock className="w-3 h-3" aria-hidden="true" /></span>
                              )}
                            </td>
                            <td className="px-2 py-1 text-right">
                              {!readOnly && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs"
                                  aria-label={`${waiting && !g.expectedReturnAt ? "Add date" : "Details"} for ${g.label}`}
                                  onClick={() => setDetailsOf(detailsOf === g.id ? null : g.id)}
                                >
                                  {waiting && !g.expectedReturnAt ? "Add date" : "Details"}
                                </Button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {cl.gates.filter((g) => g.id === detailsOf).map((g) => (
                  <PermitGateDetails
                    key={g.id}
                    gate={g}
                    isSaving={updateGate.isPending}
                    onSave={(updates) => updateGate.mutate({ gateId: g.id, updates, closes: true })}
                    onClose={() => setDetailsOf(null)}
                  />
                ))}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground py-3">
            No permit checklists yet. Pick a county template below to instantiate one.
          </p>
        )}

        <div className="flex items-end gap-2 pt-2 border-t border-border/40">
          <div className="flex-1">
            <Label className="text-xs">Add checklist from template</Label>
            <Select value={templateKey} onValueChange={setTemplateKey}>
              <SelectTrigger className="h-9 text-xs">
                <SelectValue placeholder="Pick a template…" />
              </SelectTrigger>
              <SelectContent>
                {templates.data?.templates.map((t) => (
                  <SelectItem key={t.templateKey} value={t.templateKey}>
                    {t.state === "*" ? "Generic" : `${t.county}, ${t.state}`} — {t.gateCount} gates
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            disabled={readOnly || !templateKey || createChecklist.isPending}
            onClick={() => createChecklist.mutate(templateKey)}
          >
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {Verbs.CREATE}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------- SD-4: cost-basis allocation section ----------

interface AllocationRow {
  id: string;
  childParcelId: number;
  method: string;
  numerator: string;
  denominator: string;
  sharePct: string;
  allocatedBasisCents: number;
  /** "6 of 100 acres" */
  how?: string | null;
  /** The lot sold with this cost, so it is not split again. */
  sold?: boolean;
}

type SplitMethod = "acreage" | "frontage" | "appraisal" | "override";

/** What a person types for each lot, for the methods that need a figure. */
const FIGURES: Record<Exclude<SplitMethod, "acreage">, { hint: string; name: string; placeholder: string; field: string }> = {
  frontage: { hint: "Road frontage in feet per lot. CPAs often prefer this for road-front lots.", name: "Frontage feet", placeholder: "ft", field: "frontages" },
  appraisal: { hint: "Appraised value per lot (dollars). Each lot takes its part of the total.", name: "Appraisal", placeholder: "$", field: "appraisals" },
  override: { hint: "Each lot's share of the lots' part, as a decimal (e.g. 0.15 = 15%). Total must equal 1.0.", name: "Override share", placeholder: "0.0833", field: "overrides" },
};

interface CostTable {
  /** How the cost is split now; null when it never was. */
  method?: SplitMethod | null;
  /** What was typed for that method, by lot. */
  figures?: Record<string, number>;
  allocations: AllocationRow[];
  keptLand?: KeptLand | null;
  notes?: string[];
}

function BasisAllocationSection({
  parentParcelId,
  parentBasisCents,
  children,
  readOnly,
}: {
  parentParcelId: number;
  parentBasisCents: number | null;
  children: ChildLot[];
  readOnly: boolean;
}) {
  const { toast } = useToast();
  // Null until the person picks: the saved method and its figures are what opens.
  const [picked, setPicked] = useState<SplitMethod | null>(null);
  /** What was typed here, by method and then by lot. */
  const [typed, setTyped] = useState<Partial<Record<SplitMethod, Record<string, string>>>>({});

  const allocs = useQuery<CostTable>({
    queryKey: ["/api/parcels", parentParcelId, "basis-allocation"],
    queryFn: async () => {
      const res = await fetch(`/api/parcels/${parentParcelId}/basis-allocation`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const allocByChild = useMemo(() => {
    const m = new Map<number, AllocationRow>();
    for (const a of allocs.data?.allocations ?? []) m.set(a.childParcelId, a);
    return m;
  }, [allocs.data]);

  // A cost typed on the lot, or the one its sale was shown with, is not split again.
  const splitting = children.filter((c) => !c.purchasePrice && !allocByChild.get(c.id)?.sold);
  const method = picked ?? allocs.data?.method ?? "acreage";
  const savedFigures = allocs.data?.method === method ? allocs.data.figures : undefined;
  const figureOf = (c: ChildLot): string => typed[method]?.[String(c.id)] ?? String(savedFigures?.[String(c.id)] ?? "");
  const asks = method === "acreage" ? null : FIGURES[method];
  const blank = asks ? splitting.filter((c) => figureOf(c).trim() === "") : [];
  // Override shares must sum to ~1.0; surface a live total for the operator.
  const overrideSum = method === "override" ? splitting.reduce((s, c) => s + (parseFloat(figureOf(c)) || 0), 0) : 1;
  const kept = allocs.data?.keptLand && allocs.data.keptLand.acres > 0 ? allocs.data.keptLand : null;

  const allocate = useMutation({
    mutationFn: async () => {
      const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "");
      const body: Record<string, unknown> = { method };
      if (asks) body[asks.field] = Object.fromEntries(splitting.map((c) => [String(c.id), Number(figureOf(c))]));
      const res = await fetch(`/api/parcels/${parentParcelId}/basis-allocation`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Basis allocated", description: `Method: ${method}` });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "basis-allocation"] });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "subdivision"] });
    },
    onError: (err: any) => toast({ title: "Could not allocate", description: err.message, variant: "destructive" }),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Basis allocation (COGS at sale)</CardTitle>
        <CardDescription>
          Splits the parcel's purchase price by acres. Land not in a lot keeps its
          share, and the method you pick divides the lots' part. A purchase price
          typed on a lot is used as it is, and a sold lot keeps the cost it sold with.
          Check the method with your accountant before using it on a tax return.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {parentBasisCents === null ? (
          <p className="text-sm text-muted-foreground">
            Add a purchase price on the parent parcel before allocating basis.
          </p>
        ) : children.length === 0 ? (
          <p className="text-sm text-muted-foreground">Add child lots first.</p>
        ) : (
          <>
            <div className="flex items-end gap-2">
              <div>
                <Label className="text-xs" htmlFor="basis-method">Method</Label>
                <Select value={method} onValueChange={(v) => setPicked(v as SplitMethod)} disabled={!allocs.isSuccess}>
                  <SelectTrigger id="basis-method" className="h-9 w-[180px] text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="acreage">Acreage (default)</SelectItem>
                    <SelectItem value="frontage">Frontage (road feet)</SelectItem>
                    <SelectItem value="appraisal">Appraisal (per-lot value)</SelectItem>
                    <SelectItem value="override">Override (typed shares)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                size="sm"
                onClick={() => allocate.mutate()}
                disabled={
                  readOnly || !allocs.isSuccess || allocate.isPending || blank.length > 0 ||
                  Math.abs(overrideSum - 1) > 0.001
                }
              >
                {allocs.data?.allocations.length ? "Re-allocate" : "Allocate"} basis
              </Button>
            </div>

            {allocs.isError && <QueryErrorFor q={allocs} what="how this parcel's cost is split now" />}
            {asks && allocs.isSuccess && (
              <div className="rounded-md border border-border/60 p-2">
                <p className="text-xs text-muted-foreground mb-2">{asks.hint}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {splitting.map((c) => (
                    <div key={c.id} className="flex items-center gap-2">
                      <Label className="text-xs w-24 shrink-0" htmlFor={`basis-figure-${c.id}`}>{c.childLotNumber ?? c.apn}</Label>
                      <Input
                        id={`basis-figure-${c.id}`}
                        type="number"
                        min="0"
                        max={method === "override" ? "1" : undefined}
                        step="any"
                        inputMode="decimal"
                        className="h-8 text-xs"
                        value={figureOf(c)}
                        onChange={(e) => setTyped((t) => ({ ...t, [method]: { ...t[method], [String(c.id)]: e.target.value } }))}
                        placeholder={asks.placeholder}
                        aria-label={`${asks.name} for lot ${c.childLotNumber ?? c.apn}`}
                      />
                    </div>
                  ))}
                </div>
                {blank.length > 0 && (
                  <p className="text-xs mt-2 text-acr-warning" data-testid="basis-blank">
                    Enter a figure for lot {blank.map((c) => c.childLotNumber ?? c.apn).join(", ")}. A blank is not counted as 0.
                  </p>
                )}
                {method === "override" && (
                  <p className={`text-xs mt-2 ${Math.abs(overrideSum - 1) > 0.001 ? "text-acr-warning" : "text-acr-pos"}`}>
                    Total share: {overrideSum.toFixed(4)} {Math.abs(overrideSum - 1) > 0.001 ? "(must be 1.0000)" : "✓"}
                  </p>
                )}
              </div>
            )}

            {allocs.data && allocs.data.allocations.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-muted-foreground border-b border-border/60">
                      <th className="px-2 py-1 text-left font-medium">Lot</th>
                      <th className="px-2 py-1 text-left font-medium">Share</th>
                      <th className="px-2 py-1 text-right font-medium">Allocated basis</th>
                      <th className="px-2 py-1 text-right font-medium">Sale</th>
                      <th className="px-2 py-1 text-right font-medium">Gain</th>
                    </tr>
                  </thead>
                  <tbody>
                    {children.map((c) => {
                      const a = allocByChild.get(c.id);
                      const gain = c.sale?.gainCents ?? null;
                      return (
                        <tr key={c.id} className="border-b border-border/40">
                          <td className="px-2 py-1 font-medium">{c.childLotNumber ?? c.apn}</td>
                          <td className="px-2 py-1 text-left text-muted-foreground">{a ? a.how ?? `${(parseFloat(a.sharePct) * 100).toFixed(2)}%` : "—"}</td>
                          <td className="px-2 py-1 text-right">{fmtUsdCents(a?.allocatedBasisCents ?? null)}</td>
                          <td className="px-2 py-1 text-right">{c.sale && c.sale.priceCents === null ? "Not recorded" : fmtUsdCents(c.sale?.priceCents ?? null)}</td>
                          <td className={`px-2 py-1 text-right ${gain != null && gain > 0 ? "text-acr-pos" : gain != null && gain < 0 ? "text-acr-neg" : ""}`}>
                            {gain != null ? fmtUsdCents(gain) : "—"}
                          </td>
                        </tr>
                      );
                    })}
                    {kept && (
                      <tr data-testid="row-kept-land">
                        <td className="px-2 py-1 font-medium">Land not in a lot</td>
                        <td className="px-2 py-1 text-left text-muted-foreground">{kept.how}</td>
                        <td className="px-2 py-1 text-right">{fmtUsdCents(kept.costCents)}</td>
                        <td className="px-2 py-1 text-right">—</td>
                        <td className="px-2 py-1 text-right">—</td>
                      </tr>
                    )}
                  </tbody>
                </table>
                {children.some((c) => c.sale && c.sale.gainCents === null) && (
                  <p className="text-xs text-muted-foreground mt-2">
                    A sold lot shows a gain once it has both a sold price and allocated basis.
                  </p>
                )}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

// ---------- SD-7: subdivision plans section ----------

interface PlanDrawing {
  id: string;
  name: string;
  versionNumber: number;
  lotCount: number;
  roadCount: number;
  /** Null when there is no lot, or one that can't be measured. The same for roads. */
  totalAcres: number | null;
  totalRoadFeet: number | null;
  updatedAt: string;
}

interface SubdivisionPlanRow extends PlanDrawing {
  status: string;
  notes: string | null;
  /** The drawings this plan had before, newest first. */
  versions: PlanDrawing[];
}

function drawingText(p: PlanDrawing): string {
  if (p.lotCount === 0 && p.roadCount === 0) return "Nothing drawn yet";
  const parts = [`${p.lotCount} lot${p.lotCount === 1 ? "" : "s"}`];
  if (p.lotCount > 0) parts.push(p.totalAcres === null ? "acres not measured" : `${p.totalAcres.toFixed(2)} ac`);
  if (p.roadCount > 0) parts.push(p.totalRoadFeet === null ? "road not measured" : `${p.totalRoadFeet.toLocaleString("en-US")} ft road`);
  return parts.join(" · ");
}

const PLAN_STATUS_OPTIONS = [
  "draft", "engineer_review", "county_submitted", "recorded", "abandoned",
] as const;

function planStatusBadge(s: string): "default" | "secondary" | "outline" | "destructive" {
  if (s === "recorded") return "secondary";
  if (s === "abandoned") return "destructive";
  if (s === "county_submitted") return "default";
  return "outline";
}

function SubdivisionPlansSection({ parentParcelId, readOnly }: { parentParcelId: number; readOnly: boolean }) {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [versionsOf, setVersionsOf] = useState<string | null>(null);

  const plans = useQuery<{ plans: SubdivisionPlanRow[] }>({
    queryKey: ["/api/parcels", parentParcelId, "plans"],
    queryFn: async () => {
      const res = await fetch(`/api/parcels/${parentParcelId}/plans`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const csrf = () => decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "");

  const createPlan = useMutation({
    mutationFn: async (name: string) => {
      const res = await fetch(`/api/parcels/${parentParcelId}/plans`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf() },
        body: JSON.stringify({ name, status: "draft" }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Plan created" });
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", parentParcelId, "plans"] });
      setNewName("");
    },
    onError: (err: any) => toast({ title: "Failed", description: err.message, variant: "destructive" }),
  });

  // Optimistic plan-status flip — Select shows new state instantly in
  // every cached plans list. Rolls back if the PATCH fails.
  const updateStatus = useOptimisticUpdate<{ id: string; status: string; parentParcelId: number }>({
    mutationFn: async ({ id, status }) => {
      const res = await fetch(`/api/plans/${id}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf() },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
    listKeys: [({ parentParcelId: ppid }) => ["/api/parcels", ppid, "plans"]],
    getId: ({ id }) => id,
    buildPatch: ({ status }) => ({ status }),
    successToast: false,
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Subdivision plans (A/B)</CardTitle>
        <CardDescription>
          Save multiple lot configurations per parent parcel (e.g. "Plan A — 12 lots,"
          "Plan B — 8 lots, two estate"). When you save a changed drawing, the one
          before it is kept as an earlier version you can open.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {plans.isLoading ? (
          <Skeleton className="h-20" />
        ) : plans.data && plans.data.plans.length > 0 ? (
          <div className="space-y-2">
            {plans.data.plans.map((p) => (
              <div key={p.id} className="border rounded-md p-2 text-sm" data-testid={`plan-${p.id}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-medium">{p.name} <span className="text-xs text-muted-foreground">v{p.versionNumber}</span></p>
                    <p className="text-xs text-muted-foreground">{drawingText(p)}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {p.versions.length > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs"
                        aria-expanded={versionsOf === p.id}
                        onClick={() => setVersionsOf(versionsOf === p.id ? null : p.id)}
                      >
                        Earlier versions ({p.versions.length})
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => setEditingPlanId(editingPlanId === p.id ? null : p.id)}
                    >
                      {editingPlanId === p.id ? "Close map" : readOnly ? "Open map" : "Edit on map"}
                    </Button>
                    <Select value={p.status} disabled={readOnly} onValueChange={(s) => updateStatus.mutate({ id: p.id, status: s, parentParcelId })}>
                      <SelectTrigger className="h-7 w-[160px] text-xs" aria-label={`Status of ${p.name}`}>
                        <SelectValue>
                          <Badge variant={planStatusBadge(p.status)} className="text-xs">{p.status.replace(/_/g, " ")}</Badge>
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {PLAN_STATUS_OPTIONS.map((s) => <SelectItem key={s} value={s}>{s.replace(/_/g, " ")}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                {versionsOf === p.id && (
                  <ul className="mt-2 space-y-1 border-t border-border/40 pt-2">
                    {p.versions.map((v) => (
                      <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="text-muted-foreground">
                          v{v.versionNumber}, saved {formatDate(v.updatedAt)} · {drawingText(v)}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          aria-label={`${editingPlanId === v.id ? "Close" : "Open"} version ${v.versionNumber} of ${p.name}`}
                          onClick={() => setEditingPlanId(editingPlanId === v.id ? null : v.id)}
                        >
                          {editingPlanId === v.id ? "Close map" : "Open"}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No plans yet.</p>
        )}

        {/* CT-2: mapbox-gl-draw editor renders inline when a plan is opened. */}
        {editingPlanId && <SubdivisionPlanEditor key={editingPlanId} planId={editingPlanId} readOnly={readOnly} />}

        <div className="flex gap-2 pt-2 border-t border-border/40">
          <Input
            aria-label="New subdivision plan name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Plan A — 12 lots"
            className="h-9"
          />
          <Button size="sm" disabled={readOnly || !newName.trim() || createPlan.isPending} onClick={() => createPlan.mutate(newName.trim())}>
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" /> Create plan
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Create a plan, then open it with "Edit on map" to draw its lots and roads.
        </p>
      </CardContent>
    </Card>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "pos" | "warn" }) {
  const toneClass = tone === "pos" ? "text-acr-pos" : tone === "warn" ? "text-acr-warning" : "";
  return (
    <Card className="p-3">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`text-xl font-semibold tracking-tight mt-1 ${toneClass}`}>{value}</div>
      {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
    </Card>
  );
}
