/**
 * What hangs off a lead, as one person may see it: documents, offers, messages,
 * reports. A member limited to their assigned leads is not shown, and may not
 * open, what is linked to someone else's lead. Nobody else is asked anything
 * here, and no lead is read for them. `noticeLeadScope` decides.
 */
import { and, eq } from "drizzle-orm";
import { generatedDocuments, type AuditLogEntry, type Task } from "@shared/schema";
import { db } from "../db";
import { rowsInLeadScope } from "../storage/leadScope";
import { aboutVisibleTo, type LeadViewer } from "./noticeLeadScope";

/** The records a stored row, or a request, is linked to. */
export interface LinkedRecords {
  leadId?: unknown;
  dealId?: unknown;
  assignmentId?: unknown;
  propertyId?: unknown;
  noteId?: unknown;
  buyerProfileId?: unknown;
  /** The record a task or an entry says it is about. */
  entityType?: unknown;
  entityId?: unknown;
  /** The number or address it is being sent to. */
  to?: unknown;
}

/** Of these rows, the ones linked only to records this person may see. A row linked to nothing is everyone's. */
export async function linkedVisibleTo<T extends LinkedRecords>(orgId: number, viewer: LeadViewer, rows: T[]): Promise<T[]> {
  if (!viewer.scope) return rows;
  // The lead first, in one read for the whole list: what is left is this person's own rows.
  const theirs = await rowsInLeadScope(orgId, viewer.scope, rows, (r) => (typeof r.leadId === "number" ? r.leadId : null));
  return aboutVisibleTo(orgId, viewer, theirs, ({ leadId, dealId, assignmentId, propertyId, noteId, buyerProfileId, entityType, entityId, to }) => ({
    kind: "payload",
    // A lead id a request sent as text was not read above.
    data: { leadId: typeof leadId === "number" ? null : leadId, dealId, assignmentId, propertyId, noteId, buyerProfileId, entityType, entityId, to },
  }));
}

/** Whether this person may open, print or act on these records. If not, they are, to this person, not there. */
export const mayOpenRecord = async (orgId: number, viewer: LeadViewer, records: LinkedRecords): Promise<boolean> =>
  (await linkedVisibleTo(orgId, viewer, [records])).length > 0;

/** The same for one document, by its id. A document that does not exist may not be opened either. */
export async function mayOpenDocument(orgId: number, viewer: LeadViewer, documentId: number): Promise<boolean> {
  if (!viewer.scope) return true;
  const [document] = await db
    .select({ leadId: generatedDocuments.leadId, dealId: generatedDocuments.dealId, propertyId: generatedDocuments.propertyId })
    .from(generatedDocuments)
    .where(and(eq(generatedDocuments.organizationId, orgId), eq(generatedDocuments.id, documentId)));
  return !!document && mayOpenRecord(orgId, viewer, document);
}

/**
 * Of these tasks, the ones this person may see: not linked to someone else's
 * lead, or given to them, or written by them. Whoever gives a person a task has
 * told them about it, and hiding it would leave the work undone.
 */
export async function tasksVisibleTo<T extends Pick<Task, "id" | "entityType" | "entityId" | "assignedTo" | "createdBy">>(
  orgId: number,
  viewer: LeadViewer,
  tasks: T[],
): Promise<T[]> {
  if (!viewer.scope) return tasks;
  const { scope, userId } = viewer;
  const own = (t: T) => t.assignedTo === scope.assignedTo || t.createdBy === userId;
  const open = new Set((await linkedVisibleTo(orgId, viewer, tasks.filter((t) => !own(t)).map(({ id, entityType, entityId }) => ({ id, entityType, entityId })))).map((t) => t.id));
  return tasks.filter((t) => own(t) || open.has(t.id));
}

const NAMES_A_RECORD = /(?:_id|Id)s?$|^entity(?:T|_t)ype$/;

/**
 * Whether this person may have something run on every record a request names,
 * however deep in it the names are. Only ids are read: what someone typed is
 * not a link. The agents call a buyer's LEAD id `buyerId`.
 */
export async function mayRunOn(orgId: number, viewer: LeadViewer, parameters: unknown): Promise<boolean> {
  if (!viewer.scope) return true;
  const named: Record<string, unknown>[] = [];
  const read = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(read);
    if (!value || typeof value !== "object") return;
    const entries = Object.entries(value);
    const isBuyer = (key: string) => /^buyer(?:I|_i)d$/.test(key);
    named.push(Object.fromEntries(entries.filter(([key]) => NAMES_A_RECORD.test(key) && !isBuyer(key))));
    for (const [key, inside] of entries) {
      if (isBuyer(key)) named.push({ leadId: inside });
      read(inside);
    }
  };
  read(parameters);
  return (await aboutVisibleTo(orgId, viewer, [named], (data) => ({ kind: "payload", data }))).length > 0;
}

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
