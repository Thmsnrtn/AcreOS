/**
 * How many days a rehab project has been held, and what its monthly holding
 * cost comes to over them. Counted in whole days from the start date to:
 *   1. the recorded closing date of the sale;
 *   2. for a closed project without one, the day it was moved to closed;
 *   3. for a project still going, today.
 *
 * A closed project with neither date has an end nobody recorded, so there is no
 * count: it does not run to today. All days are `YYYY-MM-DD`.
 */
import { daysUntilDay } from "../dates/calendar";
import { dayIn } from "../dates/periods";

export interface HoldingClockInput {
  status: string;
  startedAt: string | null;
  realizedClosingDate: string | null;
  closedAt: string | null;
  transitions: ReadonlyArray<{ fromStatus: string | null; toStatus: string; transitionedAt: string }>;
  monthlyCents: number | null;
  /** The organization's own day and time zone. */
  today: string;
  timeZone: string | null | undefined;
}

export interface HoldingClock {
  daysOnSite: number | null;
  accruedCents: number | null;
  /** The day the count stopped; null while the project is still going. */
  endedOn: string | null;
  /** Why there is no count, when there is none. */
  notCounted: "no_start" | "no_end" | "start_after_end" | null;
}

/** The day the project was last moved to closed. A project created closed was never moved there. */
function movedToClosedOn(input: HoldingClockInput): string | null {
  const moves = input.transitions
    .filter((t) => t.toStatus === "closed" && t.fromStatus !== null)
    .map((t) => Date.parse(t.transitionedAt))
    .filter(Number.isFinite);
  return moves.length > 0 ? dayIn(new Date(Math.max(...moves)), input.timeZone) : null;
}

export function holdingClock(input: HoldingClockInput): HoldingClock {
  const closed = input.status === "closed";
  const endedOn = input.realizedClosingDate ?? (closed ? input.closedAt ?? movedToClosedOn(input) : null);
  const none = (notCounted: HoldingClock["notCounted"]): HoldingClock => ({ daysOnSite: null, accruedCents: null, endedOn, notCounted });

  if (!input.startedAt) return none("no_start");
  if (closed && !endedOn) return none("no_end");
  const days = daysUntilDay(endedOn ?? input.today, input.startedAt);
  if (days === null) return none("no_start");
  if (endedOn && days < 0) return none("start_after_end");
  // A start date still to come has held for no days yet.
  const daysOnSite = Math.max(0, days);
  return {
    daysOnSite,
    accruedCents: input.monthlyCents === null ? null : Math.round(input.monthlyCents / 30) * daysOnSite,
    endedOn,
    notCounted: null,
  };
}
