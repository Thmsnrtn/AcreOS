/**
 * UNITS — the rentable-slot inventory, as a surface an operator can actually
 * use. Rendered as the "Units" tab of `/leases` (see client/src/pages/leases.tsx).
 *
 * WHERE THIS LIVES, AND WHY THERE
 * ───────────────────────────────
 * Behind the EXISTING Rentals surface set, as a TAB on
 * `/leases`. It adds no route and no nav entry. The customer nav is exactly five
 * doors (Today · Map · Deals · Finance · Pax) and "no new top-level nav entries
 * EVER" is a standing founder hard-stop — the Rentals module is an existing
 * `businessTypeOnly` module, and a new surface has to hang off one of its pages
 * as a child/section/tab. `/leases` is the right host: it is the page that
 * already speaks in unit labels, already reads
 * `GET /api/rentals/properties/:id/units` for its label suggestions, and is the
 * page an operator is on when they discover their inventory is not modelled.
 *
 * WHAT WAS BROKEN
 * ───────────────
 * `rental_units` shipped with full CRUD, a `kind` discriminator enumerating
 * unit | pad | suite, and NO client that could reach any of it. The only
 * client-side use of the units endpoint anywhere in the repo was a `<datalist>`
 * of label suggestions. Consequently:
 *
 *   - Nothing in the product ever wrote `kind: 'pad'`. All three insert paths
 *     took the 'unit' default, so a mobile-home park's ground leases were
 *     modelled as apartments. shared/business-types.ts said it exactly: "A
 *     column that can hold a value is not an inventory an operator has."
 *   - `computeOccupancySnapshot` answers `measurable: false, reason:
 *     "no_units_modelled"` and tells the operator to "add units to a property".
 *     There was no screen on which to do that.
 *
 * VOCABULARY IS NOT DECORATION
 * ────────────────────────────
 * A park operator manages PADS (or lots) — the resident owns the home and rents
 * the ground. A commercial operator manages SUITES. Every noun on this panel
 * comes from `unitVocabulary(kind)` in @shared/rental/unitInventory, so the
 * discriminator reaches the words on the screen instead of stopping at the
 * column. Calling a park's lots "units" tells the operator this product was not
 * built for them.
 *
 * REFUSE, DON'T FABRICATE
 * ───────────────────────
 * Bedrooms, baths, square feet and asking rent are nullable and render as "—"
 * when unset. Bulk create deliberately accepts NO physical facts: 60 pads do
 * not share a bedroom count, and stamping one on all of them would be
 * fabrication at scale. `kind` is never inferred from a property's structure
 * type or from label text.
 */

import { PropertyCombobox } from "@/components/property-combobox";
import { showsParkUnderwriteHint } from "@/lib/lease-form";
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { motion } from "@/lib/motion-features";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Building2, LayoutGrid, Plus, Layers, Upload } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { queryClient, fetchJsonArray } from "@/lib/queryClient";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { getErrorMessage, getErrorTitle } from "@/lib/error-utils";
import { todayForInput } from "@/lib/calendar-date";
import { Verbs } from "@/lib/labels";

import {
  expandUnitLabels,
  unitVocabulary,
  dominantUnitVocabulary,
  describeBulkCreateReport,
  countUnits,
  UNIT_KIND_OPTIONS,
  UNIT_BULK_MAX_LABELS,
  parseRentRollPaste,
  RENT_ROLL_COLUMNS,
  type RentRollPasteRow,
  type UnitBulkCreateReport,
} from "@shared/rental/unitInventory";
import { stateCodeOf } from "@shared/leads/parcelState";
import { formatCents } from "@shared/finance/cents";
import { useProperty } from "@/hooks/use-properties";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { RENTAL_UNIT_STATUSES, type RentalUnitKind, type RentalUnitStatus } from "@shared/constants/rental";
import { ImportedLeadPaint } from "./lead-paint";
import { PadHomeDialog, type PadHome } from "./pad-home-dialog";
import { UtilityBillbackDialog } from "./utility-billback-dialog";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/** A pad row also carries its home record (POH/TOH + title) — see PadHomeDialog. */
interface UnitRow extends PadHome {
  id: string;
  label: string;
  kind: RentalUnitKind;
  status: RentalUnitStatus;
  bedrooms: number | null;
  bathrooms: string | null;
  squareFeet: number | null;
  marketRentCents: number | null;
  notes: string | null;
  leaseCount: number;
  activeLeaseCount: number;
}

interface PropertySummary {
  id: number;
  address: string | null;
  city: string | null;
  state: string | null;
  apn: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

/** Integer cents → "$1,234.56". Never a float — this is a rent figure. */
function centsExact(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  return `${cents < 0 ? "−" : ""}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

/** Dollars typed by a human → integer cents, or undefined when left blank. */
function dollarsToCents(raw: string): number | undefined {
  const t = raw.trim();
  if (t === "") return undefined;
  const n = Number.parseFloat(t);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n * 100);
}

function intOrUndefined(raw: string): number | undefined {
  const t = raw.trim();
  if (t === "") return undefined;
  const n = Number.parseInt(t, 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function floatOrUndefined(raw: string): number | undefined {
  const t = raw.trim();
  if (t === "") return undefined;
  const n = Number.parseFloat(t);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function propertyName(p: PropertySummary): string {
  const line = [p.address, p.city, p.state].filter(Boolean).join(", ");
  return line !== "" ? `#${p.id} · ${line}` : `#${p.id} · APN ${p.apn ?? "—"}`;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: csrf(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    // The server's refusals here are sentences an operator has to READ — a
    // duplicate label, a range that ends before it starts, a unit that still
    // has a tenant on it. "Failed (400)" throws all of that away.
    const parsedBody = await res.json().catch(() => null);
    throw new Error(parsedBody?.message || parsedBody?.error || `Request failed (${res.status})`);
  }
  return res.json();
}

async function sendJson<T>(url: string, method: "PATCH" | "DELETE", body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: "include",
    headers: csrf(),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const parsedBody = await res.json().catch(() => null);
    throw new Error(parsedBody?.message || parsedBody?.error || `Request failed (${res.status})`);
  }
  return res.json();
}

const STATUS_COPY: Record<RentalUnitStatus, { label: string; help: string }> = {
  active: { label: "Active", help: "Rentable today — counts toward your occupancy." },
  offline: {
    label: "Offline",
    help: "Still yours but cannot be rented right now (fire, mid-renovation). It does not count against your occupancy.",
  },
  retired: {
    label: "Retired",
    help: "No longer a rentable slot (combined into another, demolished). Keeps its history.",
  },
};

function statusTone(s: RentalUnitStatus): "default" | "secondary" | "outline" {
  if (s === "active") return "secondary";
  if (s === "offline") return "default";
  return "outline";
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/**
 * `initialPropertyId` preselects a property from a deep link
 * (`/leases?tab=units&propertyId=…`, e.g. buy-and-hold's acquire handoff).
 * It only chooses which property's units are READ; an id from another org
 * reads nothing, because the units endpoint is org-scoped.
 */
/**
 * `businessType` comes from the page, which already reads the organization: one
 * read, one failure to handle, not two.
 */
export function UnitsPanel({ initialPropertyId = null, businessType }: { initialPropertyId?: number | null; businessType?: string }) {
  const { toast } = useToast();
  const [propertyId, setPropertyId] = useState<string>(initialPropertyId ? String(initialPropertyId) : "");
  const [createOpen, setCreateOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editing, setEditing] = useState<UnitRow | null>(null);
  const [homeFor, setHomeFor] = useState<UnitRow | null>(null);
  const [billbackOpen, setBillbackOpen] = useState(false);

  const showParkHint = showsParkUnderwriteHint(businessType);

  const propertyIdNum = Number.parseInt(propertyId, 10);
  const hasProperty = Number.isFinite(propertyIdNum) && propertyIdNum > 0;

  const unitsQuery = useQuery<{ units: UnitRow[]; count: number }>({
    queryKey: ["/api/rentals/properties", propertyIdNum, "units"],
    enabled: hasProperty,
    queryFn: async () => {
      const res = await fetch(`/api/rentals/properties/${propertyIdNum}/units`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const units = unitsQuery.data?.units ?? [];
  // The words this property is spoken about in. A property whose rows are all
  // pads is a park; a mixed property falls back to the neutral noun rather than
  // mislabelling the minority.
  const vocab = useMemo(() => dominantUnitVocabulary(units.map((u) => u.kind)), [units]);

  const occupied = units.filter((u) => u.activeLeaseCount > 0).length;
  const rentable = units.filter((u) => u.status === "active").length;

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ["/api/rentals/properties", propertyIdNum, "units"] });
    // Occupancy is computed over these rows, so it is stale the moment one changes.
    queryClient.invalidateQueries({ queryKey: ["/api/rent-roll/occupancy"] });
  }

  // allow-no-invalidation: onSuccess calls refresh(), which invalidates both
  // this property's unit list and the occupancy snapshot computed over it.
  const retire = useMutation({
    mutationFn: (unit: UnitRow) =>
      sendJson<{ unit: UnitRow }>(`/api/rentals/units/${unit.id}`, "PATCH", { status: "retired" }),
    onSuccess: () => {
      toast({ title: `${vocab.titleSingular} retired`, description: "It keeps its lease history and no longer counts toward occupancy." });
      refresh();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });

  // allow-no-invalidation: onSuccess calls refresh() — see above.
  const remove = useMutation({
    mutationFn: (unit: UnitRow) => sendJson<{ deleted: boolean }>(`/api/rentals/units/${unit.id}`, "DELETE"),
    onSuccess: () => {
      toast({ title: `${vocab.titleSingular} deleted` });
      refresh();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });

  return (
    <div className="space-y-6" data-testid="units-panel">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <LayoutGrid className="w-4 h-4 text-primary" aria-hidden="true" />
            Rentable slots
          </CardTitle>
          <CardDescription>
            One row per thing you can rent. Occupancy is worked out from these rows, so a
            {" "}{vocab.singular} nobody has ever leased still needs to be listed here — otherwise
            it can never show up as vacant.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <div>
              <Label htmlFor="units-property" className="text-xs">Property</Label>
              {/* Server-searched (DEFECT-0168): this asked for pageSize=200, which
                  the list route rejects (max 100), so the picker was always empty. */}
              <PropertyCombobox
                id="units-property"
                className="h-9 mt-1"
                value={propertyId ? Number(propertyId) : null}
                onChange={(id) => setPropertyId(String(id))}
                placeholder="Choose a property…"
                aria-label="Choose a property"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" disabled={!hasProperty} onClick={() => setCreateOpen(true)} data-testid="button-add-unit">
                <Plus className="w-4 h-4 mr-1" aria-hidden="true" />
                Add one
              </Button>
              <Button size="sm" variant="outline" disabled={!hasProperty} onClick={() => setBulkOpen(true)} data-testid="button-bulk-add-units">
                <Layers className="w-4 h-4 mr-1" aria-hidden="true" />
                Add in bulk
              </Button>
              <Button size="sm" variant="outline" disabled={!hasProperty} onClick={() => setImportOpen(true)} data-testid="button-import-rent-roll">
                <Upload className="w-4 h-4 mr-1" aria-hidden="true" />
                Import rent roll
              </Button>
            </div>
          </div>

          {/* The mobile-home desk's hint — shown to that vertical alone. */}
          {showParkHint && (
            <p className="text-sm">
              Underwriting a park acquisition on a property like this one?{" "}
              <Link href="/mobile-home/underwrite" className="underline underline-offset-2" data-testid="mobile-home-underwrite-link">
                Work out the underwrite
              </Link>{" "}
              from the recorded pads, lot rent and your recorded park-owned-home mix.
            </p>
          )}
          {hasProperty && units.some((u) => u.kind === "pad") && (
            <p className="text-sm">
              Passing a utility bill on to the pads?{" "}
              <button
                type="button"
                className="underline underline-offset-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setBillbackOpen(true)}
                data-testid="utility-billback-open"
              >
                Split a utility bill
              </button>{" "}
              and print each pad's statement. Nothing is charged and no money moves.
            </p>
          )}

          {!hasProperty ? (
            <EmptyState
              icon={Building2}
              headline="Pick a property"
              subtitle="Choose the property these belong to, then add, change or retire the places you rent out there — units, pads or suites."
              framed
              /* TODO(cta): the action IS the property select directly above; a
                 second button would just re-point at it. */
              cta={{ label: "", _noOp: true }}
              testId="units-no-property"
            />
          ) : unitsQuery.isLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-9" />
              <Skeleton className="h-9" />
              <Skeleton className="h-9" />
            </div>
          ) : unitsQuery.isError ? (
            <QueryErrorState
              error={unitsQuery.error instanceof Error ? unitsQuery.error : null}
              onRetry={() => unitsQuery.refetch()}
              isRetrying={unitsQuery.isRefetching}
              compact
              title="Couldn't load this property's slots"
              description="We hit a snag reading the unit list. Your data is safe — try again."
              testId="units-query-error"
            />
          ) : units.length === 0 ? (
            <EmptyState
              icon={LayoutGrid}
              headline="No rentable units listed on this property yet"
              subtitle={`Until they are listed here, we cannot work out occupancy for this property — a ${vocab.singular} with no lease on it would never be counted as vacant. Add them one at a time, or paste the whole list.`}
              framed
              cta={{ label: `Add ${vocab.plural} in bulk`, onClick: () => setBulkOpen(true), "data-testid": "units-empty-cta" }}
              secondaryCta={{ label: `Add one ${vocab.singular}`, onClick: () => setCreateOpen(true) }}
              testId="units-empty"
            />
          ) : (
            <>
              <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
                <span><strong className="text-foreground tabular-nums">{units.length}</strong> listed</span>
                <span><strong className="text-foreground tabular-nums">{rentable}</strong> rentable</span>
                <span><strong className="text-foreground tabular-nums">{occupied}</strong> occupied</span>
                <span><strong className="text-foreground tabular-nums">{Math.max(0, rentable - occupied)}</strong> vacant</span>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <caption className="sr-only">{vocab.titlePlural} on this property</caption>
                  <thead>
                    <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                      <th scope="col" className="px-3 py-2 text-left font-medium">Label</th>
                      <th scope="col" className="px-3 py-2 text-left font-medium">Kind</th>
                      <th scope="col" className="px-3 py-2 text-left font-medium">Status</th>
                      <th scope="col" className="px-3 py-2 text-left font-medium">Occupancy</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Beds</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Baths</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Sq ft</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Asking rent</th>
                      <th scope="col" className="px-3 py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <motion.tbody variants={staggerContainer} initial="hidden" animate="visible">
                    {units.map((u) => {
                      const uv = unitVocabulary(u.kind);
                      return (
                        <motion.tr key={u.id} variants={staggerItem} className="border-b border-border/40" data-testid={`row-unit-${u.id}`}>
                          <td className="px-3 py-2 font-medium">{u.label}</td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {uv.titleSingular}
                            {u.kind === "pad" && u.homeOwnership ? (u.homeOwnership === "park_owned" ? " · POH" : " · TOH") : ""}
                          </td>
                          <td className="px-3 py-2">
                            <Badge variant={statusTone(u.status)} className="text-xs">{STATUS_COPY[u.status].label}</Badge>
                          </td>
                          <td className="px-3 py-2">
                            {u.activeLeaseCount > 0 ? (
                              <span className="text-xs">Occupied</span>
                            ) : (
                              <span className="text-xs text-muted-foreground">Vacant</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums">{u.bedrooms ?? "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{u.bathrooms ?? "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{u.squareFeet?.toLocaleString("en-US") ?? "—"}</td>
                          <td className="px-3 py-2 text-right tabular-nums">{centsExact(u.marketRentCents)}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            {u.kind === "pad" && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs"
                                onClick={() => setHomeFor(u)}
                                aria-label={`Home & meters for ${uv.singular} ${u.label}`}
                                data-testid={`button-pad-home-${u.id}`}
                              >
                                Home &amp; meters
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 text-xs"
                              onClick={() => setEditing(u)}
                              aria-label={`Edit ${uv.singular} ${u.label}`}
                            >
                              {Verbs.EDIT}
                            </Button>
                            {u.status !== "retired" && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs"
                                disabled={retire.isPending}
                                onClick={() => retire.mutate(u)}
                                aria-label={`Retire ${uv.singular} ${u.label}`}
                              >
                                Retire
                              </Button>
                            )}
                            {u.leaseCount === 0 && (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs text-destructive"
                                disabled={remove.isPending}
                                onClick={() => remove.mutate(u)}
                                aria-label={`Delete ${uv.singular} ${u.label}`}
                              >
                                {Verbs.DELETE}
                              </Button>
                            )}
                          </td>
                        </motion.tr>
                      );
                    })}
                  </motion.tbody>
                </table>
              </div>

              <p className="text-micro text-muted-foreground">
                Retiring keeps a slot's lease history and stops it counting toward occupancy.
                Delete only appears while a slot has never been leased — deleting a leased one would
                detach a live tenancy and the {vocab.singular} would look vacant with somebody living in it.
              </p>
            </>
          )}
        </CardContent>
      </Card>

      {hasProperty && (
        <>
          <CreateUnitDialog
            open={createOpen}
            onOpenChange={setCreateOpen}
            propertyId={propertyIdNum}
            onDone={refresh}
          />
          <BulkCreateDialog
            open={bulkOpen}
            onOpenChange={setBulkOpen}
            propertyId={propertyIdNum}
            onDone={refresh}
          />
          <RentRollImportDialog
            // A roll pasted for one property is never left over for the next.
            key={propertyIdNum}
            open={importOpen}
            onOpenChange={setImportOpen}
            propertyId={propertyIdNum}
            // The lead-paint rule is about homes, so a commercial book is not told.
            asksLeadPaint={businessType !== "commercial"}
            onDone={refresh}
          />
          <EditUnitDialog
            unit={editing}
            onOpenChange={(open) => { if (!open) setEditing(null); }}
            onDone={refresh}
          />
          {homeFor && <PadHomeDialog key={homeFor.id} pad={homeFor} onClose={() => setHomeFor(null)} />}
          {billbackOpen && (
            <UtilityBillbackDialog
              propertyId={propertyIdNum}
              pads={units.filter((u) => u.kind === "pad" && u.status !== "retired").map((u) => ({ id: u.id, label: u.label }))}
              onClose={() => setBillbackOpen(false)}
            />
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Kind picker — shared by every writer on this panel.
// ---------------------------------------------------------------------------

function KindSelect({
  id, value, onChange, disabled,
}: {
  id: string;
  value: RentalUnitKind;
  onChange: (v: RentalUnitKind) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <Label htmlFor={id} className="text-xs">Kind</Label>
      <Select value={value} onValueChange={(v) => onChange(v as RentalUnitKind)} disabled={disabled}>
        <SelectTrigger id={id} className="h-9 mt-1" aria-label="What kind of rentable slot this is">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {UNIT_KIND_OPTIONS.map((k) => (
            <SelectItem key={k.kind} value={k.kind}>
              {k.titleSingular} — {k.description}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function StatusSelect({
  id, value, onChange,
}: {
  id: string;
  value: RentalUnitStatus;
  onChange: (v: RentalUnitStatus) => void;
}) {
  return (
    <div>
      <Label htmlFor={id} className="text-xs">Status</Label>
      <Select value={value} onValueChange={(v) => onChange(v as RentalUnitStatus)}>
        <SelectTrigger id={id} className="h-9 mt-1" aria-label="Rentable status">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {RENTAL_UNIT_STATUSES.map((s) => (
            <SelectItem key={s} value={s}>{STATUS_COPY[s].label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-micro text-muted-foreground mt-1">{STATUS_COPY[value].help}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create one
// ---------------------------------------------------------------------------

function CreateUnitDialog({
  open, onOpenChange, propertyId, onDone,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  propertyId: number;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<RentalUnitKind>("unit");
  const [status, setStatus] = useState<RentalUnitStatus>("active");
  const [bedrooms, setBedrooms] = useState("");
  const [bathrooms, setBathrooms] = useState("");
  const [squareFeet, setSquareFeet] = useState("");
  const [rent, setRent] = useState("");
  const vocab = unitVocabulary(kind);

  // allow-no-invalidation: onSuccess calls the panel's onDone(), which
  // invalidates the unit list and the occupancy snapshot.
  const create = useMutation({
    mutationFn: () =>
      postJson<{ unit: UnitRow }>(`/api/rentals/properties/${propertyId}/units`, {
        label,
        kind,
        status,
        bedrooms: intOrUndefined(bedrooms),
        bathrooms: floatOrUndefined(bathrooms),
        squareFeet: intOrUndefined(squareFeet),
        marketRentCents: dollarsToCents(rent),
      }),
    onSuccess: () => {
      toast({ title: `${vocab.titleSingular} "${label.trim()}" added` });
      setLabel(""); setBedrooms(""); setBathrooms(""); setSquareFeet(""); setRent("");
      onOpenChange(false);
      onDone();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a {vocab.singular}</DialogTitle>
          <DialogDescription>
            The label is the slot's identity — it has to match the lease, the mailbox and the work
            order, so it is stored exactly as you type it (trimmed) and never re-punctuated.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="unit-label" className="text-xs">Label *</Label>
            <Input
              id="unit-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="h-9 mt-1"
              placeholder={vocab.labelExample}
              autoComplete="off"
            />
          </div>
          <KindSelect id="unit-kind" value={kind} onChange={setKind} />
          <div className="sm:col-span-2">
            <StatusSelect id="unit-status" value={status} onChange={setStatus} />
          </div>
          <div>
            <Label htmlFor="unit-bedrooms" className="text-xs">Bedrooms</Label>
            <Input id="unit-bedrooms" type="number" min={0} value={bedrooms} onChange={(e) => setBedrooms(e.target.value)} className="h-9 mt-1" />
          </div>
          <div>
            <Label htmlFor="unit-bathrooms" className="text-xs">Bathrooms</Label>
            <Input id="unit-bathrooms" type="number" min={0} step="0.5" value={bathrooms} onChange={(e) => setBathrooms(e.target.value)} className="h-9 mt-1" />
          </div>
          <div>
            <Label htmlFor="unit-sqft" className="text-xs">Square feet</Label>
            <Input id="unit-sqft" type="number" min={0} value={squareFeet} onChange={(e) => setSquareFeet(e.target.value)} className="h-9 mt-1" />
          </div>
          <div>
            <Label htmlFor="unit-rent" className="text-xs">Asking rent ($/mo)</Label>
            <Input id="unit-rent" type="number" min={0} value={rent} onChange={(e) => setRent(e.target.value)} className="h-9 mt-1" />
          </div>
          <p className="sm:col-span-2 text-micro text-muted-foreground">
            Leave anything you have not measured blank. It renders as “—”, never as a number
            inferred from the building — quoting the structure's square footage on a
            {" "}{vocab.singular} listing is a misrepresentation to an applicant. Asking rent is what
            makes loss-to-lease and the dollar cost of a vacant day computable.
          </p>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>{Verbs.CANCEL}</Button>
          <Button disabled={label.trim() === "" || create.isPending} onClick={() => create.mutate()} data-testid="button-create-unit-submit">
            Add {vocab.singular}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Edit one
// ---------------------------------------------------------------------------

function EditUnitDialog({
  unit, onOpenChange, onDone,
}: {
  unit: UnitRow | null;
  onOpenChange: (v: boolean) => void;
  onDone: () => void;
}) {
  const { toast } = useToast();
  // Keyed remount (see the `key` on the caller-side element below) is avoided
  // by deriving initial state from the unit each time it changes.
  const [draft, setDraft] = useState<UnitRow | null>(null);
  const active = unit !== null;
  const current = draft && unit && draft.id === unit.id ? draft : unit;
  const vocab = unitVocabulary(current?.kind);

  // allow-no-invalidation: onSuccess calls the panel's onDone(), which
  // invalidates the unit list and the occupancy snapshot.
  const save = useMutation({
    mutationFn: () => {
      if (!current) throw new Error("Nothing to save");
      return sendJson<{ unit: UnitRow }>(`/api/rentals/units/${current.id}`, "PATCH", {
        label: current.label,
        kind: current.kind,
        status: current.status,
        // A blank box is sent as null, which clears it. Left out, the old
        // value stayed while the toast said saved.
        bedrooms: current.bedrooms,
        bathrooms: current.bathrooms !== null ? Number.parseFloat(current.bathrooms) : null,
        squareFeet: current.squareFeet,
        marketRentCents: current.marketRentCents,
      });
    },
    onSuccess: () => {
      toast({ title: `${vocab.titleSingular} saved`, description: "Any lease pointing at it shows the new label too." });
      setDraft(null);
      onOpenChange(false);
      onDone();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });

  function patch(next: Partial<UnitRow>) {
    if (!current) return;
    setDraft({ ...current, ...next });
  }

  return (
    <Dialog open={active} onOpenChange={(o) => { if (!o) setDraft(null); onOpenChange(o); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit {current ? `“${current.label}”` : vocab.singular}</DialogTitle>
          <DialogDescription>
            Renaming updates the display label on every lease pointing at this {vocab.singular},
            so a work order can't be dispatched to the old door number.
          </DialogDescription>
        </DialogHeader>

        {current && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="edit-unit-label" className="text-xs">Label *</Label>
              <Input id="edit-unit-label" value={current.label} onChange={(e) => patch({ label: e.target.value })} className="h-9 mt-1" autoComplete="off" />
            </div>
            <KindSelect id="edit-unit-kind" value={current.kind} onChange={(k) => patch({ kind: k })} />
            <div className="sm:col-span-2">
              <StatusSelect id="edit-unit-status" value={current.status} onChange={(s) => patch({ status: s })} />
            </div>
            <div>
              <Label htmlFor="edit-unit-bedrooms" className="text-xs">Bedrooms</Label>
              <Input
                id="edit-unit-bedrooms" type="number" min={0}
                value={current.bedrooms ?? ""}
                onChange={(e) => patch({ bedrooms: intOrUndefined(e.target.value) ?? null })}
                className="h-9 mt-1"
              />
            </div>
            <div>
              <Label htmlFor="edit-unit-bathrooms" className="text-xs">Bathrooms</Label>
              <Input
                id="edit-unit-bathrooms" type="number" min={0} step="0.5"
                value={current.bathrooms ?? ""}
                onChange={(e) => patch({ bathrooms: e.target.value.trim() === "" ? null : e.target.value })}
                className="h-9 mt-1"
              />
            </div>
            <div>
              <Label htmlFor="edit-unit-sqft" className="text-xs">Square feet</Label>
              <Input
                id="edit-unit-sqft" type="number" min={0}
                value={current.squareFeet ?? ""}
                onChange={(e) => patch({ squareFeet: intOrUndefined(e.target.value) ?? null })}
                className="h-9 mt-1"
              />
            </div>
            <div>
              <Label htmlFor="edit-unit-rent" className="text-xs">Asking rent ($/mo)</Label>
              <Input
                id="edit-unit-rent" type="number" min={0}
                value={current.marketRentCents !== null ? String(current.marketRentCents / 100) : ""}
                onChange={(e) => patch({ marketRentCents: dollarsToCents(e.target.value) ?? null })}
                className="h-9 mt-1"
              />
            </div>
            {current.activeLeaseCount > 0 && (
              <p className="sm:col-span-2 text-micro text-muted-foreground">
                Somebody lives here right now ({countUnits(current.activeLeaseCount, vocab)} active
                lease{current.activeLeaseCount === 1 ? "" : "s"}). Asking rent is what you would
                quote today — it is not what the sitting tenant pays, and changing it does not touch
                their lease.
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => { setDraft(null); onOpenChange(false); }}>{Verbs.CANCEL}</Button>
          <Button
            disabled={!current || current.label.trim() === "" || save.isPending}
            onClick={() => save.mutate()}
            data-testid="button-edit-unit-submit"
          >
            {Verbs.SAVE}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Bulk create
// ---------------------------------------------------------------------------

function BulkCreateDialog({
  open, onOpenChange, propertyId, onDone,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  propertyId: number;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [mode, setMode] = useState<"range" | "list">("range");
  const [kind, setKind] = useState<RentalUnitKind>("unit");
  const [status, setStatus] = useState<RentalUnitStatus>("active");
  const [prefix, setPrefix] = useState("Lot ");
  const [suffix, setSuffix] = useState("");
  const [start, setStart] = useState("1");
  const [end, setEnd] = useState("60");
  const [padTo, setPadTo] = useState("0");
  const [text, setText] = useState("");
  const [report, setReport] = useState<UnitBulkCreateReport | null>(null);

  const vocab = unitVocabulary(kind);

  const spec = useMemo(() => (
    mode === "range"
      ? {
          mode: "range" as const,
          prefix,
          suffix,
          start: Number.parseInt(start, 10),
          end: Number.parseInt(end, 10),
          padTo: Number.parseInt(padTo, 10) || 0,
        }
      : { mode: "list" as const, text }
  ), [mode, prefix, suffix, start, end, padTo, text]);

  // PREVIEW, from the same pure function the server expands with. The operator
  // sees the exact labels before anything is written; the server re-expands the
  // SPEC rather than trusting a client-sent array, so preview and write cannot
  // diverge.
  const preview = useMemo(() => expandUnitLabels(spec), [spec]);

  // allow-no-invalidation: onSuccess calls the panel's onDone(), which
  // invalidates the unit list and the occupancy snapshot.
  const create = useMutation({
    mutationFn: () =>
      postJson<UnitBulkCreateReport & { propertyId: number; kind: RentalUnitKind }>(
        `/api/rentals/properties/${propertyId}/units/bulk`,
        { spec, kind, status },
      ),
    onSuccess: (result) => {
      setReport(result);
      toast({ title: "Bulk create finished", description: describeBulkCreateReport(result, vocab) });
      onDone();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) setReport(null); onOpenChange(o); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add {vocab.plural} in bulk</DialogTitle>
          <DialogDescription>
            Safe to run twice. Labels are unique per property, so a re-run creates only what is
            missing and reports what was already there — it never duplicates a slot and never
            overwrites one you have edited.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <KindSelect id="bulk-kind" value={kind} onChange={setKind} />
          <StatusSelect id="bulk-status" value={status} onChange={setStatus} />

          <div className="sm:col-span-2">
            <Label htmlFor="bulk-mode" className="text-xs">How</Label>
            <Select value={mode} onValueChange={(v) => { setMode(v as "range" | "list"); setReport(null); }}>
              <SelectTrigger id="bulk-mode" className="h-9 mt-1" aria-label="Bulk entry method">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="range">A numbered range — “{vocab.rangePrefixExample}1” to “{vocab.rangePrefixExample}60”</SelectItem>
                <SelectItem value="list">A pasted list of labels</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {mode === "range" ? (
            <>
              <div>
                <Label htmlFor="bulk-prefix" className="text-xs">Prefix</Label>
                <Input id="bulk-prefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} className="h-9 mt-1" placeholder={vocab.rangePrefixExample} />
              </div>
              <div>
                <Label htmlFor="bulk-suffix" className="text-xs">Suffix</Label>
                <Input id="bulk-suffix" value={suffix} onChange={(e) => setSuffix(e.target.value)} className="h-9 mt-1" placeholder="(none)" />
              </div>
              <div>
                <Label htmlFor="bulk-start" className="text-xs">From</Label>
                <Input id="bulk-start" type="number" min={0} value={start} onChange={(e) => setStart(e.target.value)} className="h-9 mt-1" />
              </div>
              <div>
                <Label htmlFor="bulk-end" className="text-xs">To</Label>
                <Input id="bulk-end" type="number" min={0} value={end} onChange={(e) => setEnd(e.target.value)} className="h-9 mt-1" />
              </div>
              <div className="sm:col-span-2">
                <Label htmlFor="bulk-pad" className="text-xs">Zero-pad numbers to</Label>
                <Input id="bulk-pad" type="number" min={0} max={8} value={padTo} onChange={(e) => setPadTo(e.target.value)} className="h-9 mt-1" />
                <p className="text-micro text-muted-foreground mt-1">
                  0 for none. Pad to 3 and “{vocab.rangePrefixExample}7” becomes
                  “{vocab.rangePrefixExample}007”, so it sorts next to 008 instead of after 70.
                </p>
              </div>
            </>
          ) : (
            <div className="sm:col-span-2">
              <Label htmlFor="bulk-list" className="text-xs">Labels</Label>
              <Textarea
                id="bulk-list"
                value={text}
                onChange={(e) => setText(e.target.value)}
                className="mt-1 font-mono text-xs"
                rows={7}
                placeholder={`${vocab.labelExample}\n…one per line (commas and semicolons also split)`}
                aria-describedby="bulk-list-help"
              />
              <p id="bulk-list-help" className="text-micro text-muted-foreground mt-1">
                Up to {UNIT_BULK_MAX_LABELS} at a time. Blank lines are ignored; a label repeated in
                the paste is attempted once and called out below.
              </p>
            </div>
          )}

          <div className="sm:col-span-2 rounded-md border border-border bg-muted/30 p-3" aria-live="polite">
            {!preview.ok ? (
              <p className="text-xs text-acr-warning" data-testid="bulk-preview-error">{preview.error}</p>
            ) : (
              <div className="text-xs space-y-1" data-testid="bulk-preview">
                <p>
                  <strong className="tabular-nums">{preview.expansion.labels.length}</strong>{" "}
                  {preview.expansion.labels.length === 1 ? vocab.singular : vocab.plural} will be attempted:{" "}
                  <span className="font-mono">
                    {preview.expansion.labels.slice(0, 4).join(", ")}
                    {preview.expansion.labels.length > 4
                      ? ` … ${preview.expansion.labels[preview.expansion.labels.length - 1]}`
                      : ""}
                  </span>
                </p>
                {preview.expansion.duplicateLabels.length > 0 && (
                  <p className="text-muted-foreground">
                    Repeated in your input (attempted once):{" "}
                    <span className="font-mono">{preview.expansion.duplicateLabels.join(", ")}</span>
                  </p>
                )}
              </div>
            )}
          </div>

          {report && (
            <div className="sm:col-span-2 rounded-md border border-border p-3 text-xs space-y-1" data-testid="bulk-result">
              <p className="font-medium">{describeBulkCreateReport(report, vocab)}</p>
              {report.existedCount > 0 && (
                <p className="text-muted-foreground">
                  Already there:{" "}
                  <span className="font-mono">{report.existed.slice(0, 12).join(", ")}{report.existed.length > 12 ? " …" : ""}</span>
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => { setReport(null); onOpenChange(false); }}>Close</Button>
          <Button
            disabled={!preview.ok || create.isPending}
            onClick={() => create.mutate()}
            data-testid="button-bulk-create-submit"
          >
            {Verbs.CREATE} {preview.ok ? countUnits(preview.expansion.labels.length, vocab) : vocab.plural}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Rent-roll import
// ---------------------------------------------------------------------------
//
// `POST /api/parcels/:id/rent-roll/preview` and `.../import` have existed since
// BH-3 and had ZERO callers anywhere in the repo — the classic "built but
// unwired" defect. Its payload already carries `unitKind`, which is the only
// path in the product by which a whole park's worth of PADS can be created in
// one action. Unwired, that was a column that could hold a value rather than an
// inventory an operator has.
//
// The parser is deliberately dumb: columns in a fixed order, previewed
// row-by-row before anything is sent. It does not sniff
// headers or guess column meanings — a mis-guessed column here would silently
// write the wrong rent onto somebody's tenancy.

/** A row the import does not bring in whole, in the server's words. */
interface RowLeftOut {
  /** Counted from 1, as the rows were read. */
  row: number;
  unit: string;
  message: string;
}

const LEFT_OUT_SHOWN = 10;

function RowsLeftOut({ rows, title, testId }: { rows: RowLeftOut[]; title: string; testId: string }) {
  if (rows.length === 0) return null;
  const more = rows.length - LEFT_OUT_SHOWN;
  return (
    <div className="mt-1 text-acr-warning" data-testid={testId}>
      <p>{title}</p>
      <ul className="list-disc pl-4">
        {rows.slice(0, LEFT_OUT_SHOWN).map((r) => <li key={r.row}>{`Row ${r.row}, ${r.unit}: ${r.message}`}</li>)}
      </ul>
      {more > 0 && <p>{`And ${more} more ${more === 1 ? "row" : "rows"}.`}</p>}
    </div>
  );
}

/** What the import answers with, as far as this dialog reads it. */
interface RentRollImportSummary {
  createdUnits?: number;
  existingUnits?: number;
  createdLeases?: number;
  createdTenants?: number;
  createdCharges?: number;
  monthAlreadyPaidLeases?: number;
  endedLeases?: number;
  futureStartLeases?: number;
  partialPeriodLeases?: number;
  rowsLeftOut?: RowLeftOut[];
  leadPaint?: Parameters<typeof ImportedLeadPaint>[0]["notice"] | null;
}

/** The import adds such a row as a past lease and a former tenant, and never charges it. */
function leaseIsOver(r: RentRollPasteRow): boolean {
  return !r.isVacant && !!r.leaseEnd && r.leaseEnd < todayForInput();
}

/** One pasted row, as it was read, so a column in the wrong place is seen before it is sent. */
function pastedRowText(r: RentRollPasteRow): string {
  const who = r.isVacant ? "vacant" : [r.tenantFirst, r.tenantLast].filter(Boolean).join(" ");
  return [
    `${r.unit}: ${who}`,
    r.isVacant && r.rentCents === 0 ? null : `${formatCents(r.rentCents)}${r.isVacant ? " asking" : " a month"}`,
    r.securityDepositCents === undefined ? null : `${formatCents(r.securityDepositCents)} deposit`,
    r.leaseStart ? `from ${r.leaseStart}` : null,
    r.leaseEnd ? `to ${r.leaseEnd}${leaseIsOver(r) ? " (already ended, no rent)" : ""}` : null,
    r.email ?? null,
    r.phone ?? null,
  ].filter(Boolean).join(", ");
}

function RentRollImportDialog({
  open, onOpenChange, propertyId, asksLeadPaint, onDone,
}: {
  asksLeadPaint: boolean;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  propertyId: number;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [kind, setKind] = useState<RentalUnitKind>("unit");
  // The property's own state until someone changes it: it picks the late-fee and
  // deposit rules, so it is never guessed.
  const [stateTyped, setState] = useState<string | null>(null);
  const property = useProperty(open ? propertyId : null);
  const state = stateTyped ?? stateCodeOf(property.data?.state) ?? "";
  // No answer to start with: either one, assumed wrongly, is a month's rent.
  const [monthRent, setMonthRent] = useState<"owed" | "already_paid" | null>(null);
  const [text, setText] = useState("");
  const [summary, setSummary] = useState<RentRollImportSummary | null>(null);

  const vocab = unitVocabulary(kind);
  const parsed = useMemo(() => parseRentRollPaste(text), [text]);
  const hasTenants = parsed.rows.some((r) => !r.isVacant);
  const over = parsed.rows.filter(leaseIsOver).length;

  const roll = {
    state: state.toUpperCase(),
    // The roll-level default for every row that does not carry its own
    // kind. This is the field that finally lets a park be imported AS a
    // park instead of as 60 apartments.
    unitKind: kind,
    currentMonthRent: monthRent ?? undefined,
    units: parsed.rows,
  };
  const readable = parsed.rows.length > 0 && parsed.errors.length === 0 && stateCodeOf(state) !== null;
  // onDone() invalidates the unit list and the occupancy snapshot; the leases
  // it created are on the Leases tab beside this one.
  const run = useMutation({
    // The rows as typed, so the screen knows which ones its answer is about.
    mutationFn: (_rows: string) => postJson<RentRollImportSummary>(`/api/parcels/${propertyId}/rent-roll/import`, roll),
    onSuccess: (result) => {
      setSummary(result);
      toast({
        title: "Rent roll imported",
        description: `${result.createdUnits ?? 0} new ${vocab.plural}, ${result.existingUnits ?? 0} already there.`,
      });
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      onDone();
    },
    onError: (e) => toast({ title: getErrorTitle(e), description: getErrorMessage(e), variant: "destructive" }),
  });
  // Which rows would be left out, before anything is saved. Once these rows are
  // in, the result below says it instead.
  const checking = open && hasTenants && readable && !run.isPending && !(summary && run.variables === text);
  const check = useQuery({
    queryKey: [`/api/parcels/${propertyId}/rent-roll/preview`, text, state, run.submittedAt],
    enabled: checking,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      // A pause in typing first; another key press starts this over.
      await new Promise((r) => setTimeout(r, 400));
      if (signal.aborted) throw new Error("The rows changed.");
      return postJson<{ rowsLeftOut?: RowLeftOut[] }>(`/api/parcels/${propertyId}/rent-roll/preview`, roll);
    },
  });

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) setSummary(null); onOpenChange(o); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import a seller's rent roll</DialogTitle>
          <DialogDescription>
            Creates the units, the tenants and their leases in one pass. Vacant rows are kept too,
            so your occupancy counts them.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <KindSelect id="import-kind" value={kind} onChange={setKind} />
          <div>
            <Label htmlFor="import-state" className="text-xs">State *</Label>
            <Input
              id="import-state"
              value={state}
              onChange={(e) => setState(e.target.value.slice(0, 2))}
              className="h-9 mt-1"
              maxLength={2}
              aria-describedby="import-state-help"
            />
            <p id="import-state-help" className="text-micro text-muted-foreground mt-1">
              Two letters. It sets the late-fee and deposit rules on every lease created here.
            </p>
          </div>

          <div className="sm:col-span-2">
            <Label htmlFor="import-rows" className="text-xs">Rows</Label>
            <Textarea
              id="import-rows"
              value={text}
              onChange={(e) => setText(e.target.value)}
              className="mt-1 font-mono text-xs"
              rows={8}
              placeholder={`${vocab.labelExample}, Maria, Lopez, 1400\n${vocab.labelExample.replace(/\d+$/, "15")}, , , 1350`}
              aria-describedby="import-rows-help"
            />
            <p id="import-rows-help" className="text-micro text-muted-foreground mt-1">
              One row per {vocab.singular}, copied from a spreadsheet or typed with commas:{" "}
              <span className="font-mono">{RENT_ROLL_COLUMNS.join(", ")}</span>. The last five can be left
              off. Leave both names empty for a vacant {vocab.singular}, and its rent is read as the asking
              rent. If you type the commas, write 1400 and not 1,400.
            </p>
          </div>

          <div className="sm:col-span-2 rounded-md border border-border bg-muted/30 p-3 text-xs space-y-1" aria-live="polite">
            {parsed.errors.length > 0 && (
              <p className="text-acr-warning" data-testid="import-parse-errors">{parsed.errors.join(" ")}</p>
            )}
            <p data-testid="import-preview">
              <strong className="tabular-nums">{parsed.rows.length}</strong> rows ·{" "}
              <strong className="tabular-nums">{parsed.rows.filter((r) => r.isVacant).length}</strong> vacant
            </p>
            {parsed.rows.length > 0 && (
              <ul className="max-h-40 overflow-y-auto space-y-0.5" data-testid="import-rows-read" tabIndex={0} aria-label="Rows as read">
                {parsed.rows.map((r) => <li key={r.unit}>{pastedRowText(r)}</li>)}
              </ul>
            )}
            {over > 0 && (
              <p className="text-acr-warning" data-testid="import-leases-over">
                {over === 1 ? "1 lease has" : `${over} leases have`} already ended. Each comes in as a past tenant and is
                never charged rent. If the tenant stayed on, write MTM as the lease end.
              </p>
            )}
            {checking && check.data && <RowsLeftOut rows={check.data.rowsLeftOut ?? []} title="These rows won't come in whole:" testId="import-preview-left-out" />}
            {checking && check.isError && (
              <p className="text-acr-warning" data-testid="import-preview-failed">
                Couldn't check which of these rows will be left out. The import names them when it is done.
              </p>
            )}
          </div>

          {hasTenants && (
            <fieldset className="sm:col-span-2">
              <legend className="text-xs font-medium">Has this month's rent already been paid? *</legend>
              <RadioGroup value={monthRent ?? ""} onValueChange={(v) => setMonthRent(v === "owed" ? "owed" : "already_paid")} className="mt-2 gap-2">
                <div className="flex items-start gap-2">
                  <RadioGroupItem value="already_paid" id="import-month-paid" data-testid="radio-import-month-paid" />
                  <Label htmlFor="import-month-paid" className="text-xs font-normal">Yes. Start charging next month.</Label>
                </div>
                <div className="flex items-start gap-2">
                  <RadioGroupItem value="owed" id="import-month-owed" data-testid="radio-import-month-owed" />
                  <Label htmlFor="import-month-owed" className="text-xs font-normal">No. Charge each tenant this month's rent now.</Label>
                </div>
              </RadioGroup>
              <p className="text-micro text-muted-foreground mt-1">
                If it differs by tenant, pick the usual one and correct the others on the Rent roll.
              </p>
            </fieldset>
          )}

          {summary && (
            <div className="sm:col-span-2 rounded-md border border-border p-3 text-xs" data-testid="import-result">
              <p>
                {String(summary.createdUnits ?? 0)} new {vocab.plural}, {String(summary.existingUnits ?? 0)} already there,{" "}
                {String(summary.createdLeases ?? 0)} leases, {String(summary.createdTenants ?? 0)} tenants.
              </p>
              <p className="mt-1" data-testid="import-result-rent">
                {`This month's rent was charged on ${summary.createdCharges ?? 0} of the new leases`}
                {summary.monthAlreadyPaidLeases ? ` and recorded as already paid on ${summary.monthAlreadyPaidLeases}` : ""}.
              </p>
              {([
                [summary.endedLeases, "already ended, so the tenant is a past tenant and pays no rent"],
                [summary.futureStartLeases, "not started yet, so this month was not charged"],
                [summary.partialPeriodLeases, "starting or ending partway through this month, so this month was not charged"],
              ] as const).filter(([n]) => !!n).map(([n, why]) => (
                <p key={why} className="mt-1" data-testid="import-result-uncharged">{`${n} of the leases: ${why}.`}</p>
              ))}
              <RowsLeftOut rows={summary.rowsLeftOut ?? []} title="These rows did not come in whole:" testId="import-result-left-out" />
              {asksLeadPaint && summary.leadPaint && <ImportedLeadPaint propertyId={propertyId} notice={summary.leadPaint} />}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => { setSummary(null); onOpenChange(false); }}>Close</Button>
          <Button
            // A refused row is DROPPED, so importing with errors present would
            // quietly bring in fewer tenancies than the operator pasted. Fix
            // the named lines first.
            disabled={parsed.rows.length === 0 || parsed.errors.length > 0 || stateCodeOf(state) === null || (hasTenants && monthRent === null) || run.isPending}
            onClick={() => run.mutate(text)}
            data-testid="button-import-rent-roll-submit"
          >
            {Verbs.IMPORT} {parsed.rows.length} rows
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
