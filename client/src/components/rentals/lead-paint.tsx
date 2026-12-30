/**
 * The two things the federal lead-paint gate needs from an operator on the
 * Leases page: the year the home was built, and, for one built before 1978, the
 * confirmation the server already asks for. Neither had a control anywhere, so
 * the gate never fired, and a lease it did refuse stayed a draft for good.
 *
 * The law is quoted by the server's own refusal and shown as sent. The
 * confirmation repeats that refusal's words, so there is one wording to review.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LeaseRefusal, parseYearBuilt, patchJson, refusalText, saveYearBuilt } from "@/lib/lease-form";
import { Verbs } from "@/lib/labels";
import { queryClient } from "@/lib/queryClient";
import { LEAD_PAINT_REFUSAL_CODE } from "@shared/rental/leadPaint";
import { api } from "@shared/routes";

/** True when the server refused because the disclosure is not confirmed. */
export function isLeadPaintRefusal(error: unknown): error is LeaseRefusal {
  return error instanceof LeaseRefusal && error.code === LEAD_PAINT_REFUSAL_CODE;
}

/** Said wherever a lease went ahead with no year built on its property. */
export const LEAD_PAINT_UNCHECKED =
  "The lead-paint rule for homes built before 1978 could not be checked, because no year built is recorded for this property.";

/** Said on each running lease that needs the disclosure and has none confirmed, and after an import. */
export const LEAD_PAINT_NOT_CONFIRMED =
  "This property needs the lead-paint disclosure for homes built before 1978, and none is confirmed yet.";

export function LeadPaintConfirmation({ id, refusal, checked, onChange }: {
  id: string;
  /** The refusal that asked for this. Null when nothing was refused: the lease is already running. */
  refusal: LeaseRefusal | null;
  checked: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <div className="space-y-3 rounded-md border border-border p-3 text-sm" data-testid={`${id}-notice`}>
      {refusal && <p role="alert">{refusal.message}</p>}
      <div className="flex items-start gap-2">
        <input
          id={id}
          type="checkbox"
          className="mt-0.5 h-4 w-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
        <Label htmlFor={id}>
          I confirm the EPA disclosure form and the &lsquo;Protect Your Family From Lead in Your Home&rsquo; pamphlet were
          provided, and the lead-paint disclosure is attached to this lease.
        </Label>
      </div>
    </div>
  );
}

/** Shown when activating a lease is refused for lead paint. */
export function LeadPaintActivationDialog({ refusal, isPending, error, onConfirm, onClose }: {
  refusal: LeaseRefusal; isPending: boolean; error: unknown; onConfirm: () => void; onClose: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Lead-paint disclosure</DialogTitle>
          <DialogDescription>
            The lease is still a draft. Activate it once you have done this. RangeMeridian sends nothing to the tenant.
          </DialogDescription>
        </DialogHeader>
        <LeadPaintConfirmation id="activate-lead-paint" refusal={refusal} checked={confirmed} onChange={setConfirmed} />
        {error && !isLeadPaintRefusal(error) ? (
          <p role="alert" className="text-sm text-destructive">{refusalText(error)}</p>
        ) : null}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button disabled={!confirmed || isPending} onClick={onConfirm} data-testid="button-activate-lead-paint">
            Activate lease
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A running lease with no disclosure confirmed, on a property that needs one.
 * An imported lease starts out active, so it never met the activation gate.
 * Recording the confirmation is the same field the gate records.
 */
export function LeadPaintNotConfirmed({ leaseId, name }: { leaseId: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const save = useMutation({
    mutationFn: () => patchJson(`/api/leases/${leaseId}`, { leadPaintDisclosureConfirmed: true }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      setOpen(false);
    },
  });
  return (
    <div className="mt-1 max-w-xs text-xs text-acr-warning" data-testid={`lead-paint-not-confirmed-${leaseId}`}>
      <p>{LEAD_PAINT_NOT_CONFIRMED}</p>
      <Button
        size="sm" variant="ghost" aria-label={`Confirm the lead-paint disclosure: ${name}`}
        onClick={() => { setConfirmed(false); setOpen(true); }} data-testid={`button-lead-paint-confirm-${leaseId}`}
      >
        Confirm it
      </Button>
      {open && (
        <Dialog open onOpenChange={(o) => { if (!o) setOpen(false); }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Lead-paint disclosure</DialogTitle>
              <DialogDescription>
                {name}. Confirm this only once you have done it. RangeMeridian sends nothing to the tenant.
              </DialogDescription>
            </DialogHeader>
            <LeadPaintConfirmation id="running-lead-paint" refusal={null} checked={confirmed} onChange={setConfirmed} />
            {save.error ? <p role="alert" className="text-sm text-destructive">{refusalText(save.error)}</p> : null}
            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)}>{Verbs.CANCEL}</Button>
              <Button disabled={!confirmed || save.isPending} onClick={() => save.mutate()} data-testid="button-running-lead-paint">
                Save confirmation
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

/** What the rent-roll import says about the leases it just made active. */
export function ImportedLeadPaint({ propertyId, notice }: {
  propertyId: number; notice: { status: "needed" | "unchecked"; leases: Array<{ leaseId: string; unit: string }> };
}) {
  if (notice.status === "unchecked") return <MissingYearBuilt propertyId={propertyId} />;
  return (
    <div className="mt-2 text-acr-warning" role="status" data-testid="import-lead-paint">
      <p>
        {LEAD_PAINT_NOT_CONFIRMED} Imported leases: {notice.leases.map((l) => l.unit).join(", ")}.
        Each one is marked on the Leases tab until you confirm it there.
      </p>
    </div>
  );
}

/** "Year built is not recorded" with the field to record it, in place. */
export function MissingYearBuilt({ propertyId }: { propertyId: number }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const parsed = parseYearBuilt(value);
  const save = useMutation({
    mutationFn: (year: number) => saveYearBuilt(propertyId, year),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [api.properties.list.path] }),
  });
  const id = `year-built-${propertyId}`;
  return (
    <div className="mt-1 text-xs text-muted-foreground" data-testid={`missing-year-built-${propertyId}`}>
      <p>{LEAD_PAINT_UNCHECKED}</p>
      {open ? (
        <div className="mt-1 flex flex-wrap items-end gap-2">
          <div>
            <Label htmlFor={id} className="text-xs">Year built</Label>
            <Input
              id={id} inputMode="numeric" className="h-8 w-24" value={value} onChange={(e) => setValue(e.target.value)}
              aria-invalid={parsed.kind === "invalid"}
            />
          </div>
          <Button
            size="sm" variant="outline" disabled={parsed.kind !== "year" || save.isPending}
            onClick={() => { if (parsed.kind === "year") save.mutate(parsed.year); }}
            data-testid={`save-year-built-${propertyId}`}
          >
            Save year built
          </Button>
          {parsed.kind === "invalid" && <p>Enter a four-digit year, like 1964.</p>}
          {save.error ? <p role="alert" className="text-destructive">{refusalText(save.error)}</p> : null}
        </div>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => setOpen(true)} data-testid={`add-year-built-${propertyId}`}>
          Add the year built
        </Button>
      )}
    </div>
  );
}
