/**
 * Charge a lease's part first or last month, at the amount the landlord and
 * tenant agreed. The schedule never posts one, and the app never works out or
 * suggests the amount (founder ruling 2026-12-08): the box starts empty, and the
 * only figure shown is the most it can be. Nothing is sent to the tenant.
 */
import { useId, useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Verbs } from "@/lib/labels";
import { parseDollarsInput } from "@/lib/dollars-input";
import { postJson, refusalText } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { RENT_LEDGER_KEYS } from "@/lib/rent-ledger-keys";
import { formatCents } from "@shared/finance/cents";
import type { ChargeablePartMonth } from "@shared/rental/rentSchedule";

/** A part month as the lease's ledger sends it. */
export type LedgerPartMonth = ChargeablePartMonth & { beforeTracking: boolean };

interface PartMonthCharge {
  amountCents: number;
  hapPortionCents?: number;
  tenantPortionCents?: number;
}

const startsOrEnds = (p: ChargeablePartMonth) => `the lease ${p.code === "partial_first_period" ? "starts" : "ends"} ${p.leaseDay}`;

/** The button, or who can use it. */
export function PostPartMonth({ leaseId, part, allowed, testId }: {
  leaseId: string; part: ChargeablePartMonth; allowed: boolean; testId: string;
}) {
  const [open, setOpen] = useState(false);
  const month = part.chargedForMonth.slice(0, 7);
  if (!allowed) return <p className="text-xs text-muted-foreground">An owner or admin can post the amount you agreed.</p>;
  return (
    <>
      <Button
        size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal"
        aria-label={`Post part month ${month}`} data-testid={testId} onClick={() => setOpen(true)}
      >
        Post part month
      </Button>
      {open && <PartMonthDialog leaseId={leaseId} part={part} month={month} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The part months a ledger has nothing charged for. */
export function UnchargedPartMonths({ leaseId, parts, allowed }: {
  leaseId: string; parts: readonly LedgerPartMonth[]; allowed: boolean;
}) {
  return parts.map((p) => {
    const month = p.chargedForMonth.slice(0, 7);
    return (
      <div
        key={p.chargedForMonth} data-testid={`ledger-part-month-${month}`}
        className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3 text-sm"
      >
        <p className="text-muted-foreground">
          {month} is a part month: {startsOrEnds(p)}. No rent is charged for it, and none is posted by itself.
          {p.beforeTracking ? " It is from before you added this lease, so post it only if the tenant still owes it." : ""}
        </p>
        <PostPartMonth leaseId={leaseId} part={p} allowed={allowed} testId={`button-post-part-month-${month}`} />
      </div>
    );
  });
}

function PartMonthDialog({ leaseId, part, month, onClose }: {
  leaseId: string; part: ChargeablePartMonth; month: string; onClose: () => void;
}) {
  const { toast } = useToast();
  const id = useId();
  const [whole, setWhole] = useState("");
  const [authority, setAuthority] = useState("");
  const [tenant, setTenant] = useState("");
  const typed = part.isSection8 ? [authority, tenant] : [whole];
  const read = typed.map(parseDollarsInput);
  const cents = read.map((r) => (r.kind === "amount" ? r.cents : null));
  const total = cents.every((c): c is number => c !== null) ? cents.reduce((s, c) => s + c, 0) : null;
  const tooMuch = total !== null && total > part.maxCents;
  const charge: PartMonthCharge | null = total === null || total <= 0 || tooMuch
    ? null
    : { amountCents: total, ...(part.isSection8 ? { hapPortionCents: cents[0]!, tenantPortionCents: cents[1]! } : {}) };
  const save = useMutation({
    mutationFn: (body: PartMonthCharge) =>
      postJson<{ paidFromCreditCents: number }>(`/api/leases/${leaseId}/part-month-rent`, { month: part.chargedForMonth, ...body }),
    onSuccess: (r, body) => {
      for (const key of RENT_LEDGER_KEYS) void queryClient.invalidateQueries({ queryKey: [key] });
      onClose();
      toast({
        title: `${month} posted at ${formatCents(body.amountCents)}`,
        description: r.paidFromCreditCents > 0 ? `${formatCents(r.paidFromCreditCents)} of it was paid from the credit held on this lease.` : undefined,
      });
    },
  });
  const box = (key: string, label: string, value: string, set: (v: string) => void) => (
    <div className="space-y-1.5">
      <Label htmlFor={`${id}-${key}`}>{label}</Label>
      <Input id={`${id}-${key}`} inputMode="decimal" value={value} onChange={(e) => set(e.target.value)} data-testid={`input-part-month-${key}`} />
    </div>
  );

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Post rent for {month}, a part month?</DialogTitle>
          <DialogDescription>
            {`This month is only part of the lease: ${startsOrEnds(part)}. Enter the amount you and the tenant agreed. RangeMeridian doesn't work it out. `}
            {`It is due ${part.dueDate}, and is treated like any other rent, late fees included, so it shows as overdue if that date has passed. `}
            Any credit held on this lease goes to its open charges, oldest first. Nothing is sent to the tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          {part.isSection8 ? (
            <>
              {box("authority", "The housing authority pays ($)", authority, setAuthority)}
              {box("tenant", "The tenant pays ($)", tenant, setTenant)}
              {total !== null && <p data-testid="part-month-total">Total for the month: {formatCents(total)}</p>}
            </>
          ) : box("amount", "Amount you agreed ($)", whole, setWhole)}
          {read.some((r) => r.kind === "invalid") && <p role="alert" className="text-destructive">Enter the amount like 1,500.00.</p>}
          {tooMuch && (
            <p role="alert" className="text-destructive" data-testid="part-month-too-much">
              The most you can post for this month is {formatCents(part.maxCents)}, because the lease covers only part of it.
            </p>
          )}
          {save.error ? <p role="alert" className="text-destructive" data-testid="part-month-error">{refusalText(save.error)}</p> : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={charge === null || save.isPending} data-testid="button-part-month-save"
            onClick={() => { if (charge !== null) save.mutate(charge); }}
          >
            Post part month
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
