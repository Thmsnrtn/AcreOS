/**
 * /inspections/:id — one rental inspection, and what a move-out one means for the deposit.
 *
 * Imelda §2.10: "every wall, every appliance, every floor, with a
 * timestamp, before I release the security deposit."
 *
 * Reached from a lease's Inspections button on /leases, where one is recorded.
 * Photos are added here. Signatures are the operator's own note that a paper
 * copy was signed: nobody signs in the app.
 */

import { useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link, useRoute } from "wouter";
import {
  ArrowLeft, ClipboardCheck, Camera, Calendar, Pencil, User, AlertTriangle, PlusCircle, Trash2, Save, Upload,
} from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { InspectionForm, type InspectionValues } from "@/components/rentals/inspection-form";
import { formatCalendarDate } from "@/lib/calendar-date";
import { formatDate } from "@/lib/format";
import { TableScroll } from "@/components/ui/table";
import { patchJson, postJson, refusalFrom } from "@/lib/lease-form";
import { formatCents } from "@shared/finance/cents";
import { INSPECTION_KIND_NAMES, ROOM_CONDITION_NAMES, type InspectedRoom } from "@shared/rental/inspections";
import type { InspectionKind } from "@shared/schema";

interface Inspection {
  id: string;
  propertyId: number;
  leaseId: string | null;
  kind: InspectionKind;
  inspectionDate: string;
  conductedBy: string | null;
  checklist: InspectedRoom[];
  /** imageUrl null: the picture can't be opened. */
  photos: Array<{ area: string | null; timestamp: string | null; imageUrl: string | null }>;
  tenantSignedAt: string | null;
  landlordSignedAt: string | null;
  notes: string | null;
  /** The property, unit and tenants, named by the server. */
  label: string | null;
  photoStorageAvailable: boolean;
}
interface InspectionDetail { inspection: Inspection }

interface DeductionDraft {
  description: string;
  amountCents: string;
  category: string;
}

const fmtUsdCents = formatCents;

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

function conditionTone(c: string): "default" | "secondary" | "outline" | "destructive" {
  if (c === "damaged") return "destructive";
  if (c === "fair") return "default";
  if (c === "excellent" || c === "good") return "secondary";
  return "outline";
}

export default function InspectionDetailPage() {
  useDocumentTitle("Inspection — RangeMeridian");
  const [, params] = useRoute("/inspections/:id");
  const id = params?.id ?? "";

  const detail = useQuery<InspectionDetail>({
    queryKey: ["/api/inspections", id],
    enabled: !!id,
    queryFn: async () => {
      const res = await fetch(`/api/inspections/${id}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  // A refusal is shown by the app's own error message.
  const sign = useMutation({
    mutationFn: (who: "tenant" | "landlord") => postJson(`/api/inspections/${id}/sign-${who}`, {}),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["/api/inspections", id] }); },
  });
  const [editing, setEditing] = useState(false);
  const edit = useMutation({
    mutationFn: (values: InspectionValues) => patchJson(`/api/inspections/${id}`, values),
    onSuccess: () => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: ["/api/inspections", id] });
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/properties"] });
    },
  });

  if (!id) return <PageShell label="Inspection"><Card><CardContent>Invalid id</CardContent></Card></PageShell>;
  if (detail.isLoading) return <PageShell label="Inspection"><Skeleton className="h-32" /></PageShell>;
  if (detail.isError) return <PageShell label="Inspection"><QueryErrorFor q={detail} what="this inspection" /></PageShell>;
  if (!detail.data) return <PageShell label="Inspection"><Card><CardContent>Not found.</CardContent></Card></PageShell>;

  const { inspection } = detail.data;
  const damagedAreas = inspection.checklist.filter((c) => c.condition === "damaged");
  const title = INSPECTION_KIND_NAMES[inspection.kind];

  return (
    <PageShell label={title}>
      <div className="mb-6">
        <Link href="/leases" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ArrowLeft className="w-3 h-3" aria-hidden="true" /> Leases
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2 mt-1">
          <ClipboardCheck className="w-6 h-6 text-primary" aria-hidden="true" />
          {title}
        </h1>
        <div className="flex flex-wrap items-center gap-2 mt-2 text-sm text-muted-foreground">
          <Calendar className="w-3 h-3" aria-hidden="true" /> {formatCalendarDate(inspection.inspectionDate)}
          {inspection.conductedBy && (
            <>
              · <User className="w-3 h-3" aria-hidden="true" /> {inspection.conductedBy}
            </>
          )}
          {inspection.label && <span data-testid="inspection-place">· {inspection.label}</span>}
        </div>
      </div>

      {/* What was found */}
      <Card className="mb-6">
        <CardHeader className="flex-row items-start justify-between gap-3 space-y-0">
          <CardTitle className="text-base">What was found</CardTitle>
          {!editing && (
            <Button size="sm" variant="outline" onClick={() => setEditing(true)} data-testid="button-edit-inspection">
              <Pencil className="w-4 h-4 mr-1" aria-hidden="true" /> Correct this
            </Button>
          )}
        </CardHeader>
        <CardContent className={editing ? undefined : "p-0"}>
          {editing ? (
            <>
              {(inspection.tenantSignedAt || inspection.landlordSignedAt) && (
                <p className="mb-3 text-sm text-acr-warning" data-testid="edit-clears-signed">
                  Saving a change clears the signed marks below, because what was signed will no longer match.
                </p>
              )}
              <InspectionForm
                initial={{
                  kind: inspection.kind,
                  inspectionDate: String(inspection.inspectionDate).slice(0, 10),
                  conductedBy: inspection.conductedBy,
                  checklist: inspection.checklist,
                  notes: inspection.notes,
                }}
                saving={edit.isPending}
                error={edit.error}
                submitLabel="Save changes"
                onSubmit={(values) => edit.mutate(values)}
                onCancel={() => { edit.reset(); setEditing(false); }}
              />
            </>
          ) : (
            <>
              {inspection.checklist.length === 0 ? (
                <p className="px-4 pb-4 text-sm text-muted-foreground">No rooms were rated.</p>
              ) : (
                <TableScroll>
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                      <th className="px-3 py-2 text-left font-medium">Room</th>
                      <th className="px-3 py-2 text-left font-medium">Condition</th>
                      <th className="px-3 py-2 text-left font-medium">Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inspection.checklist.map((c, i) => (
                      <tr key={i} className="border-b border-border/40">
                        <td className="px-3 py-2 font-medium">{c.area}</td>
                        <td className="px-3 py-2"><Badge variant={conditionTone(c.condition)} className="text-xs">{ROOM_CONDITION_NAMES[c.condition]}</Badge></td>
                        <td className="px-3 py-2 text-muted-foreground text-xs">{c.notes ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </TableScroll>
              )}
              {inspection.notes && <p className="px-4 py-3 text-sm whitespace-pre-wrap">{inspection.notes}</p>}
            </>
          )}
        </CardContent>
      </Card>

      <InspectionPhotos inspection={inspection} />

      {/* The operator's own note that a paper copy was signed. Nobody signs here. */}
      <Card className="mb-6">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Signed copy</CardTitle>
          <CardDescription>
            Nobody signs here. If you both signed a paper copy, mark it so you know to look for it.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          {([["tenant", "Tenant", inspection.tenantSignedAt], ["landlord", "Landlord", inspection.landlordSignedAt]] as const).map(([who, name, on]) => (
            <div key={who}>
              <div className="text-xs text-muted-foreground">{name}</div>
              {on ? (
                <span className="text-sm" data-testid={`signed-${who}`}>You marked this signed on paper, {formatDate(on)}</span>
              ) : (
                <Button size="sm" variant="outline" onClick={() => sign.mutate(who)} disabled={sign.isPending} data-testid={`button-signed-${who}`}>
                  Mark signed on paper
                </Button>
              )}
            </div>
          ))}
        </CardContent>
      </Card>

      {/* Deposit reconciliation — only for move_out */}
      {inspection.kind === "move_out" && inspection.leaseId && (
        <SecurityDepositReconcile
          // Worked out from the damaged rooms, so a correction starts it again.
          key={damagedAreas.map((d) => d.area).join("|")}
          inspectionId={inspection.id}
          leaseId={inspection.leaseId}
          damagedAreas={damagedAreas}
        />
      )}
    </PageShell>
  );
}

function InspectionPhotos({ inspection }: { inspection: Inspection }) {
  const picker = useRef<HTMLInputElement>(null);
  const [area, setArea] = useState("");
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      const form = new FormData();
      for (const f of files) form.append("photos", f);
      if (area) form.append("area", area);
      const res = await fetch(`/api/inspections/${inspection.id}/photos`, { method: "POST", credentials: "include", headers: csrf(), body: form })
        .catch(() => { throw new Error("We couldn't reach RangeMeridian, so no photo was saved. Check your connection and try again."); });
      if (!res.ok) throw await refusalFrom(res);
    },
    // Part of a batch can be saved before one fails, so the page is read again either way.
    onSettled: () => {
      if (picker.current) picker.current.value = "";
      void queryClient.invalidateQueries({ queryKey: ["/api/inspections", inspection.id] });
    },
  });
  const off = !inspection.photoStorageAvailable;

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Camera className="w-4 h-4" aria-hidden="true" /> Photos ({inspection.photos.length})
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {off ? (
          <p className="text-sm text-muted-foreground" data-testid="inspection-photos-off">
            Photo storage isn't connected yet, so photos can't be added here. Keep them on your phone for now.
          </p>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            {inspection.checklist.length > 0 && (
              <div>
                <Label htmlFor="photo-room" className="text-xs">Room</Label>
                <select
                  id="photo-room"
                  value={area}
                  onChange={(e) => setArea(e.target.value)}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="">No room in particular</option>
                  {[...new Set(inspection.checklist.map((c) => c.area))].map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </div>
            )}
            <input
              ref={picker}
              type="file"
              multiple
              accept="image/*"
              className="hidden"
              aria-label="Choose inspection photos"
              onChange={(e) => { const files = [...(e.target.files ?? [])]; if (files.length > 0) upload.mutate(files); }}
            />
            <Button size="sm" variant="outline" disabled={upload.isPending} onClick={() => picker.current?.click()}>
              <Upload className="w-4 h-4 mr-1" aria-hidden="true" /> {upload.isPending ? "Adding…" : "Add photos"}
            </Button>
            <span className="text-xs text-muted-foreground">Up to 10 at a time.</span>
          </div>
        )}
        {inspection.photos.length > 0 && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            {inspection.photos.map((p, i) => {
              const caption = [p.area, p.timestamp ? `added ${formatDate(p.timestamp)}` : null].filter(Boolean).join(", ");
              return (
                <figure key={i}>
                  {p.imageUrl ? (
                    <a href={p.imageUrl} target="_blank" rel="noreferrer" className="block">
                      <img src={p.imageUrl} alt={p.area ? `${p.area}, photo ${i + 1}` : `Photo ${i + 1}`} className="w-full h-32 object-cover rounded border" />
                    </a>
                  ) : (
                    <p className="flex h-32 items-center justify-center rounded border border-dashed p-2 text-center text-xs text-muted-foreground">
                      This photo can't be opened right now.
                    </p>
                  )}
                  {caption && <figcaption className="text-xs text-muted-foreground mt-1 truncate">{caption}</figcaption>}
                </figure>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

interface DepositResponse {
  deposit: {
    id: string;
    leaseId: string;
    heldCents: number;
    deductions: Array<{ description: string; amountCents: number; category?: string }>;
    deductionsTotalCents: number | null;
    refundCents: number | null;
    refundedAt: string | null;
    statutoryDeadline: string | null;
  };
  refundCents: number;
  totalDeductions: number;
}

interface LeaseDepositRead {
  /** Null until the lease is ended, which is what opens the record. */
  deposit: { heldCents: number; deductions: Array<{ description: string; amountCents: number; category?: string }>; moveOutInspectionId: string | null } | null;
}

function SecurityDepositReconcile({ inspectionId, leaseId, damagedAreas }: {
  inspectionId: string;
  leaseId: string;
  damagedAreas: InspectedRoom[];
}) {
  const read = useQuery<LeaseDepositRead>({
    queryKey: ["/api/leases", leaseId, "security-deposit"],
    queryFn: async () => {
      const res = await fetch(`/api/leases/${leaseId}/security-deposit`, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: security deposit`);
      return res.json();
    },
  });
  const deposit = read.data?.deposit;
  // What was already worked out here comes back, rather than starting from $0.
  const saved = deposit?.moveOutInspectionId === inspectionId ? deposit.deductions : [];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-acr-warning" aria-hidden="true" />
          What to keep from the deposit
        </CardTitle>
        <CardDescription>
          One line for each thing you are charging for. The deadline, and recording what you sent back, are on the{" "}
          <Link href="/rent-roll" className="underline">Rent roll</Link>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {read.isError ? (
          <QueryErrorFor q={read} what="this lease's deposit" />
        ) : read.isLoading ? (
          <Skeleton className="h-24" />
        ) : !deposit ? (
          <p className="text-sm text-muted-foreground" data-testid="deposit-not-open">
            No deposit record is open on this lease yet. End the lease on the{" "}
            <Link href="/leases" className="underline">Leases</Link> page first: that opens one from the deposit on the lease.
          </p>
        ) : (
          <DeductionsForm
            inspectionId={inspectionId}
            heldCents={deposit.heldCents}
            initial={
              saved.length > 0
                ? saved.map((d) => ({ description: d.description, amountCents: (d.amountCents / 100).toFixed(2), category: d.category ?? "" }))
                : damagedAreas.length > 0
                  ? damagedAreas.map((d) => ({ description: `${d.area} damage`, amountCents: "0", category: d.area }))
                  : [{ description: "", amountCents: "0", category: "" }]
            }
          />
        )}
      </CardContent>
    </Card>
  );
}

function DeductionsForm({ inspectionId, heldCents, initial }: { inspectionId: string; heldCents: number; initial: DeductionDraft[] }) {
  const { toast } = useToast();
  const [deductions, setDeductions] = useState<DeductionDraft[]>(initial);
  // Counted in the total but refused by the record, so it is asked for first.
  const undescribed = deductions.some((d) => parseFloat(d.amountCents) > 0 && !d.description.trim());

  const reconcile = useMutation<DepositResponse, Error>({
    mutationFn: async () => {
      const cleanedDeductions = deductions
        .filter((d) => d.description.trim() && parseFloat(d.amountCents) > 0)
        .map((d) => ({
          description: d.description.trim(),
          amountCents: Math.round(parseFloat(d.amountCents) * 100),
          category: d.category.trim() || undefined,
        }));
      return postJson<DepositResponse>(`/api/inspections/${inspectionId}/reconcile-deposit`, { deductions: cleanedDeductions });
    },
    onSuccess: (r: DepositResponse) => {
      toast({ title: "Deposit worked out", description: `Refund: ${fmtUsdCents(r.refundCents)}. Nothing has been sent to the tenant.` });
      queryClient.invalidateQueries({ queryKey: ["/api/inspections", inspectionId] });
      queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
    },
  });

  const totalDeductionsCents = deductions.reduce((s, d) => {
    const v = parseFloat(d.amountCents);
    return s + (Number.isFinite(v) ? Math.round(v * 100) : 0);
  }, 0);
  const refundCents = Math.max(0, heldCents - totalDeductionsCents);

  return (
    <>
        {/* Tiles */}
        <div className="grid grid-cols-3 gap-3">
          <Card className="p-3">
            <div className="text-xs text-muted-foreground">Held</div>
            <div className="text-xl font-semibold">{fmtUsdCents(heldCents)}</div>
          </Card>
          <Card className="p-3">
            <div className="text-xs text-muted-foreground">Deductions</div>
            <div className="text-xl font-semibold text-acr-neg">{fmtUsdCents(totalDeductionsCents)}</div>
          </Card>
          <Card className="p-3">
            <div className="text-xs text-muted-foreground">Refund</div>
            <div className={`text-xl font-semibold ${refundCents === 0 ? "text-acr-warning" : "text-acr-pos"}`}>
              {fmtUsdCents(refundCents)}
            </div>
          </Card>
        </div>

        <Separator />

        <div className="space-y-2">
          {deductions.map((d, idx) => (
            <div key={idx} className="grid grid-cols-12 gap-2 items-end">
              <div className="col-span-6">
                <Label className="text-xs" htmlFor={`deficiency-${idx}-description`}>Description</Label>
                <Input
                  id={`deficiency-${idx}-description`}
                  value={d.description}
                  onChange={(e) => {
                    const next = [...deductions]; next[idx] = { ...next[idx], description: e.target.value }; setDeductions(next);
                  }}
                  className="h-8 text-xs"
                  placeholder="Carpet stain in master bedroom"
                />
              </div>
              <div className="col-span-3">
                <Label className="text-xs" htmlFor={`deficiency-${idx}-category`}>Category</Label>
                <Input
                  id={`deficiency-${idx}-category`}
                  value={d.category}
                  onChange={(e) => {
                    const next = [...deductions]; next[idx] = { ...next[idx], category: e.target.value }; setDeductions(next);
                  }}
                  className="h-8 text-xs"
                  placeholder="flooring"
                />
              </div>
              <div className="col-span-2">
                <Label className="text-xs" htmlFor={`deficiency-${idx}-amount`}>Amount ($)</Label>
                <Input
                  id={`deficiency-${idx}-amount`}
                  type="number"
                  value={d.amountCents}
                  onChange={(e) => {
                    const next = [...deductions]; next[idx] = { ...next[idx], amountCents: e.target.value }; setDeductions(next);
                  }}
                  className="h-8 text-xs text-right"
                />
              </div>
              <div className="col-span-1 flex justify-end">
                <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setDeductions(deductions.filter((_, i) => i !== idx))} aria-label="Remove line">
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          ))}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setDeductions([...deductions, { description: "", amountCents: "0", category: "" }])}
          >
            <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" /> Add line
          </Button>
        </div>

        {undescribed && <p role="alert" className="text-sm text-destructive">Say what each amount is for.</p>}
        {totalDeductionsCents > heldCents && (
          <p className="text-sm text-muted-foreground">
            This is {fmtUsdCents(totalDeductionsCents - heldCents)} more than you hold. The refund is $0.00, and the rest would have to be asked for separately.
          </p>
        )}
        <Button onClick={() => reconcile.mutate()} disabled={reconcile.isPending || undescribed} data-testid="button-save-deductions">
          <Save className="w-4 h-4 mr-1" aria-hidden="true" />
          {reconcile.isPending ? "Saving…" : "Save these amounts"}
        </Button>
    </>
  );
}
