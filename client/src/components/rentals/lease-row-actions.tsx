/**
 * End or renew one lease — the row actions on /leases for a lease that is
 * running. Neither sends anything: no letter, no notice, no signature request.
 * After either one the dialog stays open on what changed, because the parts an
 * operator must act on (rent posted past the move-out, the deposit deadline)
 * do not fit a toast.
 */
import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PRODUCT_NAME } from "@shared/brand";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { isLeadPaintRefusal, LEAD_PAINT_UNCHECKED, LeadPaintConfirmation } from "@/components/rentals/lead-paint";
import { parseDollarsInput } from "@/lib/dollars-input";
import { type LeaseRefusal, postJson, refusalText } from "@/lib/lease-form";
import { queryClient } from "@/lib/queryClient";
import { Verbs } from "@/lib/labels";
import { formatCents } from "@shared/finance/cents";
import { ENDABLE_LEASE_STATUSES, defaultRenewalStart, type LeaseEndOutcome } from "@shared/rental/leaseTransitions";
import { todayForInput } from "@/lib/calendar-date";

interface RunningLease {
  id: string;
  status: string;
  endDate: string | null;
}

export type LeaseAction = "end" | "renew";

interface PostedCharge {
  id: string;
  chargedForMonth: string;
  chargeType: string;
  amountCents: number;
  paidCents: number;
  balanceCents: number;
}

interface EndResult {
  lease: { status: string; endDate: string };
  chargesAfterEnd: PostedCharge[];
  fullChargeForPartialMonth: PostedCharge | null;
  /** The month they left part-way through, when no rent is posted for it. */
  unchargedPartMonth?: string | null;
  deposit: {
    /** false: no deposit on record to track. null: the deadline could not be stored. */
    tracked: boolean | null;
    recordedCents: number;
    petDepositCents: number;
    moveOutDate: string;
    deadlineDate: string | null;
    citation: string | null;
    unknownReason: string | null;
  };
}

interface RenewResult {
  /** endDate null: month to month. */
  lease: { startDate: string; endDate: string | null; monthlyRentCents: number };
  currentLeaseEndDate: string;
  heldCreditCents: number;
  voucherSplitCleared: boolean;
  rentStepsNotCarried: number;
  unpostedChangeoverMonth: string | null;
  earlierStartNotice?: string | null;
  leadPaintUnchecked?: boolean;
}

/** The other reads that follow a lease: its tenants, units, occupancy and rent due. */
function refreshLeaseFollowers() {
  for (const key of ["/api/tenants", "/api/rentals/properties", "/api/rent-roll/occupancy", "/api/rent-charges/scheduled-preview"]) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

export function LeaseRowActions({ lease, name, isCommercial = false }: { lease: RunningLease; name: string; isCommercial?: boolean }) {
  const [open, setOpen] = useState<LeaseAction | null>(null);
  const endable = (ENDABLE_LEASE_STATUSES as readonly string[]).includes(lease.status);
  const close = () => setOpen(null);

  return (
    <>
      {endable ? (
        <div className="mt-1 flex flex-wrap gap-2 first:mt-0">
          {lease.status === "active" && (
            <Button size="sm" variant="outline" data-testid={`renew-lease-${lease.id}`} onClick={() => setOpen("renew")}>
              Renew
            </Button>
          )}
          <Button size="sm" variant="outline" data-testid={`end-lease-${lease.id}`} onClick={() => setOpen("end")}>
            End lease
          </Button>
        </div>
      ) : lease.status === "draft" ? null : (
        <span className="text-xs text-muted-foreground">—</span>
      )}
      {open && <LeaseActionDialog action={open} lease={lease} name={name} isCommercial={isCommercial} onClose={close} />}
    </>
  );
}

/**
 * The dialog on its own, for a page that offers these actions from a list the
 * lease leaves once it is settled. Keep it mounted ABOVE that list, or the
 * result disappears with the row.
 */
export function LeaseActionDialog({ action, lease, name, isCommercial = false, onClose }: {
  action: LeaseAction; lease: RunningLease; name: string; isCommercial?: boolean; onClose: () => void;
}) {
  return action === "end"
    ? <EndLeaseDialog lease={lease} name={name} onClose={onClose} />
    : <RenewLeaseDialog lease={lease} name={name} isCommercial={isCommercial} onClose={onClose} />;
}

function Shell({ title, description, onClose, children, footer }: {
  title: string; description: string; onClose: () => void; children: ReactNode; footer: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">{children}</div>
        <DialogFooter>{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Refusal({ error }: { error: unknown }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive" data-testid="lease-action-error">{refusalText(error)}</p>
  ) : null;
}

const chargeLine = (c: PostedCharge) =>
  `${c.chargedForMonth.slice(0, 7)}: ${formatCents(c.amountCents)}` +
  (c.chargeType === "base_rent" ? "" : ` (${c.chargeType.replace(/_/g, " ")})`) +
  (c.paidCents > 0 ? `, ${formatCents(c.paidCents)} paid` : "") +
  `, ${formatCents(c.balanceCents)} still shown as owed`;

function EndLeaseDialog({ lease, name, onClose }: { lease: RunningLease; name: string; onClose: () => void }) {
  const [endDate, setEndDate] = useState("");
  const [outcome, setOutcome] = useState<LeaseEndOutcome>("ended");
  const end = useMutation({
    mutationFn: () => postJson<EndResult>(`/api/leases/${lease.id}/end`, { endDate, outcome }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      refreshLeaseFollowers();
    },
  });

  if (end.data) {
    const { chargesAfterEnd, fullChargeForPartialMonth: partial, deposit } = end.data;
    return (
      <Shell
        title="Lease ended"
        description={`${name}: ended ${end.data.lease.endDate}. No new rent will be charged on it, and it no longer counts as occupied.`}
        onClose={onClose}
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <div data-testid="end-lease-result" className="space-y-3">
          <section>
            <h3 className="font-medium">Deposit</h3>
            {deposit.recordedCents > 0 ? (
              <p>{formatCents(deposit.recordedCents)} is recorded on this lease.</p>
            ) : (
              <p>No security deposit is recorded on this lease. If you hold one, this deadline still applies to it.</p>
            )}
            {deposit.petDepositCents > 0 && (
              <p>A pet deposit of {formatCents(deposit.petDepositCents)} is recorded separately.</p>
            )}
            {deposit.deadlineDate ? (
              <p>
                Return it or send the itemized statement by <strong>{deposit.deadlineDate}</strong>
                {deposit.citation ? ` (${deposit.citation})` : ""}, counted from {deposit.moveOutDate}. Preliminary, not
                attorney-reviewed. RangeMeridian has not sent anything to the tenant.
              </p>
            ) : (
              <p>{deposit.unknownReason}</p>
            )}
            {deposit.tracked === null && (
              <p role="alert" className="text-destructive">
                The deadline could not be saved on the deposit record.{" "}
                {deposit.recordedCents + deposit.petDepositCents > 0 ? "The Rent roll still shows it." : "Write it down."}
              </p>
            )}
            {deposit.tracked === false && deposit.recordedCents > 0 && (
              <p>No tenant is attached to this lease, so no deposit record was opened.</p>
            )}
          </section>
          {(chargesAfterEnd.length > 0 || partial) && (
            <section data-testid="end-lease-charges">
              <h3 className="font-medium">Rent already posted</h3>
              {chargesAfterEnd.length > 0 && (
                <>
                  <p>
                    These charges are for months after the lease ended, and they still count as owed. If the tenant does not owe
                    one, an owner or admin can void it on the Rent roll, in this lease's ledger.
                  </p>
                  <ul className="list-disc pl-5">
                    {chargesAfterEnd.map((c) => <li key={c.id}>{chargeLine(c)}</li>)}
                  </ul>
                </>
              )}
              {partial && (
                <p>
                  A full month was posted for {partial.chargedForMonth.slice(0, 7)}, the month the tenant left
                  ({formatCents(partial.amountCents)}). RangeMeridian does not work out part of a month. If you agreed on less, an owner or admin can
                  void it on the Rent roll, in this lease's ledger, and then use Charge again with that amount.
                </p>
              )}
            </section>
          )}
          {end.data.unchargedPartMonth && (
            <p data-testid="end-lease-part-month">
              No rent is posted for {end.data.unchargedPartMonth.slice(0, 7)}, the month the tenant left. To charge the amount you agreed
              for it, open this lease's ledger on the Rent roll.
            </p>
          )}
        </div>
      </Shell>
    );
  }

  return (
    <Shell
      title="End this lease"
      description={`${name}. Do this once the tenant has moved out. Rent stops after the month they left, the unit shows as vacant, and the deposit deadline starts.`}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button disabled={!endDate || end.isPending} onClick={() => end.mutate()} data-testid="button-end-lease-submit">
            End lease
          </Button>
        </>
      }
    >
      <div>
        <Label htmlFor="end-lease-date">Move-out date</Label>
        <Input id="end-lease-date" type="date" max={todayForInput()} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
      </div>
      {lease.endDate && endDate > lease.endDate && (
        <p data-testid="end-lease-unposted">
          This lease ended {lease.endDate}, and {PRODUCT_NAME} posts no rent for the time from then to {endDate}. If the tenant owes it,
          renew the lease month to month first, post the rent from the Rent roll, and then end it.
        </p>
      )}
      <div>
        <Label htmlFor="end-lease-outcome">How it ended</Label>
        <select
          id="end-lease-outcome"
          value={outcome}
          onChange={(e) => setOutcome(e.target.value as LeaseEndOutcome)}
          className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="ended">The lease ran its course</option>
          <option value="terminated">It ended early (broken lease or eviction)</option>
        </select>
      </div>
      <Refusal error={end.error} />
    </Shell>
  );
}

function RenewLeaseDialog({ lease, name, isCommercial, onClose }: {
  lease: RunningLease; name: string; isCommercial: boolean; onClose: () => void;
}) {
  const [startDate, setStartDate] = useState(() => defaultRenewalStart(lease.endDate, todayForInput()));
  const [endDate, setEndDate] = useState("");
  const [monthToMonth, setMonthToMonth] = useState(false);
  const [rent, setRent] = useState("");
  // Kept once shown: a later refusal for another reason must not hide the tick.
  const [leadPaintRefusal, setLeadPaintRefusal] = useState<LeaseRefusal | null>(null);
  const [leadPaintConfirmed, setLeadPaintConfirmed] = useState(false);
  const parsedRent = parseDollarsInput(rent);
  const renew = useMutation({
    mutationFn: () => postJson<RenewResult>(`/api/leases/${lease.id}/renew`, {
      newStartDate: startDate,
      newEndDate: monthToMonth ? null : endDate,
      newMonthlyRentCents: parsedRent.kind === "amount" ? parsedRent.cents : undefined,
      leadPaintDisclosureConfirmed: leadPaintConfirmed || undefined,
    }),
    onError: (error) => { if (isLeadPaintRefusal(error)) setLeadPaintRefusal(error); },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/leases"] });
      refreshLeaseFollowers();
    },
  });

  if (renew.data) {
    const r = renew.data;
    const term = r.lease.endDate ? `from ${r.lease.startDate} to ${r.lease.endDate}` : `month to month from ${r.lease.startDate}`;
    const oldEnded = r.currentLeaseEndDate < todayForInput();
    return (
      <Shell
        title="Lease renewed"
        description={`${name}: ${formatCents(r.lease.monthlyRentCents)} a month, ${term}. ${oldEnded ? `The old lease ended ${r.currentLeaseEndDate}.` : `The current lease keeps charging rent through ${r.currentLeaseEndDate}.`}`}
        onClose={onClose}
        footer={<Button onClick={onClose}>Done</Button>}
      >
        <div data-testid="renew-lease-result" className="space-y-2">
          {r.earlierStartNotice && <p>{r.earlierStartNotice}</p>}
          {oldEnded && !r.earlierStartNotice && r.lease.startDate <= todayForInput() && (
            <p>
              Rent for the full months that have begun since {r.lease.startDate} is posted to the new lease overnight, or now from
              Rent due on the Rent roll. Record anything the tenant already paid for them.
            </p>
          )}
          {defaultRenewalStart(r.currentLeaseEndDate, todayForInput()) < r.lease.startDate && (
            <p>
              No lease covers the time between {r.currentLeaseEndDate} and {r.lease.startDate}, so no rent is posted for it.
            </p>
          )}
          {r.leadPaintUnchecked && !isCommercial && <p>{LEAD_PAINT_UNCHECKED}</p>}
          {r.unpostedChangeoverMonth && (
            <p>
              The new term starts part-way through {r.unpostedChangeoverMonth.slice(0, 7)}, so a full month of rent is
              not posted for it on either lease. To charge what you agreed, open each lease's ledger on the Rent roll and use
              Post part month.
            </p>
          )}
          {r.voucherSplitCleared && (
            <p>The rent changed, so the housing-voucher and tenant portions were left blank on the new lease. The old split no longer adds up.</p>
          )}
          {r.rentStepsNotCarried > 0 && (
            <p>{r.rentStepsNotCarried} later rent step(s) on the old lease were not copied. Add them to the new lease if they still apply.</p>
          )}
          {r.heldCreditCents > 0 && (
            <p>
              {formatCents(r.heldCreditCents)} the tenant paid ahead is held on the old lease. It covers rent still to come there;
              RangeMeridian does not move what is left to the new lease.
            </p>
          )}
        </div>
      </Shell>
    );
  }

  return (
    <Shell
      title="Renew this lease"
      description={`${name}. Records a renewal you have already agreed with your tenant. RangeMeridian sends and signs nothing. Tenants, deposit, late-fee and other terms carry over.`}
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={!startDate || (!monthToMonth && !endDate) || parsedRent.kind === "invalid" || (leadPaintRefusal !== null && !leadPaintConfirmed) || renew.isPending}
            onClick={() => renew.mutate()}
            data-testid="button-renew-lease-submit"
          >
            Renew lease
          </Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor="renew-lease-start">New term starts</Label>
          <Input id="renew-lease-start" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="renew-lease-end">New term ends</Label>
          <Input id="renew-lease-end" type="date" min={startDate} value={monthToMonth ? "" : endDate} disabled={monthToMonth} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Checkbox id="renew-lease-month-to-month" checked={monthToMonth} onCheckedChange={(v) => setMonthToMonth(v === true)} />
        <Label htmlFor="renew-lease-month-to-month">Month to month (no end date)</Label>
      </div>
      <div>
        <Label htmlFor="renew-lease-rent">New monthly rent ($, optional)</Label>
        <Input
          id="renew-lease-rent"
          inputMode="decimal"
          value={rent}
          onChange={(e) => setRent(e.target.value)}
          aria-invalid={parsedRent.kind === "invalid"}
          aria-describedby="renew-lease-rent-help"
        />
        <p id="renew-lease-rent-help" className="mt-1 text-xs text-muted-foreground">
          {parsedRent.kind === "invalid" ? "Enter an amount like 1,450.00." : "Leave blank to keep the rent they pay now."}
        </p>
      </div>
      {leadPaintRefusal && (
        <LeadPaintConfirmation id="renew-lead-paint" refusal={leadPaintRefusal} checked={leadPaintConfirmed} onChange={setLeadPaintConfirmed} />
      )}
      {isLeadPaintRefusal(renew.error) ? null : <Refusal error={renew.error} />}
    </Shell>
  );
}
