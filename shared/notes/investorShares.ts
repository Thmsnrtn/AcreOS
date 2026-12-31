/**
 * An investor's share of a note, and the days it covers.
 *
 * A share runs from its first day to its last, both included. No last day means
 * it is still running. No first day is a row from before shares were dated: it
 * counts from the note's first payment, and every surface that uses one says so
 * (`NO_START_DATE`). A change of percentage is two rows, one after the other.
 *
 * Days are `YYYY-MM-DD` strings, which sort as dates. Pure and browser-safe.
 */

export const WHOLE_NOTE_BPS = 10_000;

export const NO_START_DATE = "No start date is recorded for this share, so it counts from the first payment.";

export interface DatedShare {
  percentageBps: number;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

/** Sorts before every day: the start of a share that has no start date. */
const BEGINNING = "";

export function shareCoversDay(share: DatedShare, day: string): boolean {
  return (share.effectiveFrom ?? BEGINNING) <= day && (!share.effectiveTo || share.effectiveTo >= day);
}

/** What the shares running on `day` add up to. */
export function allocatedOn(shares: DatedShare[], day: string): number {
  return shares.reduce((sum, s) => sum + (shareCoversDay(s, day) ? s.percentageBps : 0), 0);
}

/**
 * The day in [from, to] on which the most of the note is taken, and how much.
 * The total only rises on a day a share starts, so those days and the first one
 * are all there is to look at. `day` is null when that is before any date.
 */
export function busiestDay(
  shares: DatedShare[],
  from: string | null | undefined,
  to: string | null | undefined,
): { day: string | null; bps: number } {
  const first = from || BEGINNING;
  const days = [first, ...shares.map((s) => s.effectiveFrom ?? BEGINNING).filter((d) => d > first && (!to || d <= to))];
  let most = { day: first, bps: allocatedOn(shares, first) };
  for (const day of days.sort()) {
    const bps = allocatedOn(shares, day);
    if (bps > most.bps) most = { day, bps };
  }
  return { day: most.day || null, bps: most.bps };
}

const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
export const shareDay = (day: string): string => DAY.format(new Date(`${day.slice(0, 10)}T00:00:00.000Z`));

/** "Nov 1, 2026 to Mar 3, 2027", for a statement line or a list. */
export function shareDates(share: Pick<DatedShare, "effectiveFrom" | "effectiveTo">): string {
  const { effectiveFrom: from, effectiveTo: to } = share;
  if (from && to) return `${shareDay(from)} to ${shareDay(to)}`;
  if (from) return `From ${shareDay(from)}`;
  return to ? `Until ${shareDay(to)}` : "All payments";
}
