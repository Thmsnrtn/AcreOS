/** Small shared pieces of the note page's "terms, paid-through and ending" forms. */
import { queryClient } from "@/lib/queryClient";

export const PAYMENT_ESCROW_HELP =
  "Say how much of it goes to taxes and insurance. Enter 0 if none does, or leave it blank if you don't know.";

/**
 * "$1,234.50" to 123450, "5.25%" to 525. Null when it is not a plain number
 * with at most two decimals: a rate or price is never rounded for the person.
 */
export function parseHundredths(raw: string): number | null {
  const s = raw.replace(/[$%,\s]/g, "");
  if (!/^\d{1,11}(\.\d{1,2})?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

/** A change to a note's terms or status shows on every note read, whichever key shape it uses. */
export function refreshNoteReads(): void {
  void queryClient.invalidateQueries({
    predicate: (q) => typeof q.queryKey[0] === "string" && q.queryKey[0].startsWith("/api/notes"),
  });
}
