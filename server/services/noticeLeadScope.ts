/**
 * Which team members may be told about a record, when some of them see only the
 * leads assigned to them (founder ruling 2026-12-22, issue #1043).
 *
 * The rule for WHO is limited is not decided here: it is
 * `resolveViewOnlyAssignedLeads` in utils/permissions.ts, the one the lead list
 * and the by-id gate use. This file answers the other half — which leads a
 * notice is about — by following the links the tables store:
 *
 *   lead                      itself
 *   property, rehab, cert     the property's seller and buyer
 *   deal                      its property's seller and buyer, plus the end
 *                             buyer when the event is about an assignment
 *   buyer                     the buyer profile's lead, else the property's
 *   note, payment             the borrower, else the property's
 *   parcel                    the watch's lead and property
 *   a Pax ask                 every record, and every address, the ask names
 *
 * Read when the notice goes out, so a lead reassigned in the middle of a run
 * follows its new assignment. A limited member is told only when EVERY lead the
 * notice is about is theirs. A link that cannot be read withholds the notice
 * from limited members and from nobody else.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  acquiredNotes,
  buyerProfiles,
  contractAssignments,
  deals,
  leads,
  notes,
  parcelAlerts,
  payments,
  pendingActions,
  properties,
  rentalLeases,
} from "@shared/schema";
import { db } from "../db";
import { logger } from "../utils/logger";
import { liveNote } from "../storage/liveNotes";
import { resolveViewOnlyAssignedLeads } from "../utils/permissions";

/** What a notice is about. Required of every caller, so none can forget to say. */
export type NoticeSubject =
  | { kind: "record"; entityType?: string | null; entityId?: number | null; data?: Record<string, unknown> | null }
  | { kind: "pax_ask"; pendingActionId: number }
  | { kind: "no_record" };

/** Leads of which a member must hold at least one. A named record gives one lead; an address may match several. */
type LeadGroup = number[];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function positiveId(value: unknown): number | null {
  const n = typeof value === "string" && /^\d{1,10}$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

const each = (...ids: Array<number | null | undefined>): LeadGroup[] =>
  ids.filter((id): id is number => typeof id === "number").map((id) => [id]);

/** A row the notice names but the table does not have: who it concerns is unknown, so it is not guessed. */
function found<T>(row: T | undefined, what: string): T {
  if (!row) throw new Error(`the ${what} this notice is about could not be found`);
  return row;
}

async function ofProperty(orgId: number, id: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ sellerId: properties.sellerId, buyerId: properties.buyerId })
    .from(properties)
    .where(and(eq(properties.organizationId, orgId), eq(properties.id, positiveId(id) ?? 0)));
  const p = found(row, "property");
  return each(p.sellerId, p.buyerId);
}

async function ofDeal(orgId: number, id: unknown, assignmentId: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ propertyId: deals.propertyId })
    .from(deals)
    .where(and(eq(deals.organizationId, orgId), eq(deals.id, positiveId(id) ?? 0)));
  const groups = await ofProperty(orgId, found(row, "deal").propertyId);
  if (positiveId(assignmentId) === null) return groups;
  const [assignment] = await db
    .select({ profileId: contractAssignments.endBuyerProfileId })
    .from(contractAssignments)
    .where(and(eq(contractAssignments.organizationId, orgId), eq(contractAssignments.id, positiveId(assignmentId) ?? 0)));
  const profileId = found(assignment, "contract assignment").profileId;
  return profileId === null ? groups : [...groups, ...(await ofBuyer(orgId, profileId, null))];
}

async function ofBuyer(orgId: number, id: unknown, propertyId: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ leadId: buyerProfiles.leadId })
    .from(buyerProfiles)
    .where(and(eq(buyerProfiles.organizationId, orgId), eq(buyerProfiles.id, positiveId(id) ?? 0)));
  const { leadId } = found(row, "buyer");
  if (leadId !== null) return each(leadId);
  return positiveId(propertyId) === null ? [] : ofProperty(orgId, propertyId);
}

/** A serial id is a note this organization wrote; a uuid is one it bought. */
async function ofNote(orgId: number, id: unknown): Promise<LeadGroup[]> {
  const [row] =
    typeof id === "string" && UUID.test(id)
      ? await db
          .select({ borrowerId: acquiredNotes.borrowerId, propertyId: acquiredNotes.propertyId })
          .from(acquiredNotes)
          .where(and(eq(acquiredNotes.organizationId, orgId), eq(acquiredNotes.id, id)))
      : await db
          .select({ borrowerId: notes.borrowerId, propertyId: notes.propertyId })
          .from(notes)
          .where(and(eq(notes.organizationId, orgId), eq(notes.id, positiveId(id) ?? 0), liveNote()));
  const note = found(row, "note");
  if (note.borrowerId !== null) return each(note.borrowerId);
  return note.propertyId === null ? [] : ofProperty(orgId, note.propertyId);
}

async function ofPayment(orgId: number, id: unknown, data: Record<string, unknown>): Promise<LeadGroup[]> {
  // The note first: a payment event's own id is the payment's, the note's, or 0
  // for a uuid-keyed ledger, depending on which ledger it came from.
  if (data.noteId !== undefined && data.noteId !== null) return ofNote(orgId, data.noteId);
  if (typeof data.leaseId === "string" && UUID.test(data.leaseId)) {
    const [lease] = await db
      .select({ propertyId: rentalLeases.propertyId })
      .from(rentalLeases)
      .where(and(eq(rentalLeases.organizationId, orgId), eq(rentalLeases.id, data.leaseId)));
    return ofProperty(orgId, found(lease, "lease").propertyId);
  }
  const [row] = await db
    .select({ noteId: payments.noteId })
    .from(payments)
    .where(and(eq(payments.organizationId, orgId), eq(payments.id, positiveId(id) ?? 0)));
  return ofNote(orgId, found(row, "payment").noteId);
}

async function ofParcel(orgId: number, id: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ leadId: parcelAlerts.leadId, propertyId: parcelAlerts.propertyId })
    .from(parcelAlerts)
    .where(and(eq(parcelAlerts.organizationId, orgId), eq(parcelAlerts.id, positiveId(id) ?? 0)));
  const alert = found(row, "parcel alert");
  return [...each(alert.leadId), ...(alert.propertyId === null ? [] : await ofProperty(orgId, alert.propertyId))];
}

async function ofRecord(
  orgId: number,
  entityType: string | null | undefined,
  entityId: unknown,
  data: Record<string, unknown>,
): Promise<LeadGroup[]> {
  // A scheduled workflow run is about no record.
  if (!entityType) return [];
  switch (entityType) {
    case "lead": {
      const id = positiveId(entityId);
      if (id === null) throw new Error("the notice names a lead without saying which");
      return [[id]];
    }
    case "property":
    case "rehab":
      return ofProperty(orgId, entityId);
    case "cert":
      // 0 is how a certificate with no parcel attached is written.
      return entityId === 0 ? [] : ofProperty(orgId, entityId);
    case "deal":
      return ofDeal(orgId, entityId, data.assignmentId);
    case "buyer":
      return ofBuyer(orgId, entityId, data.propertyId);
    case "note":
      // A balloon event's own id is the property's when there is one.
      return ofNote(orgId, data.noteId ?? entityId);
    case "payment":
      return ofPayment(orgId, entityId, data);
    case "parcel":
      return ofParcel(orgId, entityId);
    default:
      throw new Error(`a notice about a "${entityType}" has no rule here`);
  }
}

/** The leads an email address or phone number belongs to; none when it is on no lead. */
async function atAddress(orgId: number, to: { email?: unknown; phone?: unknown }): Promise<LeadGroup[]> {
  const groups: LeadGroup[] = [];
  if (typeof to.phone === "string" && to.phone) {
    const { storage } = await import("../storage");
    groups.push((await storage.findLeadsByPhoneLast10(orgId, to.phone)).map((l) => l.id));
  }
  if (typeof to.email === "string") {
    const addresses = [...new Set(to.email.split(/[\s<>,;:"']/).filter((part) => part.includes("@")).map((e) => e.toLowerCase()))];
    if (addresses.length > 0) {
      const rows = await db
        .select({ id: leads.id, email: sql<string>`lower(trim(${leads.email}))` })
        .from(leads)
        .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inArray(sql`lower(trim(${leads.email}))`, addresses)));
      groups.push(...addresses.map((a) => rows.filter((r) => r.email === a).map((r) => r.id)));
    }
  }
  return groups.filter((g) => g.length > 0);
}

/** Record names an ask uses for the things this file can follow; a task on anything else names no lead. */
const ASK_RECORD_TYPES = new Set(["lead", "property", "deal", "note", "buyer"]);

async function ofPaxAsk(orgId: number, pendingActionId: number): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ args: pendingActions.args, sourceRef: pendingActions.sourceRef })
    .from(pendingActions)
    .where(and(eq(pendingActions.organizationId, orgId), eq(pendingActions.id, pendingActionId)));
  const ask = found(row, "ask");
  const args: Record<string, unknown> = ask.args ?? {};
  const ref = ask.sourceRef ?? {};
  const groups: LeadGroup[] = [];

  const leadId = args.lead_id ?? args.leadId ?? ref.leadId ?? ref.borrowerId;
  if (leadId) groups.push(...(await ofRecord(orgId, "lead", leadId, {})));
  const dealId = args.deal_id ?? args.dealId ?? ref.dealId;
  if (dealId) groups.push(...(await ofDeal(orgId, dealId, null)));
  const propertyId = args.property_id ?? args.propertyId ?? ref.propertyId;
  if (propertyId) groups.push(...(await ofProperty(orgId, propertyId)));
  const noteId = args.note_id ?? args.noteId ?? ref.noteId;
  if (noteId) groups.push(...(await ofNote(orgId, noteId)));

  const attached = args.attach_to as { kind?: unknown; id?: unknown } | null | undefined;
  for (const [type, id] of [[args.entity_type ?? args.entityType, args.entity_id ?? args.entityId], [attached?.kind, attached?.id]]) {
    const named = typeof type === "string" ? type.trim().toLowerCase() : "";
    if (ASK_RECORD_TYPES.has(named)) groups.push(...(await ofRecord(orgId, named, id, {})));
  }
  // A send by bare address. With a lead named, that lead is the answer.
  if (!leadId) groups.push(...(await atAddress(orgId, { email: args.email ?? args.to, phone: args.phone_number })));
  return groups;
}

async function leadsConcerned(orgId: number, subject: NoticeSubject): Promise<LeadGroup[]> {
  if (subject.kind === "no_record") return [];
  if (subject.kind === "pax_ask") return ofPaxAsk(orgId, subject.pendingActionId);
  return ofRecord(orgId, subject.entityType, subject.entityId, subject.data ?? {});
}

interface MemberRow {
  id: number;
  role: string;
  viewOnlyAssignedLeads?: boolean | null;
}

/**
 * The members who may be told, and how many were left out because the notice is
 * about a lead they cannot see. Never throws. Reads nothing when nobody in the
 * list is limited.
 */
export async function membersWhoMayBeTold<M extends MemberRow>(
  orgId: number,
  members: M[],
  subject: NoticeSubject,
): Promise<{ told: M[]; withheld: number }> {
  const isLimited = (m: M) => resolveViewOnlyAssignedLeads(m.role, m.viewOnlyAssignedLeads);
  if (!members.some(isLimited)) return { told: members, withheld: 0 };

  let mayBeTold: (m: M) => boolean;
  try {
    const groups = await leadsConcerned(orgId, subject);
    const ids = [...new Set(groups.flat())];
    const rows = ids.length
      ? await db
          .select({ id: leads.id, assignedTo: leads.assignedTo })
          .from(leads)
          .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inArray(leads.id, ids)))
      : [];
    const assignee = new Map(rows.map((r) => [r.id, r.assignedTo]));
    // `leads.assigned_to` holds a team_members.id. An unassigned or deleted lead is nobody's.
    mayBeTold = (m) => groups.every((group) => group.some((id) => assignee.get(id) === m.id));
  } catch (err) {
    logger.warn(
      `[notice-lead-scope] could not tell which leads a notice in org ${orgId} is about; members limited to their own leads were left out`,
      err instanceof Error ? err : undefined,
    );
    mayBeTold = () => false;
  }
  const told = members.filter((m) => !isLimited(m) || mayBeTold(m));
  return { told, withheld: members.length - told.length };
}
