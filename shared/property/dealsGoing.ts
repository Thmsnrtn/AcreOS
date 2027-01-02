/**
 * What is deleted with a property: its deals, and the papers out for signature
 * on them. The window shows it before asking, the delete is sent with what was
 * shown, and the server refuses it when that is no longer so.
 */
import { z } from "zod";

const count = z.coerce.number().int().min(0).default(0);

/** A request that says nothing was shown nothing. */
export const dealsGoingSchema = z.object({ deals: count, closed: count, documentsOut: count });
export type DealsGoing = z.infer<typeof dealsGoingSchema>;

/** `details.code` of the 409; `details.now` is what goes with it today. */
export const DEALS_GOING_CHANGED = "DEALS_GOING_CHANGED";
