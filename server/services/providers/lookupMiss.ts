/**
 * How a provider says WHY it has nothing, and how the registry passes that on.
 *
 * A provider throws one of the two errors below when it knows the reason. Any
 * other throw (an HTTP error, a timeout, a refused connection, a reply that is
 * not an answer) means the source could not be reached: silence is never read
 * as "no record here".
 */
import type { LookupMissKind } from "@shared/parcel/lookupMiss";
import type { DataCategory } from "./types";

/** Reported to the caller of the registry when a lookup returns null. */
export interface LookupMiss {
  category: DataCategory;
  kind: LookupMissKind;
  /** The sources this is about, as shown to people ("FEMA NFHL"). */
  sources: string[];
}

/** The source answered: it has nothing for this place. */
export class NoRecordError extends Error {}

/** There was nobody to ask: not set up, not covered, or not a question it takes. */
export class NotAvailableError extends Error {}

export function missKindOf(error: unknown): LookupMissKind {
  if (error instanceof NoRecordError) return "no_record";
  if (error instanceof NotAvailableError) return "not_available";
  return "unreachable";
}
