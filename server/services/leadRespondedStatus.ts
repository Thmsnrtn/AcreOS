/**
 * A lead wrote back: may its stage move to "responded"?
 *
 * Inbound email and inbound SMS each set the status outright, so a seller
 * under contract who emailed "what time is closing?" fell back to "responded"
 * and left the stage the customer had put them in. The lifecycle table
 * (`LEAD_STATUS_TRANSITIONS`) already says which stages may go there. The
 * reply is stored and the drips stop either way: that is the caller's.
 *
 * A condition for the UPDATE rather than a check before it, so a stage changed
 * while the message was being stored is judged as it is now.
 */
import { notInArray, type SQL } from "drizzle-orm";
import { leads } from "@shared/schema";
import { LEAD_STATUSES, validateLeadTransition } from "@shared/lifecycle/pipeline-status";

export function mayMoveToResponded(): SQL {
  return notInArray(leads.status, LEAD_STATUSES.filter((status) => validateLeadTransition(status, "responded") !== null));
}
