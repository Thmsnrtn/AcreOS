/**
 * What goes with a deleted property: its deals, the papers out for signature on
 * them, and its rehab project, which is kept but leaves the rehabs list. The window shows it before asking, the delete is sent with what was
 * shown, and the server refuses it when that is no longer so.
 *
 * Every page loads this file, so it imports nothing: the check of what a
 * request sends is in server/routes-properties.ts.
 */
export interface DealsGoing {
  deals: number;
  closed: number;
  documentsOut: number;
  rehabs: number;
}

/** `details.code` of the 409; `details.now` is what goes with it today. */
export const DEALS_GOING_CHANGED = "DEALS_GOING_CHANGED";
