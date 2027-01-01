/**
 * The Land status tab of the parcel page: what is on record for the parcel, and
 * the one place a person changes it. The notes box sits in the confirm window:
 * choosing a status opens that window straight away, so a box on the card behind
 * it could never be typed in.
 */
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ShieldAlert } from "lucide-react";
import type { LandStatus, Property } from "@shared/schema";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest } from "@/lib/queryClient";

/** Indian-Country and federal trust land status, in words. */
export const LAND_STATUS_LABELS: Record<LandStatus, string> = {
  fee: "Fee simple",
  tribal_trust: "Tribal trust",
  individual_trust: "Individual trust (allotment)",
  restricted_fee: "Restricted fee",
  fee_within_reservation: "Fee within reservation",
  off_reservation_trust: "Off-reservation trust",
  unknown: "Not yet verified",
};

const LAND_STATUS_OPTIONS: LandStatus[] = [
  "fee",
  "tribal_trust",
  "individual_trust",
  "restricted_fee",
  "fee_within_reservation",
  "off_reservation_trust",
  "unknown",
];

// ─── Aniyah §2 — Land Status Verification Card ──────────────────────────────
// Manual-verify dropdown + confirmation dialog. POSTs PATCH
// /api/properties/:id/land-status with audit logging on the server.
// TODO(LAR-overlay): Phase B will pre-fill this from the BIA Land Area
// Representations shapefile. Phase A is manual only.
export function LandStatusVerificationCard({ property }: { property: Property }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const currentStatus = (property.landStatus ?? "unknown") as LandStatus;
  const [pending, setPending] = useState<LandStatus | null>(null);
  const [notes, setNotes] = useState("");

  const mutation = useMutation({
    mutationFn: async (next: { landStatus: LandStatus; verificationNotes?: string }) => {
      const res = await apiRequest("PATCH", `/api/properties/${property.id}/land-status`, next);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [`/api/properties/${property.id}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/properties"] });
      toast({
        title: "Land status updated",
        description: "Audit log entry recorded.",
      });
      setPending(null);
      setNotes("");
    },
    onError: (err) => {
      toast({
        title: "Couldn't update land status",
        description: refusalMessage(err),
        variant: "destructive",
      });
    },
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          Land status verification
        </CardTitle>
        <CardDescription>
          Required before auto-valuation, auto-offer, or auto-contract will run on this parcel.
          Tribal trust and restricted-fee parcels (25 USC §177, 25 CFR §152) require BIA approval
          for any title transfer. When in doubt, leave as &quot;Not yet verified&quot; — automation
          stays blocked.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-1.5">
          <Label className="text-xs uppercase tracking-wide text-muted-foreground">
            Current status
          </Label>
          <div className="text-sm font-medium">{LAND_STATUS_LABELS[currentStatus]}</div>
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="land-status-select" className="text-sm font-medium">
            Set verified land status
          </Label>
          <Select
            value={pending ?? currentStatus}
            onValueChange={(v) => setPending(v as LandStatus)}
          >
            <SelectTrigger id="land-status-select" data-testid="land-status-select">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LAND_STATUS_OPTIONS.map((s) => (
                <SelectItem key={s} value={s}>
                  {LAND_STATUS_LABELS[s]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardContent>

      <AlertDialog
        open={pending !== null && pending !== currentStatus}
        onOpenChange={(open) => {
          if (open) return;
          setPending(null);
          setNotes("");
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Confirm land status change</AlertDialogTitle>
            <AlertDialogDescription>
              You are setting this parcel to{" "}
              <strong>{pending ? LAND_STATUS_LABELS[pending] : ""}</strong>. This is a regulated
              decision and will be recorded in the audit log. Auto-valuation, auto-offer, and
              auto-contract will{" "}
              {pending === "fee" ? "BE ENABLED" : "remain BLOCKED"} for this parcel.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="land-status-notes" className="text-sm font-medium">
              Verification notes (optional, recorded in audit log)
            </Label>
            <Textarea
              id="land-status-notes"
              data-testid="land-status-notes"
              value={notes}
              maxLength={2000}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Confirmed via BIA realty office records 2026-04-30 — fee patent recorded 1956."
              rows={3}
            />
          </div>
          <div className="px-0 pb-2 text-xs text-muted-foreground">
            Regulatory basis: 25 USC §177, 25 CFR §152, applicable tribal law.
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={mutation.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="land-status-confirm"
              disabled={mutation.isPending}
              onClick={(e) => {
                e.preventDefault();
                if (pending) {
                  mutation.mutate({
                    landStatus: pending,
                    verificationNotes: notes.trim() || undefined,
                  });
                }
              }}
            >
              {mutation.isPending ? "Saving…" : "Confirm"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/*
        Phase A ships manual verification. Phase B will auto-resolve from
        the BIA Land Area Representations shapefile overlay; tracked in
        docs/archive/exhaustive-completion/founder-dashboard-extraction-queue.md.
        Removed customer-facing "TODO" footer 2026-05-26 — internal-only
        note now lives here as a code comment.
      */}
    </Card>
  );
}
