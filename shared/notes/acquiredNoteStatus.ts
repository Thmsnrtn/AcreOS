/**
 * The status words of a BOUGHT note (`acquired_notes.status`), in one place.
 *
 * A note is either open (the borrower still owes payments, so it ages) or
 * ended. An ended note is history: it does not age, gets no statements,
 * reminders or late steps, and its balance is not money coming in. Every
 * reader that asks "is this note over?" asks `isEndedNoteStatus`
 * (boughtNoteEndedStatuses.test.ts fails on a hand-typed list).
 *
 * The carried book (`notes.status`) has its own words: ./servicedStatus.ts.
 */
import type { LossMitStatus } from "../schema/notes-vertical";

export const OPEN_ACQUIRED_NOTE_STATUSES = ["performing", "late", "default"] as const;
export const ENDED_NOTE_STATUSES = ["paid_off", "sold", "foreclosed", "charged_off"] as const;
export const NOTE_STATUSES = [...OPEN_ACQUIRED_NOTE_STATUSES, ...ENDED_NOTE_STATUSES] as const;

export type OpenAcquiredNoteStatus = (typeof OPEN_ACQUIRED_NOTE_STATUSES)[number];
export type EndedNoteStatus = (typeof ENDED_NOTE_STATUSES)[number];
export type NoteStatus = (typeof NOTE_STATUSES)[number];

export const NOTE_STATUS_LABEL: Record<NoteStatus, string> = {
  performing: "Performing",
  late: "Late",
  default: "Default",
  paid_off: "Paid off",
  sold: "Sold",
  foreclosed: "Foreclosed",
  charged_off: "Written off",
};

export function noteStatusLabel(status: string): string {
  return (NOTE_STATUS_LABEL as Record<string, string>)[status] ?? status;
}

export function isEndedNoteStatus(status: string | null | undefined): status is EndedNoteStatus {
  return (ENDED_NOTE_STATUSES as readonly string[]).includes(status ?? "");
}

export function isOpenAcquiredNoteStatus(status: string | null | undefined): status is OpenAcquiredNoteStatus {
  return (OPEN_ACQUIRED_NOTE_STATUSES as readonly string[]).includes(status ?? "");
}

/**
 * What closing a loss-mit case does to its note. An outcome that is not here
 * (cured, modified) leaves the note open. The case keeps which one it was, so
 * a deed-in-lieu and a foreclosure stay tellable apart.
 */
export const CASE_OUTCOME_ENDS_NOTE: Partial<Record<LossMitStatus, EndedNoteStatus>> = {
  closed_foreclosed: "foreclosed",
  closed_dil: "foreclosed",
  closed_charged_off: "charged_off",
  closed_short_sale: "charged_off",
};

/** How a note ended, as its history says. */
export interface NoteEnding {
  status: EndedNoteStatus;
  /** When it was recorded here; null when nothing recorded it (an imported status, a payoff). */
  recordedAt: string | null;
  reason: string | null;
  /** The loss-mit outcome that ended it, when one did. */
  caseOutcome: LossMitStatus | null;
  /** Sold notes only. Null = not on record, never a guess. */
  saleDate: string | null;
  salePriceCents: number | null;
}
