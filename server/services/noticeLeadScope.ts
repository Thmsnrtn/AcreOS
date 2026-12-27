/**
 * Which team members may be told about a record, when some of them see only the
 * leads assigned to them (founder ruling 2026-12-22, issue #1043). A notice, a
 * live message, a push, the list of asks and the stored alerts all ask here.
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
 *   a Pax ask, an event       every record and address its payload names, and
 *                             every lead its words name
 *
 * Read when the notice goes out, so a lead reassigned in the middle of a run
 * follows its new assignment. A limited member is told only when EVERY lead the
 * notice is about is theirs. A link that cannot be read withholds the notice
 * from limited members and from nobody else. What came out of a support ticket is
 * shown to a limited member only when they opened that ticket.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  acquiredNotes,
  buyerBlastRecipients,
  buyerProfiles,
  contractAssignments,
  deals,
  leads,
  notes,
  parcelAlerts,
  payments,
  pendingActions,
  properties,
  rehabs,
  rentalLeases,
  supportTickets,
  systemAlerts,
  tasks,
  taxCertificates,
} from "@shared/schema";
import { db } from "../db";
import { logger } from "../utils/logger";
import type { AssignedLeadScope } from "../storage/leadScope";
import { liveNote } from "../storage/liveNotes";
import { resolveViewOnlyAssignedLeads } from "../utils/permissions";

/** What a notice is about. Required of every caller, so none can forget to say. */
export type NoticeSubject =
  | { kind: "record"; entityType?: string | null; entityId?: number | null; data?: Record<string, unknown> | null }
  | { kind: "pax_ask"; pendingActionId: number }
  /** A stored or published object, read for whatever it names. `madeBy`: who asked for it. */
  | { kind: "payload"; data: unknown; madeBy?: string | null }
  /** A total over the organization's leads: a limited member hears it only if they asked for it. */
  | { kind: "org_leads"; madeBy: string | null }
  | { kind: "no_record" };

/** Leads of which a member must hold at least one. A named record gives one lead; an address may match several. */
type LeadGroup = number[];

interface Concern {
  groups: LeadGroup[];
  /** Leads recognised only from an address in the words. Those named in them are found from `words`. */
  inWords: LeadGroup[];
  words: string;
  /** A person is described. If no lead matches them, nobody can say whose it is. */
  describesAPerson: boolean;
  /** It is known to be about leads that cannot be named. */
  unplaced: boolean;
  /** Support tickets it came out of. */
  tickets: number[];
  madeBy: string | null;
}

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
    const text = to.email;
    // An apostrophe is a quote around an address, or part of one (o'brien@).
    const addresses = [...new Set([/[\s<>,;:"']/, /[\s<>,;:"]/].flatMap((at) => text.split(at)).filter((part) => part.includes("@")).map((e) => e.toLowerCase()))];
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

/** Record names a payload uses for the things this file can follow; a task on anything else names no lead. */
const PAYLOAD_RECORD_TYPES = new Set(["lead", "property", "deal", "note", "buyer"]);

async function ofNamed(orgId: number, type: unknown, id: unknown): Promise<LeadGroup[]> {
  const named = typeof type === "string" ? type.trim().toLowerCase() : "";
  return PAYLOAD_RECORD_TYPES.has(named) ? ofRecord(orgId, named, id, {}) : [];
}

async function ofTask(orgId: number, id: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ type: tasks.entityType, id: tasks.entityId })
    .from(tasks)
    .where(and(eq(tasks.organizationId, orgId), eq(tasks.id, positiveId(id) ?? 0)));
  const task = found(row, "task");
  return task.id === null ? [] : ofNamed(orgId, task.type, task.id);
}

async function ofBlastRecipient(orgId: number, id: unknown): Promise<LeadGroup[]> {
  if (typeof id !== "string" || !UUID.test(id)) return [];
  const [row] = await db
    .select({ profileId: buyerBlastRecipients.buyerProfileId })
    .from(buyerBlastRecipients)
    .where(and(eq(buyerBlastRecipients.organizationId, orgId), eq(buyerBlastRecipients.id, id)));
  return ofBuyer(orgId, found(row, "blast recipient").profileId, null);
}

async function ofItsProperty(orgId: number, table: typeof rehabs | typeof taxCertificates, id: unknown): Promise<LeadGroup[]> {
  const [row] = await db
    .select({ propertyId: table.propertyId })
    .from(table)
    .where(and(eq(table.organizationId, orgId), sql`${table.id}::text = ${String(id)}`));
  const { propertyId } = found(row, "project or certificate");
  return propertyId === null ? [] : ofProperty(orgId, propertyId);
}

type Follow = (orgId: number, id: unknown, beside: Record<string, unknown>) => Promise<LeadGroup[]>;
const followLead: Follow = (orgId, id) => ofRecord(orgId, "lead", id, {});

/** The payload fields that name a record: lower case, no underscores. */
const BY_FIELD: Record<string, Follow> = {
  leadid: followLead,
  leadids: followLead,
  relatedleadid: followLead,
  borrowerid: followLead,
  sellerid: followLead,
  dealid: (orgId, id, beside) => ofDeal(orgId, id, beside.assignmentId ?? beside.assignment_id),
  dealids: (orgId, id) => ofDeal(orgId, id, null),
  propertyid: ofProperty,
  propertyids: ofProperty,
  noteid: ofNote,
  leaseid: (orgId, id) => ofPayment(orgId, null, { leaseId: id }),
  buyerid: (orgId, id, beside) => ofBuyer(orgId, id, beside.propertyId ?? beside.property_id),
  buyerprofileid: (orgId, id, beside) => ofBuyer(orgId, id, beside.propertyId ?? beside.property_id),
  taskid: ofTask,
  recipientid: ofBlastRecipient,
  rehabid: (orgId, id) => ofItsProperty(orgId, rehabs, id),
  certificateid: (orgId, id) => ofItsProperty(orgId, taxCertificates, id),
};
/** The payload fields that describe a person without saying which lead they are. */
const PERSON_FIELDS = new Set(["firstname", "lastname", "leadname", "sellername", "buyername", "borrowername", "ownername", "contactname"]);

/** The leads these words give the number, the email address or the phone of. */
async function addressedInWords(orgId: number, words: string): Promise<LeadGroup[]> {
  if (!words.trim()) return [];
  const groups: LeadGroup[] = [...words.matchAll(/\blead\s*#\s*(\d{1,10})\b/gi)].map((m) => [Number(m[1])]);
  groups.push(...(await atAddress(orgId, { email: words.replace(/[()[\]{}!?]|\.(?=\s|$)/g, " ") })));
  const phones = (words.match(/\d[\d ().-]{8,16}\d/g) ?? []).filter((p) => p.replace(/\D/g, "").length >= 10);
  for (const phone of new Set(phones)) groups.push(...(await atAddress(orgId, { phone })));
  return groups;
}

/** For each text, the live leads it names by first and last name together. One read for all of them: a page is many texts. */
async function namedInTexts(orgId: number, texts: string[]): Promise<LeadGroup[][]> {
  if (!texts.some((t) => t.trim())) return texts.map(() => []);
  // Both sides are folded by the database, so an accent or a case it treats its own way still compares equal.
  const folded = (text: unknown) => sql<string>`btrim(regexp_replace(lower(${text}), '[^[:alnum:]]+', ' ', 'g'))`;
  const { rows } = await db.execute<{ i: number; id: number; name: string }>(sql`
    with named as materialized (
      select ${leads.id} as id, ${folded(sql`${leads.firstName} || ' ' || ${leads.lastName}`)} as name
        from ${leads}
       where ${leads.organizationId} = ${orgId} and ${leads.deletedAt} is null
         and ${folded(leads.firstName)} <> '' and ${folded(leads.lastName)} <> ''
    ), texts as materialized (
      select t.i::int as i, ' ' || ${folded(sql`t.words`)} || ' ' as words
        from jsonb_array_elements_text(${JSON.stringify(texts)}::jsonb) with ordinality as t(words, i)
    )
    select texts.i, named.id, named.name from texts join named on position(' ' || named.name || ' ' in texts.words) > 0`);
  return texts.map((_text, n) => {
    const byName = new Map<string, number[]>();
    for (const r of rows) if (Number(r.i) === n + 1) byName.set(r.name, [...(byName.get(r.name) ?? []), Number(r.id)]);
    return [...byName.values()];
  });
}

async function ofPayload(orgId: number, data: unknown, madeBy: string | null): Promise<Concern> {
  const groups: LeadGroup[] = [];
  const tickets: number[] = [];
  const words: string[] = [];
  let describesAPerson = false;

  const read = async (value: unknown): Promise<void> => {
    if (typeof value === "string") words.push(value);
    if (Array.isArray(value)) for (const item of value) await read(item);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const o = value as Record<string, unknown>;
    const first = o.first_name ?? o.firstName;
    const last = o.last_name ?? o.lastName;
    if (first && last) words.push(`${String(first)} ${String(last)}`);
    groups.push(...(await ofNamed(orgId, o.entity_type ?? o.entityType, o.entity_id ?? o.entityId)));
    if (o.kind && o.id) groups.push(...(await ofNamed(orgId, o.kind, o.id)));
    for (const [key, v] of Object.entries(o)) {
      if (v === null || v === undefined || v === "") continue;
      const field = key.replace(/_/g, "").toLowerCase();
      if (field === "ticketid") tickets.push(positiveId(v) ?? 0);
      if (PERSON_FIELDS.has(field)) describesAPerson = true;
      const follow = BY_FIELD[field];
      if (follow) for (const id of Array.isArray(v) ? v : [v]) groups.push(...(await follow(orgId, id, o)));
      else await read(v);
      // A lead carried whole: `lead: { id, … }` or `leads: [{ id, … }]`.
      if (field === "lead" || field === "leads") {
        for (const one of Array.isArray(v) ? v : [v]) {
          if (one && typeof one === "object") groups.push(...(await followLead(orgId, (one as { id?: unknown }).id, o)));
        }
      }
    }
  };
  await read(data);
  const text = words.join("\n");
  return { groups, inWords: await addressedInWords(orgId, text), words: text, tickets, madeBy, describesAPerson, unplaced: false };
}

/** The columns of a waiting ask that say what it is about. */
interface AskAbout {
  args: unknown;
  sourceRef: unknown;
  reason: string | null;
  createdByUserId: string | null;
}

/** An ask, as a subject. A send by bare address is held to that address like a named lead. */
async function ofAsk(orgId: number, ask: AskAbout): Promise<Concern> {
  const args = (ask.args ?? {}) as Record<string, unknown>;
  const about = await ofPayload(orgId, [args, ask.sourceRef, ask.reason], ask.createdByUserId);
  if (!(args.lead_id ?? args.leadId)) {
    about.groups.push(...(await atAddress(orgId, { email: args.email ?? args.to, phone: args.phone_number })));
  }
  return about;
}

async function concernOf(orgId: number, subject: NoticeSubject): Promise<Concern> {
  if (subject.kind === "payload") return ofPayload(orgId, subject.data, subject.madeBy ?? null);
  // Built from an empty payload, so a field added to Concern is never missing here.
  if (subject.kind === "org_leads") return { ...(await ofPayload(orgId, {}, subject.madeBy)), unplaced: true };
  if (subject.kind === "pax_ask") {
    const [row] = await db
      .select({
        args: pendingActions.args,
        sourceRef: pendingActions.sourceRef,
        reason: pendingActions.reason,
        createdByUserId: pendingActions.createdByUserId,
      })
      .from(pendingActions)
      .where(and(eq(pendingActions.organizationId, orgId), eq(pendingActions.id, subject.pendingActionId)));
    return ofAsk(orgId, found(row, "ask"));
  }
  const groups = subject.kind === "no_record" ? [] : await ofRecord(orgId, subject.entityType, subject.entityId, subject.data ?? {});
  return { groups, inWords: [], words: "", describesAPerson: false, unplaced: false, tickets: [], madeBy: null };
}

/** A limited member, by team_members.id and by login. */
interface LimitedPerson {
  id: number;
  userId?: string | null;
}

/** For each concern, who may know about it. */
async function mayKnow(orgId: number, concerns: Concern[]): Promise<Array<(m: LimitedPerson) => boolean>> {
  const named = await namedInTexts(orgId, concerns.map((c) => c.words));
  const inWords = concerns.map((c, i) => [...c.inWords, ...named[i]]);
  const ids = [...new Set([...concerns.flatMap((c) => c.groups), ...inWords.flat()].flat())];
  const rows = ids.length
    ? await db
        .select({ id: leads.id, assignedTo: leads.assignedTo })
        .from(leads)
        .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inArray(leads.id, ids)))
    : [];
  const tickets = [...new Set(concerns.flatMap((c) => c.tickets))];
  const opened = tickets.length
    ? await db
        .select({ id: supportTickets.id, userId: supportTickets.userId })
        .from(supportTickets)
        .where(and(eq(supportTickets.organizationId, orgId), inArray(supportTickets.id, tickets)))
    : [];
  // `leads.assigned_to` holds a team_members.id. An unassigned or deleted lead is nobody's.
  const assignee = new Map(rows.map((r) => [r.id, r.assignedTo]));
  const opener = new Map(opened.map((t) => [t.id, t.userId]));
  return concerns.map((c, i) => (m) => {
    const theirs = (group: LeadGroup) => group.some((id) => assignee.get(id) === m.id);
    if (!c.groups.every(theirs)) return false;
    if (!c.tickets.every((t) => !!m.userId && opener.get(t) === m.userId)) return false;
    const unplaced = c.unplaced || (c.describesAPerson && c.groups.length + inWords[i].length === 0);
    // Someone may read back the words of an ask they made themselves.
    return (!!m.userId && c.madeBy === m.userId) || (!unplaced && inWords[i].every(theirs));
  });
}

const couldNotTell = (orgId: number, err: unknown) =>
  logger.warn(
    `[notice-lead-scope] could not tell which leads something in org ${orgId} is about; members limited to their own leads were left out`,
    err instanceof Error ? err : undefined,
  );

interface MemberRow extends LimitedPerson {
  role: string;
  viewOnlyAssignedLeads?: boolean | null;
}

/** Whether this member sees only the leads assigned to them, by the one resolver. */
export const isLimitedMember = (m: Omit<MemberRow, "id">) => resolveViewOnlyAssignedLeads(m.role, m.viewOnlyAssignedLeads);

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
  if (!members.some(isLimitedMember)) return { told: members, withheld: 0 };

  let mayBeTold: (m: M) => boolean;
  try {
    [mayBeTold] = await mayKnow(orgId, [await concernOf(orgId, subject)]);
  } catch (err) {
    couldNotTell(orgId, err);
    mayBeTold = () => false;
  }
  const told = members.filter((m) => !isLimitedMember(m) || mayBeTold(m));
  return { told, withheld: members.length - told.length };
}

/**
 * The logins an org-wide send must skip: the limited members who may not know
 * about `subject`, or every limited member when there is no subject. Throws when
 * the member list cannot be read, because then nobody can say who is limited.
 */
export async function usersToSkip(orgId: number, subject: NoticeSubject | null): Promise<ReadonlySet<string>> {
  const { storage } = await import("../storage");
  const members = await storage.getTeamMembers(orgId);
  const told = subject
    ? (await membersWhoMayBeTold(orgId, members, subject)).told
    : members.filter((m) => !isLimitedMember(m));
  const may = new Set(told.map((m) => m.userId));
  return new Set(members.map((m) => m.userId).filter((id) => !!id && !may.has(id)));
}

/** The person reading a list. No scope: they may see the whole organization's leads. */
export type LeadViewer = { scope?: undefined } | { scope: AssignedLeadScope; userId: string };

async function visibleTo<T>(orgId: number, viewer: LeadViewer, rows: T[], concerns: (row: T) => Promise<Concern[]>): Promise<T[]> {
  if (!viewer.scope || rows.length === 0) return rows;
  const me = { id: viewer.scope.assignedTo, userId: viewer.userId };
  const read: Array<{ row: T; about: Concern[] }> = [];
  let unread: unknown;
  for (const row of rows) {
    try {
      read.push({ row, about: await concerns(row) });
    } catch (err) {
      unread ??= err;
    }
  }
  if (unread !== undefined) couldNotTell(orgId, unread); // once for the list: each entry on a deleted deal is one
  try {
    const may = await mayKnow(orgId, read.flatMap((r) => r.about));
    let next = 0;
    return read.filter((r) => r.about.map(() => may[next++](me)).every(Boolean)).map((r) => r.row);
  } catch (err) {
    couldNotTell(orgId, err);
    return [];
  }
}

/** Of these rows, the ones this person may see, each read as what `about` says it is about. Not limited: all of them, with no read. */
export function aboutVisibleTo<T>(orgId: number, viewer: LeadViewer, rows: T[], about: (row: T) => NoticeSubject): Promise<T[]> {
  return visibleTo(orgId, viewer, rows, async (row) => [await concernOf(orgId, about(row))]);
}

/** How many times a list is read to fill one page for a limited member. Past it they get the shorter page. */
const MAX_READS = 10;

/**
 * One page of a list that has to be filtered after it is read. The limit and
 * the offset count the rows this person may see, so a page is not cut short by
 * rows they may not. Not limited: one read of exactly the page asked for.
 */
export async function visiblePage<T>(
  viewer: LeadViewer,
  page: { limit: number; offset?: number },
  read: (limit: number, offset: number) => Promise<T[]>,
  visible: (rows: T[]) => Promise<T[]>,
): Promise<T[]> {
  const { limit, offset = 0 } = page;
  if (!viewer.scope) return visible(await read(limit, offset));
  const size = Math.max(limit, 50);
  const seen: T[] = [];
  for (let n = 0; n < MAX_READS && seen.length < offset + limit; n++) {
    const rows = await read(size, n * size);
    seen.push(...(await visible(rows)));
    if (rows.length < size) break;
  }
  return seen.slice(offset, offset + limit);
}

/** Of these asks, the ones this person may see, count and act on. Not limited: all of them, with no read. */
export function asksVisibleTo<T extends AskAbout>(orgId: number, viewer: LeadViewer, asks: T[]): Promise<T[]> {
  return visibleTo(orgId, viewer, asks, async (ask) => [await ofAsk(orgId, ask)]);
}

/** Of these receipts of what Pax did, the ones this person may see. One made by a tap is about what its ask was about. */
export function receiptsVisibleTo<T extends { entityType: string; entityId: number; pendingActionId?: number }>(
  orgId: number,
  viewer: LeadViewer,
  receipts: T[],
): Promise<T[]> {
  return visibleTo(orgId, viewer, receipts, async (receipt) => {
    const own = await ofPayload(orgId, receipt, null);
    const askId = receipt.pendingActionId ?? (receipt.entityType === "pending_action" ? receipt.entityId : undefined);
    if (askId === undefined) return [own];
    const ask = await concernOf(orgId, { kind: "pax_ask", pendingActionId: askId });
    // Whoever made the ask may read back what came of it, and the ask says who a person described in it is.
    return [{ ...own, madeBy: ask.madeBy, describesAPerson: false }, ask];
  });
}

/** Of these stored alerts, the ones this person may see, dismiss or resolve. */
export function alertsVisibleTo(
  orgId: number,
  viewer: LeadViewer,
  alerts: Array<typeof systemAlerts.$inferSelect>,
): Promise<Array<typeof systemAlerts.$inferSelect>> {
  return visibleTo(orgId, viewer, alerts, async (alert) => {
    const leadId = /^lead_aging_(\d+)$/.exec(alert.type)?.[1];
    const named = alert.relatedEntityId === null ? {} : { entityType: alert.relatedEntityType, entityId: alert.relatedEntityId };
    const about = await ofPayload(orgId, [{ leadId }, named, alert.metadata, alert.title, alert.message], null);
    // A total over the organization's leads is not one limited member's figure.
    if (alert.relatedEntityType === "lead" && alert.relatedEntityId === null) about.unplaced = true;
    return [about];
  });
}

/**
 * Of these entries of the account's activity log, the ones this person may see.
 * Whoever did it may read back their own words. What came of a tap is also
 * about what its ask was about.
 */
export function entriesVisibleTo<T extends {
  entityType: string;
  entityId: number;
  description?: string | null;
  changes?: unknown;
  metadata?: unknown;
  userId?: string | null;
}>(orgId: number, viewer: LeadViewer, entries: T[]): Promise<T[]> {
  return visibleTo(orgId, viewer, entries, async (e) => {
    const named = { entityType: e.entityType, entityId: e.entityId };
    const own = await ofPayload(orgId, [named, e.description, e.changes, e.metadata], e.userId ?? null);
    const askId = e.entityType === "pending_action" ? e.entityId : positiveId((e.metadata as { pendingActionId?: unknown } | null | undefined)?.pendingActionId);
    return askId === null ? [own] : [own, await concernOf(orgId, { kind: "pax_ask", pendingActionId: askId })];
  });
}

/** What a comment on a record is about: the record, and any other lead its words name. */
export const commentSubject = (comment: { entityType: string; entityId: number; content: string; userId?: string }): NoticeSubject => ({
  kind: "payload",
  data: { entityType: comment.entityType, entityId: comment.entityId, content: comment.content },
  madeBy: comment.userId,
});

/** What one of Pax's cards is about. A card about a kind of record this file cannot follow is about nobody knows whom. */
export function nudgeSubject(card: {
  content: string;
  actionPrompt?: string | null;
  entityType?: string | null;
  entityId?: number | null;
}): NoticeSubject {
  const { entityType, entityId, content, actionPrompt } = card;
  if (entityType === "task") return { kind: "payload", data: { taskId: entityId, content, actionPrompt } };
  if (entityType && !PAYLOAD_RECORD_TYPES.has(entityType)) return { kind: "record", entityType, entityId };
  return { kind: "payload", data: { entityType, entityId, content, actionPrompt } };
}

/** What something Pax noticed is about: the record it names, and every lead and deal its figures were counted from. */
export function observationSubject(o: { title: string; description: string; metadata?: unknown }): NoticeSubject {
  const m = (o.metadata ?? {}) as { relatedEntityType?: unknown; relatedEntityId?: unknown };
  return { kind: "payload", data: [{ entityType: m.relatedEntityType, entityId: m.relatedEntityId }, m, o.title, o.description] };
}

/** Of these things Pax noticed, the ones this person may see. */
export const observationsVisibleTo = <T extends Parameters<typeof observationSubject>[0]>(orgId: number, viewer: LeadViewer, rows: T[]) =>
  aboutVisibleTo(orgId, viewer, rows, observationSubject);
