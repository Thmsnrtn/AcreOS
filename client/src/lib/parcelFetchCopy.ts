/**
 * What a failed parcel fetch may truthfully say about the property records.
 *
 * Founder ruling 2026-12-17B item 6: the bulk "fetch boundaries" toast said
 * "your existing property records are unchanged" when the browser gave up on
 * the request (30 s), while the server was still writing boundaries behind it.
 * When the request did not come back, nobody on this side knows what it
 * changed, so the copy may not say "unchanged":
 *
 * - The BULK fetch writes as it goes, so a failure part-way through can leave
 *   some properties located. Its failure copy never claims "unchanged",
 *   whatever the error.
 * - The SINGLE-property fetch writes only after a successful lookup, as its
 *   last step, so a failure the SERVER answered (an error status) really did
 *   leave the record alone. A failure where the request never came back (the
 *   browser's timeout, or a dropped connection) did not, so that case gets the
 *   "couldn't confirm" copy too.
 */

/** True when the request never came back with an answer: a timeout or an abort. */
export function requestNeverAnswered(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError" || error instanceof TypeError;
}

export function bulkParcelFetchFailureCopy(message: string): string {
  return `${message || "The run stopped"}. We couldn't confirm how far it got, so some properties may already have their new boundaries. The list has been refreshed; run it again to continue.`;
}

export function singleParcelFetchFailureCopy(message: string, error: unknown): string {
  if (requestNeverAnswered(error)) {
    return "The lookup took too long to answer, so we couldn't confirm whether the boundary was saved. The property has been refreshed; check it before trying again.";
  }
  return `${message} — your existing property records are unchanged.`;
}
