/**
 * The deal page's Earnest money link (AssignmentPanel) opens the tracker as
 * `/earnest-money?dealId=N`. One builder and one parser, so the link and the
 * page cannot disagree about the parameter.
 */
export function earnestMoneyHrefForDeal(dealId: number): string {
  return `/earnest-money?dealId=${dealId}`;
}

/** `?dealId=N`: a positive integer, or null for anything else. */
export function dealIdFromSearch(search: string): number | null {
  const raw = new URLSearchParams(search).get("dealId");
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}
