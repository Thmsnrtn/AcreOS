/**
 * An active lease whose end date has passed: what happened, and the two ways to
 * settle it. Rent stops posting at the end date, so a list that only shows what
 * there IS to post says nothing about the tenant who stayed.
 */
import { AlertTriangle } from "lucide-react";
import { Link } from "wouter";

import { Button } from "@/components/ui/button";
import type { LeaseAction } from "@/components/rentals/lease-row-actions";
import { PAST_END_CHOICES, pastEndFact, soldPropertyFact, type LeaseOnSoldProperty, type LeasePastEnd } from "@shared/rental/leasePastEnd";

export function LeasePastEndNotice({ name, showName = false, pastEnd, onAction, testId }: {
  name: string;
  /** False where the lease is already named just above. */
  showName?: boolean;
  pastEnd: LeasePastEnd;
  onAction: (action: LeaseAction) => void;
  testId: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3" data-testid={testId}>
      <div className="min-w-0 flex-1 space-y-0.5 text-xs">
        {showName && <div className="text-sm font-medium">{name}</div>}
        <p className="flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-acr-warning" aria-hidden="true" />
          <span>{pastEndFact(pastEnd)} {PAST_END_CHOICES}</span>
        </p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" aria-label={`Renew: ${name}`} onClick={() => onAction("renew")}>Renew</Button>
        <Button size="sm" variant="outline" aria-label={`End lease: ${name}`} onClick={() => onAction("end")}>End lease</Button>
      </div>
    </div>
  );
}

/**
 * A lease still running on a property marked sold. It says that rent stopped and
 * offers to end the lease; whether the tenancy went to the buyer is not ours to
 * assume. With no sold date, the property page is one tap away to add it.
 */
export function LeaseSoldNotice({ name, showName = false, sold, onEnd, testId }: {
  name: string;
  /** False where the lease is already named just above. */
  showName?: boolean;
  sold: LeaseOnSoldProperty;
  onEnd: () => void;
  testId: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3" data-testid={testId}>
      <div className="min-w-0 flex-1 space-y-0.5 text-xs">
        {showName && <div className="text-sm font-medium">{name}</div>}
        <p className="flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-acr-warning" aria-hidden="true" />
          <span>{soldPropertyFact(sold)}</span>
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {!sold.soldOn && (
          <Button asChild size="sm" variant="outline">
            <Link href={`/parcels/${sold.propertyId}`} aria-label={`Add sold date: ${name}`}>Add sold date</Link>
          </Button>
        )}
        <Button size="sm" variant="outline" aria-label={`End lease: ${name}`} onClick={onEnd}>End lease</Button>
      </div>
    </div>
  );
}
