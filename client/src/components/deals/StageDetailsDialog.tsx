/**
 * Asked when a deal is accepted or closed: the agreed price, and for a close
 * the closing date.
 *
 * Every screen that moves a deal's stage sent the stage alone, so a deal closed
 * with no price: Closed value read $0, profit and commission had nothing to
 * work from. Asked for, never required — whether a price must be there to close
 * is an open founder decision — so a blank is saved as blank and the figures
 * that sum prices say how many deals have none.
 */
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { calendarDateToInput } from "@/lib/calendar-date";
import { Verbs } from "@/lib/labels";
import { parseCalendarDate } from "@shared/dates/calendar";
import { readDealAmount } from "@shared/lifecycle/dealStageDetails";

export interface StageDetailsDeal {
  id: number;
  label: string;
  offerAmount?: string | null;
  acceptedAmount?: string | null;
  closingDate?: Date | string | null;
}

/** What the customer entered for one deal. An absent field is left as it is. */
export interface StageDetails {
  id: number;
  acceptedAmount?: string | null;
  closingDate?: Date | null;
}

/** The details as the stage routes take them: a closing date is sent as its calendar day. */
export function stageDetailsBody(details: StageDetails) {
  return {
    ...details,
    ...(details.closingDate !== undefined ? { closingDate: calendarDateToInput(details.closingDate) || null } : {}),
  };
}

/** The two moves that settle a deal's figures. */
export function stageAsksForDetails(stage: string): stage is "accepted" | "closed" {
  return stage === "accepted" || stage === "closed";
}

/** A stored amount as it is typed: "12500.00" → "12500". */
export function amountToInput(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const amount = Number(value);
  return Number.isFinite(amount) ? String(Math.round(amount * 100) / 100) : "";
}

/** Today on the customer's own calendar, as a date input reads it. */
function todayInput(now: Date = new Date()): string {
  return calendarDateToInput(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
}

function firstEntries(deal: StageDetailsDeal) {
  const today = todayInput();
  // A date already recorded and not still ahead is the day it closed.
  const recorded = calendarDateToInput(deal.closingDate ?? null);
  return {
    // $0 is what an unfilled amount was saved as, not a price anyone agreed.
    price: [deal.acceptedAmount, deal.offerAmount].map(amountToInput).find((a) => Number(a) > 0) ?? "",
    date: recorded && recorded <= today ? recorded : today,
  };
}

export function StageDetailsDialog({
  deals,
  stage,
  stageLabel,
  isPending,
  onConfirm,
  onClose,
}: {
  deals: StageDetailsDeal[];
  stage: "accepted" | "closed";
  stageLabel: string;
  isPending: boolean;
  onConfirm: (details: StageDetails[]) => void;
  onClose: () => void;
}) {
  const [entries, setEntries] = useState(() => new Map(deals.map((d) => [d.id, firstEntries(d)])));
  const closing = stage === "closed";
  const entryOf = (deal: StageDetailsDeal) => entries.get(deal.id) ?? { price: "", date: "" };
  const change = (id: number, part: { price?: string; date?: string }) =>
    setEntries((all) => new Map(all).set(id, { ...(all.get(id) ?? { price: "", date: "" }), ...part }));

  const invalid = deals.some((d) => !readDealAmount(entryOf(d).price).ok);
  const withoutPrice = deals.filter((d) => {
    const read = readDealAmount(entryOf(d).price);
    return read.ok && read.value === null;
  }).length;

  const confirm = () => {
    if (invalid) return;
    onConfirm(
      deals.map((deal) => {
        const entry = entryOf(deal);
        const read = readDealAmount(entry.price);
        const details: StageDetails = { id: deal.id };
        // A blank is sent only when it clears a figure that was there.
        if (read.ok && (read.value !== null || amountToInput(deal.acceptedAmount) !== "")) details.acceptedAmount = read.value;
        if (closing) {
          const date = parseCalendarDate(entry.date);
          if (date || deal.closingDate) details.closingDate = date;
        }
        return details;
      }),
    );
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent data-testid="dialog-stage-details">
        <DialogHeader>
          <DialogTitle>Move to {stageLabel}</DialogTitle>
          <DialogDescription>
            {closing
              ? "Check the agreed price and the date. Your totals and profit are worked out from them."
              : "Check the price you agreed."}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 max-h-[50vh] overflow-y-auto p-1">
          {deals.map((deal) => {
            const entry = entryOf(deal);
            const read = readDealAmount(entry.price);
            const priceId = `stage-price-${deal.id}`;
            const dateId = `stage-date-${deal.id}`;
            return (
              <fieldset key={deal.id} className="space-y-3" data-testid={`stage-details-${deal.id}`}>
                {deals.length > 1 && <legend className="text-sm font-medium">{deal.label}</legend>}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={priceId}>Agreed price</Label>
                    <Input
                      id={priceId}
                      inputMode="decimal"
                      autoComplete="off"
                      value={entry.price}
                      onChange={(e) => change(deal.id, { price: e.target.value })}
                      aria-invalid={!read.ok}
                      aria-describedby={read.ok ? undefined : `${priceId}-error`}
                      data-testid={`input-stage-price-${deal.id}`}
                    />
                    {!read.ok && (
                      <p id={`${priceId}-error`} role="alert" className="text-xs text-destructive">{read.message}</p>
                    )}
                  </div>
                  {closing && (
                    <div className="space-y-1">
                      <Label htmlFor={dateId}>Closing date</Label>
                      <Input
                        id={dateId}
                        type="date"
                        value={entry.date}
                        onChange={(e) => change(deal.id, { date: e.target.value })}
                        data-testid={`input-stage-date-${deal.id}`}
                      />
                    </div>
                  )}
                </div>
              </fieldset>
            );
          })}
        </div>
        {withoutPrice > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="text-stage-no-price">
            {deals.length === 1 ? "No price yet?" : `${withoutPrice} of these ${withoutPrice === 1 ? "has" : "have"} no price.`}{" "}
            You can go on without one and add it later on the Details tab. Until then your totals count it as having no price.
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={isPending}>
            {Verbs.CANCEL}
          </Button>
          <Button type="button" onClick={confirm} disabled={isPending || invalid} data-testid="button-confirm-stage-details">
            Move to {stageLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
