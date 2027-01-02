/**
 * What else happens when a deal is called off, said before it is. The server
 * does it in the same save (server/services/esign/endDealSigning.ts).
 */
import { DEALS_GOING_CHANGED, type DealsGoing } from "@shared/property/dealsGoing";
import { plural } from "@/lib/format";

export const WITHDRAWS_DOCUMENTS = "Any document still out for signature is withdrawn, so its signing links stop working.";
export const DELETE_ALSO = `${WITHDRAWS_DOCUMENTS} If the deal is closed, a commission nobody has been paid on it is removed too.`;

/** What goes with `properties` properties, in the words of the window that asks first. */
export function goesWithProperties(going: DealsGoing, properties: number, deal: string, deals: string): string {
  const { deals: n, closed, documentsOut, rehabs = 0 } = going;
  const [them, their] = properties === 1 ? ["it", "its"] : ["them", "their"];
  const projects = rehabs === 0 ? "" : ` ${their === "its" ? "Its" : "Their"} ${rehabs === 1 ? "rehab project also leaves" : `${rehabs} rehab projects also leave`} your rehabs list and totals.`;
  if (n === 0) return `No ${deals} go with ${them}.${projects}`;
  const ofThem = closed === 0 ? "" : n === 1 ? ", which is closed" : closed === n ? ", all of them closed" : `, ${closed} of them closed`;
  const out = documentsOut === 0 ? "" : ` ${plural(documentsOut, "document")} ${documentsOut === 1 ? "is" : "are"} out for signature now.`;
  return `This also deletes ${their} ${plural(n, deal, deals)}${ofThem}.${out} ${DELETE_ALSO}${projects}`;
}

/** What goes with the properties now, when that changing is why the server refused to delete them; otherwise null. */
export function dealsGoingNow(error: unknown): DealsGoing | null {
  const { details } = (error as { body?: { details?: { code?: string; now?: DealsGoing } } | null } | null)?.body ?? {};
  return details?.code === DEALS_GOING_CHANGED && details.now ? details.now : null;
}
