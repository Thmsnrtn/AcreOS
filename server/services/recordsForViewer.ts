/**
 * What hangs off a lead, as one person may see it: documents, offers, messages,
 * reports. A member limited to their assigned leads is not shown, and may not
 * open, what is linked to someone else's lead. Nobody else is asked anything
 * here, and no lead is read for them. `noticeLeadScope` decides.
 */
import type { AuditLogEntry } from "@shared/schema";
import { rowsInLeadScope } from "../storage/leadScope";
import { aboutVisibleTo, type LeadViewer } from "./noticeLeadScope";

/** The records a stored row, or a request, is linked to. */
export interface LinkedRecords {
  leadId?: number | null;
  dealId?: unknown;
  assignmentId?: unknown;
  propertyId?: unknown;
  noteId?: unknown;
  buyerProfileId?: unknown;
  /** The number or address it is being sent to. */
  to?: unknown;
}

/** Of these rows, the ones linked only to records this person may see. A row linked to nothing is everyone's. */
export async function linkedVisibleTo<T extends LinkedRecords>(orgId: number, viewer: LeadViewer, rows: T[]): Promise<T[]> {
  if (!viewer.scope) return rows;
  // The lead first, in one read for the whole list: what is left is this person's own rows.
  const theirs = await rowsInLeadScope(orgId, viewer.scope, rows, (r) => r.leadId);
  return aboutVisibleTo(orgId, viewer, theirs, ({ dealId, assignmentId, propertyId, noteId, buyerProfileId, to }) => ({
    kind: "payload",
    data: { dealId, assignmentId, propertyId, noteId, buyerProfileId, to },
  }));
}

/** Whether this person may open, print or act on these records. If not, they are, to this person, not there. */
export const mayOpenRecord = async (orgId: number, viewer: LeadViewer, records: LinkedRecords): Promise<boolean> =>
  (await linkedVisibleTo(orgId, viewer, [records])).length > 0;

/** Of these entries of the account's activity log, the ones this person may see. */
export const auditVisibleTo = (orgId: number, viewer: LeadViewer, entries: AuditLogEntry[]): Promise<AuditLogEntry[]> =>
  aboutVisibleTo(orgId, viewer, entries, ({ entityType, entityId, changes, metadata, userId: madeBy }) => ({
    kind: "payload",
    madeBy,
    data: [
      { entityType, entityId },
      { taskId: entityType === "task" ? entityId : null, ticketId: entityType === "support_ticket" ? entityId : null },
      changes,
      metadata,
    ],
  }));
