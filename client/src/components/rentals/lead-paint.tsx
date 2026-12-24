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
import { LeaseRefusal, parseYearBuilt, refusalText, saveYearBuilt } from "@/lib/lease-form";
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

export function LeadPaintConfirmation({ id, refusal, checked, onChange }: {
  id: string; refusal: LeaseRefusal; checked: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <div className="space-y-3 rounded-md border border-border p-3 text-sm" data-testid={`${id}-notice`}>
      <p role="alert">{refusal.message}</p>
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
