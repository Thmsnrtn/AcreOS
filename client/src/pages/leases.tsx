/**
 * /leases — lease list (BH-2).
 *
 * Renewal-as-addendum lineage tracked via parent_lease_id; status flips
 * to 'renewed' when superseded.
 *
 * UNIT LABEL (BH-9). The free-text field is unchanged in shape, but it is no
 * longer inert: POST /api/leases now find-or-creates the `rental_units` row for
 * (org, property, label) and links the lease to it, so a lease entered here
 * finally reaches the occupancy denominator. Two consequences for this form:
 *
 *   1. The label is the unit's IDENTITY, so " 3B" and "3B" would be two
 *      different units on one building. The server trims, and the datalist
 *      below offers the property's existing labels so the operator picks the
 *      one that already exists instead of typing a near-miss.
 *   2. Leaving it blank is a real answer — the whole property is the rentable
 *      slot (the SFR case), matching migration 0219's 'Whole property' unit.
 *   3. The KIND of slot is now an explicit choice on the form. Every unit born
 *      from a lease used to be a 'unit' — including a mobile-home park's ground
 *      leases, which are PADS. The discriminator existed in the schema and no
 *      write site in the product ever set it to anything else.
 *
 * ACTIVATION (S-04). A lease created here starts as a draft, and a draft is
 * read by NOTHING downstream: rent-charge generation takes only
 * active/pending_signature leases, the expiry scan takes only active ones,
 * and the deposit clock resolves only once a tenancy's lifecycle moves.
 * Leases used to sit in draft forever because no client called the routes
 * that move one. Each draft / pending-signature row below now carries the
 * two calls that end that: POST /api/leases/:id/tenants (attach) and
 * POST /api/leases/:id/activate (the server transition into `active`,
 * guarded server-side — no tenant, no activation), and a banner says
 * plainly that a draft runs no charges and no clocks until then.
 *
 * UNITS TAB. This page now has two tabs: Leases and Units. The units surface
 * (client/src/components/rentals/units-panel.tsx) is a TAB here rather than a
 * route of its own because "no new top-level nav entries EVER" is a standing
 * founder hard-stop and the customer nav is exactly five doors — a new surface
 * hangs off an existing one. `/leases` is the right host: it is the page that
 * already speaks in unit labels and already reads the units endpoint.
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link, useSearch } from "wouter";
import { FileText, PlusCircle } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorState } from "@/components/query-error-state";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { getErrorMessage, getErrorTitle } from "@/lib/error-utils";
import { UnitsPanel } from "@/components/rentals/units-panel";
import { ExpensesPanel } from "@/components/rentals/expenses-panel";
import { T12Workspace } from "@/components/rentals/t12-workspace";
import { BookingsPanel } from "@/components/rentals/bookings-panel";
import { CommercialPanel } from "@/components/rentals/commercial-panel";
import { useOrganization } from "@/hooks/use-organization";
import { UNIT_KIND_OPTIONS, unitVocabulary } from "@shared/rental/unitInventory";
import type { RentalUnitKind } from "@shared/schema";

interface Lease {
  id: string;
  propertyId: number;
  unitLabel: string | null;
  status: string;
  startDate: string;
  endDate: string | null;
  monthlyRentCents: number;
  isSection8: boolean;
  state: string;
  versionNumber: number;
}

interface RentalUnit {
  id: string;
  label: string;
  kind: string;
  status: string;
  activeLeaseCount: number;
}

interface Tenant {
  id: string;
  firstName: string | null;
  lastName: string | null;
  isEntity: boolean;
  companyName: string | null;
  status: string;
}

function tenantName(t: Tenant): string {
  if (t.isEntity) return t.companyName ?? "Company tenant";
  return [t.firstName, t.lastName].filter(Boolean).join(" ") || "Unnamed tenant";
}

/** Statuses a lease can be activated FROM (mirrors shared/rental/leaseActivation.ts). */
const ACTIVATABLE_STATUSES = new Set(["draft", "pending_signature"]);

const STATUSES = ["draft", "pending_signature", "active", "ended", "terminated", "renewed"] as const;

function fmtUsd(c: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(c / 100);
}

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

function statusTone(s: string): "default" | "secondary" | "outline" | "destructive" {
  if (s === "active") return "secondary";
  if (s === "terminated") return "destructive";
  if (s === "renewed" || s === "ended") return "outline";
  return "default";
}

export default function LeasesPage() {
  useDocumentTitle("Leases — AcreOS");
  const { toast } = useToast();
  // `?tab=units` deep-links the inventory surface — the occupancy refusal
  // ("no units modelled") points an operator straight here.
  const search = useSearch();
  const initialTab = new URLSearchParams(search).get("tab") === "units" ? "units" : "leases";
  const deepLinkedProperty = Number(new URLSearchParams(search).get("propertyId"));
  const initialUnitsProperty = Number.isInteger(deepLinkedProperty) && deepLinkedProperty > 0 ? deepLinkedProperty : null;
  const [tab, setTab] = useState<string>(initialTab);
  // Commercial orgs only — the same businessType signal rent-roll and the
  // contractual late-fee guard read (W2-COMMERCIAL).
  const { data: org } = useOrganization();
  const isCommercial = (org?.onboardingData as { businessType?: string } | null)?.businessType === "commercial";
  const [showCreate, setShowCreate] = useState(false);
  const [propertyId, setPropertyId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [rent, setRent] = useState("");
  const [securityDeposit, setSecurityDeposit] = useState("");
  const [state, setState] = useState("TX");
  const [unitLabel, setUnitLabel] = useState("");
  // unit | pad | suite for the slot this lease find-or-creates. Applied on
  // CREATE only server-side, so leasing an existing pad never resets it.
  const [unitKind, setUnitKind] = useState<RentalUnitKind>("unit");
  const [isSection8, setIsSection8] = useState(false);
  const [hapPortion, setHapPortion] = useState("");
  const [tenantPortion, setTenantPortion] = useState("");
  // S-04 activation flow: the tenant picked per lease row, and the tenants
  // attached from THIS page in this session (the list endpoint carries no
  // tenant count, so a just-attached tenant is tracked here until Activate —
  // the server recounts the links itself and refuses activation with none).
  const [selectedTenantByLease, setSelectedTenantByLease] = useState<Record<string, string>>({});
  const [attachedByLease, setAttachedByLease] = useState<Record<string, string[]>>({});

  const list = useQuery<{ leases: Lease[] }>({
    queryKey: ["/api/leases"],
    queryFn: async () => {
      const res = await fetch("/api/leases", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  // Existing units at the chosen property, offered as suggestions on the unit
  // label field. Suggestion-only: a label the operator types that isn't here
  // still creates a new unit server-side, which is exactly how a landlord adds
  // the first unit of a building from this form.
  const propertyIdNum = Number.parseInt(propertyId, 10);
  const units = useQuery<{ units: RentalUnit[] }>({
    queryKey: ["/api/rentals/properties", propertyIdNum, "units"],
    enabled: showCreate && Number.isFinite(propertyIdNum) && propertyIdNum > 0,
    queryFn: async () => {
      const res = await fetch(`/api/rentals/properties/${propertyIdNum}/units`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const create = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/leases", {
        method: "POST", credentials: "include", headers: csrf(),
        body: JSON.stringify({
          propertyId: parseInt(propertyId, 10),
          startDate, endDate: endDate || undefined,
          unitLabel: unitLabel || undefined,
          unitKind,
          monthlyRentCents: Math.round(parseFloat(rent) * 100),
          securityDepositCents: Math.round(parseFloat(securityDeposit || "0") * 100),
          state, status: "draft",
          isSection8,
          hapPortionCents: isSection8 && hapPortion ? Math.round(parseFloat(hapPortion) * 100) : undefined,
          tenantPortionCents: isSection8 && tenantPortion ? Math.round(parseFloat(tenantPortion) * 100) : undefined,
        }),
      });
      if (!res.ok) {
        // Surface the server's own message. The lease POST can refuse for
        // reasons the operator has to read — the federal lead-paint gate, or a
        // unit that could not be resolved — and "Failed (400)" hides all of it.
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || body?.error || `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Lease created" });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      // A lease creates its unit when the label is new, so the suggestion list
      // and every occupancy read are now stale.
      queryClient.invalidateQueries({ queryKey: ["/api/rentals/properties"] });
      queryClient.invalidateQueries({ queryKey: ["/api/rent-roll/occupancy"] });
      setShowCreate(false);
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({ title, description, variant: "destructive" });
    },
  });

  const hasActivatable = (list.data?.leases ?? []).some((l) => ACTIVATABLE_STATUSES.has(l.status));
  const tenants = useQuery<{ tenants: Tenant[] }>({
    queryKey: ["/api/tenants"],
    enabled: hasActivatable,
    queryFn: async () => {
      const res = await fetch("/api/tenants", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const attachTenant = useMutation({
    mutationFn: async ({ leaseId, tenantId }: { leaseId: string; tenantId: string }) => {
      const res = await fetch(`/api/leases/${leaseId}/tenants`, {
        method: "POST", credentials: "include", headers: csrf(),
        body: JSON.stringify({ tenantId, rentSharePct: 1, isPrimary: true }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || body?.error || `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (_data, { leaseId, tenantId }) => {
      toast({ title: "Tenant attached" });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      setAttachedByLease((prev) => ({
        ...prev,
        [leaseId]: [...(prev[leaseId] ?? []), tenantId],
      }));
    },
    onError: (error) => {
      toast({ title: getErrorTitle(error), description: getErrorMessage(error), variant: "destructive" });
    },
  });

  const activate = useMutation({
    mutationFn: async (leaseId: string) => {
      const res = await fetch(`/api/leases/${leaseId}/activate`, {
        method: "POST", credentials: "include", headers: csrf(),
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        // The server's refusal IS the instruction (no tenant attached yet,
        // lead-paint disclosure required, lease already closed) — surface
        // it verbatim instead of a bare status code.
        const body = await res.json().catch(() => null);
        throw new Error(body?.message || body?.error || `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Lease activated", description: "Rent charges, expiry alerts and the deposit lifecycle now run on this lease." });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      queryClient.invalidateQueries({ queryKey: ["/api/rent-roll/occupancy"] });
    },
    onError: (error) => {
      toast({ title: getErrorTitle(error), description: getErrorMessage(error), variant: "destructive" });
    },
  });

  const draftCount = (list.data?.leases ?? []).filter((l) => l.status === "draft").length;

  return (
    <PageShell label="Leases">
      <div className="flex items-start justify-between mb-6 gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
            <FileText className="w-6 h-6 text-primary" aria-hidden="true" />
            Leases
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
            One row per lease. Renewals reference the original via parent_lease_id; the original status flips to 'renewed' so versions stay intact.
          </p>
        </div>
        {tab === "leases" && (
          <Button onClick={() => setShowCreate((v) => !v)}>
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
            {showCreate ? "Cancel" : "New lease"}
          </Button>
        )}
      </div>

      <Tabs value={tab} onValueChange={setTab} className="w-full">
        <TabsList className="mb-4">
          <TabsTrigger value="leases" data-testid="tab-leases">Leases</TabsTrigger>
          {/* The rentable-slot inventory. A tab, never a nav entry — the five
              customer doors are fixed and new surfaces hang off existing ones. */}
          <TabsTrigger value="units" data-testid="tab-units">Units</TabsTrigger>
          {/* The operating-expense ledger (Wave 3). Also a tab behind the
              existing Rentals module — no new top-level nav (standing hard-stop). */}
          <TabsTrigger value="expenses" data-testid="tab-expenses">Expenses</TabsTrigger>
          {/* The trailing-twelve underwriting grid (Wave 3, stage 5). Same
              discipline — a tab behind the Rentals module, never a nav entry. */}
          <TabsTrigger value="t12" data-testid="tab-t12">T-12</TabsTrigger>
          {/* Short-term-rental nightly stays (STR Wave A). A tab behind the
              Rentals module — no new door, no new route (standing hard-stop). */}
          <TabsTrigger value="bookings" data-testid="tab-bookings">Bookings</TabsTrigger>
          {/* Commercial terms, rent steps, $/sqft, CAM (W2-COMMERCIAL) — a tab, never a nav entry. */}
          {isCommercial && <TabsTrigger value="commercial" data-testid="tab-commercial">Commercial</TabsTrigger>}
        </TabsList>

        <TabsContent value="units" className="mt-0">
          <UnitsPanel initialPropertyId={initialUnitsProperty} />
        </TabsContent>

        <TabsContent value="expenses" className="mt-0">
          <ExpensesPanel />
        </TabsContent>

        <TabsContent value="t12" className="mt-0">
          <T12Workspace />
        </TabsContent>

        <TabsContent value="bookings" className="mt-0">
          <BookingsPanel />
        </TabsContent>

        {isCommercial && (
          <TabsContent value="commercial" className="mt-0">
            <CommercialPanel />
          </TabsContent>
        )}

        <TabsContent value="leases" className="mt-0">
      {showCreate && (
        <Card className="mb-6">
          <CardHeader>
            <CardTitle className="text-base">New lease</CardTitle>
            <CardDescription>Tie to an existing property. The lease starts as a draft — attach its tenant(s) in the list below, then Activate it so rent charges and the lease clocks run.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 md:grid-cols-3 gap-3">
            <div><Label className="text-xs" htmlFor="lease-property-id">Property ID *</Label><Input id="lease-property-id" value={propertyId} onChange={(e) => setPropertyId(e.target.value)} className="h-9" /></div>
            <div>
              <Label className="text-xs" htmlFor="lease-unit-label">Unit label</Label>
              <Input
                id="lease-unit-label"
                value={unitLabel}
                onChange={(e) => setUnitLabel(e.target.value)}
                className="h-9"
                placeholder="3B"
                list="lease-unit-label-options"
                autoComplete="off"
                aria-describedby="lease-unit-label-help"
              />
              <datalist id="lease-unit-label-options">
                {(units.data?.units ?? []).map((u) => (
                  <option key={u.id} value={u.label} />
                ))}
              </datalist>
              <p id="lease-unit-label-help" className="text-micro text-muted-foreground mt-1">
                {units.data && units.data.units.length > 0
                  ? `Matches one of ${units.data.units.length} unit(s) already on this property, or creates a new one. Leave blank for a whole-property tenancy.`
                  : "Creates the unit if it doesn't exist yet. Leave blank for a whole-property tenancy."}
              </p>
            </div>
            <div>
              {/* What KIND of slot this lease is for. Applied only when the
                  label is new — leasing an existing pad never resets it to a
                  'unit'. Nothing infers it: neither the property's structure
                  type nor a label reading "Lot 14" establishes what the slot IS,
                  and a guess here would put an unasserted fact in the record. */}
              <Label className="text-xs" htmlFor="lease-unit-kind">Slot kind</Label>
              <Select value={unitKind} onValueChange={(v) => setUnitKind(v as RentalUnitKind)}>
                <SelectTrigger id="lease-unit-kind" className="h-9" aria-describedby="lease-unit-kind-help">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {UNIT_KIND_OPTIONS.map((k) => (
                    <SelectItem key={k.kind} value={k.kind}>{k.titleSingular}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p id="lease-unit-kind-help" className="text-micro text-muted-foreground mt-1">
                {unitVocabulary(unitKind).description}. Only used when this label
                is new here — an existing {unitVocabulary(unitKind).singular} keeps its own kind.
              </p>
            </div>
            <div><Label className="text-xs">State *</Label>
              <Select value={state} onValueChange={setState}>
                <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="TX">TX</SelectItem><SelectItem value="CA">CA</SelectItem>
                  <SelectItem value="NY">NY</SelectItem><SelectItem value="FL">FL</SelectItem>
                  <SelectItem value="GA">GA</SelectItem><SelectItem value="OTHER">Other</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div><Label className="text-xs" htmlFor="lease-start-date">Start date *</Label><Input id="lease-start-date" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs" htmlFor="lease-end-date">End date</Label><Input id="lease-end-date" type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className="h-9" /></div>
            <div><Label className="text-xs" htmlFor="lease-rent">Monthly rent ($) *</Label><Input id="lease-rent" type="number" value={rent} onChange={(e) => setRent(e.target.value)} className="h-9" placeholder="1400" /></div>
            <div><Label className="text-xs" htmlFor="lease-security-deposit">Security deposit ($)</Label><Input id="lease-security-deposit" type="number" value={securityDeposit} onChange={(e) => setSecurityDeposit(e.target.value)} className="h-9" /></div>
            <div className="col-span-2 flex items-end">
              <label className="text-xs flex items-center gap-2">
                <input type="checkbox" checked={isSection8} onChange={(e) => setIsSection8(e.target.checked)} />
                Section 8 / housing voucher
              </label>
            </div>
            {isSection8 && (
              <>
                <div><Label className="text-xs" htmlFor="lease-hap-portion">HAP portion ($)</Label><Input id="lease-hap-portion" type="number" value={hapPortion} onChange={(e) => setHapPortion(e.target.value)} className="h-9" placeholder="1100" /></div>
                <div><Label className="text-xs" htmlFor="lease-tenant-portion">Tenant portion ($)</Label><Input id="lease-tenant-portion" type="number" value={tenantPortion} onChange={(e) => setTenantPortion(e.target.value)} className="h-9" placeholder="300" /></div>
              </>
            )}
            <div className="col-span-full">
              <Button disabled={!propertyId || !startDate || !rent || !state || create.isPending} onClick={() => create.mutate()}>Create lease</Button>
            </div>
          </CardContent>
        </Card>
      )}

      {draftCount > 0 && (
        <div role="alert" data-testid="draft-lease-banner" className="mb-4 rounded-md border border-border bg-muted/40 px-4 py-3 text-sm">
          {draftCount === 1 ? "1 lease is" : `${draftCount} leases are`} still in draft. A draft lease generates
          no rent charges, no expiry alerts and no deposit clock — attach its tenant(s) below, then
          Activate it to start all three.
        </div>
      )}

      <Card>
        <CardContent className="p-0">
          {list.isError ? (
            <QueryErrorState
              error={list.error as Error}
              onRetry={() => list.refetch()}
              isRetrying={list.isRefetching}
              title="Couldn't load leases"
              compact
              testId="leases-error"
            />
          ) : list.isLoading ? (
            <Skeleton className="h-32 m-4" />
          ) : list.data && list.data.leases.length > 0 ? (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                  <th className="px-3 py-2 text-left font-medium">Property / Unit</th>
                  <th className="px-3 py-2 text-left font-medium">Status</th>
                  <th className="px-3 py-2 text-left font-medium">Start</th>
                  <th className="px-3 py-2 text-left font-medium">End</th>
                  <th className="px-3 py-2 text-right font-medium">Rent</th>
                  <th className="px-3 py-2 text-left font-medium">Flags</th>
                  <th className="px-3 py-2 text-left font-medium">Tenants / Activation</th>
                </tr>
              </thead>
              <tbody>
                {list.data.leases.map((l) => (
                  <tr key={l.id} className="border-b border-border/40">
                    <td className="px-3 py-2 font-medium">
                      <Link href={`/parcels/${l.propertyId}`} className="hover:underline">#{l.propertyId}</Link>
                      {l.unitLabel && <span className="text-muted-foreground"> · {l.unitLabel}</span>}
                    </td>
                    <td className="px-3 py-2"><Badge variant={statusTone(l.status)} className="text-xs">{l.status.replace(/_/g, " ")}</Badge></td>
                    <td className="px-3 py-2">{l.startDate}</td>
                    <td className="px-3 py-2">{l.endDate ?? "month-to-month"}</td>
                    <td className="px-3 py-2 text-right">{fmtUsd(l.monthlyRentCents)}</td>
                    <td className="px-3 py-2 text-xs space-x-1">
                      {l.isSection8 && <Badge variant="default" className="text-micro">Sec 8</Badge>}
                      {l.versionNumber > 1 && <Badge variant="outline" className="text-micro">v{l.versionNumber}</Badge>}
                      <Badge variant="outline" className="text-micro">{l.state}</Badge>
                    </td>
                    <td className="px-3 py-2">
                      {ACTIVATABLE_STATUSES.has(l.status) ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Select
                            value={selectedTenantByLease[l.id] ?? ""}
                            onValueChange={(v) => setSelectedTenantByLease((prev) => ({ ...prev, [l.id]: v }))}
                          >
                            <SelectTrigger className="h-8 w-44" data-testid={`attach-tenant-select-${l.id}`} aria-label="Tenant to attach">
                              <SelectValue placeholder="Pick a tenant" />
                            </SelectTrigger>
                            <SelectContent>
                              {(tenants.data?.tenants ?? [])
                                .filter((t) => !(attachedByLease[l.id] ?? []).includes(t.id))
                                .map((t) => (
                                  <SelectItem key={t.id} value={t.id}>{tenantName(t)}</SelectItem>
                                ))}
                            </SelectContent>
                          </Select>
                          <Button
                            size="sm"
                            variant="outline"
                            data-testid={`attach-tenant-${l.id}`}
                            disabled={!selectedTenantByLease[l.id] || attachTenant.isPending}
                            onClick={() => attachTenant.mutate({ leaseId: l.id, tenantId: selectedTenantByLease[l.id] })}
                          >
                            Attach tenant
                          </Button>
                          <Button
                            size="sm"
                            data-testid={`activate-lease-${l.id}`}
                            disabled={activate.isPending}
                            onClick={() => activate.mutate(l.id)}
                          >
                            Activate lease
                          </Button>
                          {(attachedByLease[l.id] ?? []).length > 0 && (
                            <span className="text-xs text-muted-foreground">
                              {(attachedByLease[l.id] ?? []).length} tenant(s) attached — activation unlocks charges &amp; clocks.
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="p-8 text-center text-sm text-muted-foreground">
              No leases yet. Create the first one to start tracking rent and tenants.
            </div>
          )}
        </CardContent>
      </Card>
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
