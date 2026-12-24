/**
 * "Update status" — how a tax certificate's outcome is recorded: the owner
 * redeemed, the deed is held, or the certificate was cancelled. It also corrects
 * the two facts the redemption clock rests on (owner-occupied at the sale, and
 * the SCRA tolling flag). Everything goes through PATCH /api/tax-certificates/:id.
 *
 * The server decides whether a deed is held: it refuses while the owner can
 * still redeem and while SCRA tolling is flagged. The choice is off while the
 * clock says the certificate is redeemable; any other refusal is shown in the
 * server's own words.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { useUserPermissions } from "@/hooks/use-organization";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { formatDate } from "@/lib/format";
import type { Clock } from "@shared/tax/clock";

interface CertificateRecord {
  status: "active" | "redeemed" | "expired_to_deed" | "deed_obtained" | "cancelled";
  redeemedAt: string | null;
  redeemedAmountCents: number | null;
  ownerOccupiedAtSale: boolean | null;
  scraTollingApplied: boolean | null;
}
type Outcome = "redeemed" | "deed_obtained" | "cancelled";

/** Dollars typed by hand → cents; null when it is not a plain amount. */
function centsOf(raw: string): number | null {
  const v = raw.replace(/[$,\s]/g, "");
  return /^\d+(\.\d{1,2})?$/.test(v) ? Math.round(Number(v) * 100) : null;
}
/** The day on the customer's own calendar, YYYY-MM-DD. */
function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function UpdateCertificateStatus({ certificateId, label, clock }: { certificateId: string; label: string; clock: Pick<Clock, "phase" | "deadline"> }) {
  const [open, setOpen] = useState(false);
  // The server takes this change from owners and admins only
  // (REDEMPTION_CLOCK_ROLES). A role that could not be read leaves the control
  // live: the server still checks every request.
  const role = useUserPermissions().data?.role;
  const q = useQuery<{ certificate: CertificateRecord }>({ queryKey: [`/api/tax-certificates/${certificateId}`], enabled: open });
  if (role && role !== "owner" && role !== "admin") return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="button-update-certificate-status">
        <PencilLine className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        Update status
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Update status — {label}</DialogTitle>
            <DialogDescription>Record what the county shows. This changes your records in RangeMeridian only; nothing is sent to the county.</DialogDescription>
          </DialogHeader>
          {q.isLoading ? (
            <Skeleton className="h-40" aria-label="Loading the certificate" />
          ) : q.isError || !q.data?.certificate ? (
            <QueryErrorState error={q.error} onRetry={() => void q.refetch()} isRetrying={q.isFetching} title="The certificate could not be loaded" />
          ) : (
            <StatusForms certificateId={certificateId} clock={clock} cert={q.data.certificate} onSaved={() => setOpen(false)} />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function StatusForms({ certificateId, clock, cert, onSaved }: { certificateId: string; clock: Pick<Clock, "phase" | "deadline">; cert: CertificateRecord; onSaved: () => void }) {
  const { toast } = useToast();
  const [outcome, setOutcome] = useState<Outcome | null>(
    cert.status === "active" ? null : cert.status === "expired_to_deed" ? "deed_obtained" : cert.status,
  );
  const [redeemedAt, setRedeemedAt] = useState(cert.redeemedAt ?? "");
  const [amount, setAmount] = useState(cert.redeemedAmountCents === null ? "" : (cert.redeemedAmountCents / 100).toFixed(2));
  const [occupied, setOccupied] = useState<"" | "yes" | "no">(cert.ownerOccupiedAtSale === null ? "" : cert.ownerOccupiedAtSale ? "yes" : "no");
  const [scra, setScra] = useState(cert.scraTollingApplied === true);
  const id = `cert-status-${certificateId}`;

  const save = useMutation({
    mutationFn: async (body: Record<string, unknown>) => {
      await apiRequest("PATCH", `/api/tax-certificates/${certificateId}`, body);
    },
    onSuccess: () => {
      // The clock, position record and detail each key on their own URL, so
      // match the family, not one key: the list, the dashboard summary (also on
      // Today and Finance), this certificate's own reads, and Today's queue,
      // where its open alerts have just ended.
      queryClient.invalidateQueries({
        predicate: ({ queryKey: [k] }) => typeof k === "string" && (k.startsWith("/api/tax-certificates") || k === "/api/today"),
      });
      toast({ title: "Certificate updated" });
      onSaved();
    },
  });

  const today = localToday();
  const cents = centsOf(amount);
  const redeemable = clock.phase === "redeemable";
  const problem =
    outcome !== "redeemed" ? null
      : !redeemedAt ? "Enter the date it was redeemed."
        : redeemedAt > today ? "The redemption date is in the future. Record it once it has happened."
          : amount.trim() && cents === null ? "Enter the amount as dollars and cents, like 4,512.80."
            : null;
  const facts: Record<string, boolean> = {};
  if (occupied && (occupied === "yes") !== cert.ownerOccupiedAtSale) facts.ownerOccupiedAtSale = occupied === "yes";
  if (scra !== (cert.scraTollingApplied === true)) facts.scraTollingApplied = scra;

  return (
    <div className="space-y-5 text-sm">
      <form
        className="space-y-3"
        aria-label="Outcome"
        onSubmit={(e) => {
          e.preventDefault();
          if (!outcome || problem) return;
          save.mutate(outcome === "redeemed" ? { status: outcome, redeemedAt, ...(cents === null ? {} : { redeemedAmountCents: cents }) } : { status: outcome });
        }}
      >
        <RadioGroup value={outcome ?? ""} onValueChange={(v) => setOutcome(v as Outcome)} aria-label="What happened to this certificate">
          <div className="flex items-start gap-2">
            <RadioGroupItem id={`${id}-redeemed`} value="redeemed" className="mt-0.5" />
            <Label htmlFor={`${id}-redeemed`} className="font-normal"><span className="font-medium">Redeemed</span> — the owner paid the county and you were paid off</Label>
          </div>
          {outcome === "redeemed" && (
            <div className="ml-6 grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${id}-date`} className="text-xs">Date redeemed</Label>
                <Input id={`${id}-date`} type="date" max={today} value={redeemedAt} onChange={(e) => setRedeemedAt(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${id}-amount`} className="text-xs">Amount the county paid you ($)</Label>
                <Input id={`${id}-amount`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-describedby={`${id}-amount-hint`} />
              </div>
              <p id={`${id}-amount-hint`} className="text-xs text-muted-foreground sm:col-span-2">
                If you leave the amount blank, RangeMeridian records its own computed payoff for that date, not what the county paid (nothing, if it has no rule for the state). You can correct it here later.
              </p>
            </div>
          )}
          <div className="flex items-start gap-2">
            <RadioGroupItem id={`${id}-deed`} value="deed_obtained" className="mt-0.5" disabled={redeemable} aria-describedby={redeemable ? `${id}-deed-why` : undefined} />
            <div>
              <Label htmlFor={`${id}-deed`} className="font-normal"><span className="font-medium">Deed held</span> — redemption expired and the deed was issued to you</Label>
              {redeemable && <p id={`${id}-deed-why`} className="text-xs text-muted-foreground" data-testid="deed-held-why">Not yet: the owner can still redeem through {formatDate(clock.deadline)}.</p>}
            </div>
          </div>
          <div className="flex items-start gap-2">
            <RadioGroupItem id={`${id}-cancelled`} value="cancelled" className="mt-0.5" />
            <Label htmlFor={`${id}-cancelled`} className="font-normal"><span className="font-medium">Cancelled</span> — the county voided the sale or the certificate</Label>
          </div>
        </RadioGroup>
        {problem && <p className="text-xs text-muted-foreground" data-testid="status-problem">{problem}</p>}
        <div className="flex justify-end">
          <Button type="submit" size="sm" disabled={!outcome || problem !== null || save.isPending} data-testid="button-save-certificate-status">{save.isPending ? "Saving…" : "Save status"}</Button>
        </div>
      </form>

      <form
        className="space-y-3 border-t pt-4"
        aria-label="Facts the clock rests on"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(facts);
        }}
      >
        <h3 className="font-medium">Correct the facts the clock rests on</h3>
        <div className="space-y-1">
          <Label htmlFor={`${id}-occupied`} className="text-xs">Owner-occupied at the sale</Label>
          <select id={`${id}-occupied`} className="h-9 w-full rounded-md border bg-background px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" value={occupied} onChange={(e) => setOccupied(e.target.value as "" | "yes" | "no")}>
            {cert.ownerOccupiedAtSale === null && <option value="">Not recorded</option>}
            <option value="yes">Yes</option>
            <option value="no">No</option>
          </select>
          <p className="text-xs text-muted-foreground">Some states give an owner-occupant longer to redeem. A deadline RangeMeridian computed is worked out again overnight; one you entered from the county's records is not changed.</p>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox id={`${id}-scra`} className="mt-0.5" checked={scra} onCheckedChange={(v) => setScra(v === true)} />
          <Label htmlFor={`${id}-scra`} className="font-normal">The owner is on active duty (SCRA). While this is on, RangeMeridian holds the foreclosure steps for this certificate; it does not move the deadline.</Label>
        </div>
        <div className="flex justify-end">
          <Button type="submit" size="sm" variant="outline" disabled={Object.keys(facts).length === 0 || save.isPending} data-testid="button-save-certificate-facts">Save corrections</Button>
        </div>
      </form>

      {save.isError && (
        <p role="alert" className="rounded-md border border-destructive/40 p-3 text-destructive" data-testid="certificate-status-refused">
          Not saved. {save.error instanceof ApiError && save.error.body?.message ? save.error.body.message : save.error instanceof Error ? save.error.message : String(save.error)}
        </p>
      )}
    </div>
  );
}
