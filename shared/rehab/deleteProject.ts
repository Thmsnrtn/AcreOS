/** What is recorded on a rehab project that a delete would take out of the books. */
export interface RehabRecords {
  linesSpent: number;
  linesCommitted: number;
  holdingCosts: number;
  closingCosts: boolean;
  fundedDraws: number;
  contractorPayments: number;
  changeOrders: number;
  acceptedBids: number;
  sale: boolean;
}

/** Why a project can't be deleted, or null when nothing real is recorded on it. */
export function rehabKeptBy(r: RehabRecords, status: string): string | null {
  const some = (n: number, one: string, many: string) => (n === 0 ? [] : [n === 1 ? one : `${n} ${many}`]);
  const found = [
    ...some(r.linesSpent, "spending on 1 line", "lines with spending"),
    ...some(r.linesCommitted, "a committed amount on 1 line", "lines with a committed amount"),
    ...some(r.holdingCosts, "1 holding cost", "holding costs"),
    ...(r.closingCosts ? ["the closing costs you paid"] : []),
    ...some(r.fundedDraws, "1 funded draw", "funded draws"),
    ...some(r.contractorPayments, "1 contractor payment", "contractor payments"),
    ...some(r.changeOrders, "1 change order", "change orders"),
    ...some(r.acceptedBids, "an accepted bid", "accepted bids"),
    ...(r.sale ? ["the sale"] : []),
  ];
  if (found.length === 0) return null;
  const list = found.length === 1 ? found[0] : `${found.slice(0, -1).join(", ")} and ${found[found.length - 1]}`;
  // Change orders, holding costs and a sale are kept for good; the rest can be taken back.
  const forGood = r.changeOrders > 0 || r.holdingCosts > 0 || r.sale;
  const next = !forGood ? " If that was entered by mistake, clear it first."
    : status === "closed" ? "" : " If the work is over, set its status to closed instead.";
  return `This project can't be deleted, because it has real records on it: ${list}.${next}`;
}
