/**
 * What the customer's own team is told when something happens on their account:
 * a seller replied, a payment is past due, a note is paid off, an import
 * finished, a mailing did not go out. In the app and by email, each by the person's own switch in
 * Settings → Notifications (notificationLivePairs.ts lists which).
 *
 * Nothing here throws. Each is called after the thing it reports is committed,
 * from a webhook or a job that must not fail because a notice did.
 */
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { acquiredNotes, leadEmails, leads, notes, type Lead } from "@shared/schema";
import { creditsReturnedWords, plainMailFailure, type CreditsReturned } from "@shared/outreach/mailFailure";
import { db } from "../db";
import { liveNote } from "../storage/liveNotes";
import { logger } from "../utils/logger";
// Its functions are loaded where a notice is sent: the dispatcher reads the
// database as it loads, and texting code imports this file.
import type { TeamNoticeItem } from "./notificationDispatcher";
import { realNote } from "./onboarding/sampleFilters";
import { detectOptKeyword } from "./tcpaCompliance";

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const fullName = (p: { firstName: string | null; lastName: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(" ").trim();
const longDate = (day: string) =>
  new Date(`${day}T00:00:00.000Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });

const failed = (what: string, orgId: number, err: unknown) =>
  logger.warn(`[team-notices] ${what} notice skipped for org ${orgId}`, err instanceof Error ? err : undefined);

/**
 * A lead texted or emailed back. A request to stop is not a reply. The seller's
 * words stay in the app: the notice says who replied and links to them.
 */
export async function tellTeamSellerReplied(reply: {
  orgId: number;
  lead: Pick<Lead, "id" | "firstName" | "lastName">;
  /** `emailId` is our stored row; `messageId` is the sender's, the same on every retry. */
  via: { channel: "text"; messageId: number; body: string } | { channel: "email"; emailId: number; messageId: string | null };
}): Promise<void> {
  const { orgId, lead, via } = reply;
  try {
    // An emailed request to stop never gets here (inboundEmailService).
    if (via.channel === "text" && detectOptKeyword(via.body) === "opt_out") return;

    // The email webhook remembers what it has seen in memory only, so a retry
    // after a restart is stored a second time. It is still one reply.
    if (via.channel === "email" && via.messageId) {
      const [earlier] = await db
        .select({ id: leadEmails.id })
        .from(leadEmails)
        .where(
          and(
            eq(leadEmails.organizationId, orgId),
            eq(leadEmails.leadId, lead.id),
            eq(leadEmails.messageId, via.messageId),
            lt(leadEmails.id, via.emailId),
          ),
        )
        .limit(1);
      if (earlier) return;
    }

    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId,
      eventId: "lead.responded",
      key: via.channel === "text" ? `text:${via.messageId}` : `email:${via.emailId}`,
      hourlySubject: `lead:${lead.id}`,
      items: [
        {
          about: { kind: "record", entityType: "lead", entityId: lead.id },
          title: `${fullName(lead) || "A seller"} replied`,
          message: `They answered by ${via.channel}. Open the lead to read it and reply.`,
          path: `/leads/${lead.id}`,
          entityType: "lead",
          entityId: lead.id,
        },
      ],
    });
  } catch (err) {
    failed("seller reply", orgId, err);
  }
}

/** A note the customer wrote has a serial id; one they bought has a uuid. */
type NoteId = number | string;

/** Who pays each of these notes. A sample note is left out: nobody owes on it. */
async function payersOf(orgId: number, ids: NoteId[]): Promise<Map<NoteId, string>> {
  const written = ids.filter((id): id is number => typeof id === "number");
  const bought = ids.filter((id): id is string => typeof id === "string");
  const payers = new Map<NoteId, string>();
  if (written.length > 0) {
    const rows = await db
      .select({ id: notes.id, firstName: leads.firstName, lastName: leads.lastName })
      .from(notes)
      .leftJoin(leads, and(eq(leads.id, notes.borrowerId), eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .where(and(eq(notes.organizationId, orgId), inArray(notes.id, written), liveNote(), realNote()));
    for (const r of rows) payers.set(r.id, fullName(r));
  }
  if (bought.length > 0) {
    const rows = await db
      .select({ id: acquiredNotes.id, payerName: acquiredNotes.payerName })
      .from(acquiredNotes)
      .where(and(eq(acquiredNotes.organizationId, orgId), inArray(acquiredNotes.id, bought)));
    for (const r of rows) payers.set(r.id, r.payerName);
  }
  return payers;
}

/** The parts of a notice that point at a note: a written one opens on the Finance page, a bought one has its own page. */
const atNote = (noteId: NoteId): Pick<TeamNoticeItem, "about" | "path" | "entityType" | "entityId"> => ({
  about: { kind: "record", entityType: "note", data: { noteId } },
  path: typeof noteId === "number" ? `/finance?note=${noteId}` : `/notes/${noteId}`,
  entityType: "note",
  entityId: typeof noteId === "number" ? noteId : null,
});

export interface MissedPayment {
  orgId: number;
  noteId: NoteId;
  /** The day it was due, YYYY-MM-DD. */
  dueDate: string;
  daysLate: number;
  /** What a bought note has just been marked. */
  marked?: string;
}

/**
 * Payments that have just gone past due, one email per person per run however
 * many there are. The caller passes each one once: only what it newly recorded.
 */
export async function tellTeamPaymentsMissed(missed: MissedPayment[]): Promise<void> {
  for (const orgId of new Set(missed.map((m) => m.orgId))) {
    try {
      const mine = missed.filter((m) => m.orgId === orgId);
      const payers = await payersOf(orgId, mine.map((m) => m.noteId));
      const items = mine.flatMap((m): TeamNoticeItem[] => {
        const who = payers.get(m.noteId);
        if (who === undefined) return [];
        const marked = m.marked ? ` The note is now marked ${m.marked === "default" ? "in default" : m.marked}.` : "";
        return [
          {
            ...atNote(m.noteId),
            title: who ? `${who}'s payment is past due` : "A note payment is past due",
            message: `It was due ${longDate(m.dueDate)}, ${plural(m.daysLate, "day")} ago, and has not been paid in full.${marked}`,
          },
        ];
      });
      if (items.length === 0) continue;
      const { dispatchTeamNotice } = await import("./notificationDispatcher");
      await dispatchTeamNotice({
        orgId,
        eventId: "finance.payment_missed",
        key: `${mine[0].noteId}:${mine[0].dueDate}:${mine[0].marked ?? "overdue"}`,
        items,
        summary: (count) => `${plural(count, "note payment")} past due`,
      });
    } catch (err) {
      failed("missed payment", orgId, err);
    }
  }
}

/** A posted payment brought a note's balance to zero. */
export async function tellTeamNotePaidOff(note: { orgId: number; noteId: NoteId; paymentId: number | string }): Promise<void> {
  const { orgId, noteId } = note;
  try {
    const who = (await payersOf(orgId, [noteId])).get(noteId);
    if (who === undefined) return;
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId,
      eventId: "finance.note_paid_off",
      key: `${noteId}:${note.paymentId}`,
      items: [
        {
          ...atNote(noteId),
          title: who ? `${who}'s note is paid off` : "A note is paid off",
          message: "The latest payment brought the balance to zero.",
        },
      ],
    });
  } catch (err) {
    failed("note paid off", orgId, err);
  }
}

/** A file of leads finished importing in the background. One notice for the file, never one per lead. */
export async function tellTeamLeadsImported(done: {
  orgId: number;
  jobId: number;
  importedBy: string;
  added: number;
  duplicates: number;
  errors: number;
}): Promise<void> {
  try {
    const left = [
      ...(done.duplicates > 0 ? [`${plural(done.duplicates, "duplicate")} skipped`] : []),
      ...(done.errors > 0 ? [`${plural(done.errors, "row")} could not be imported`] : []),
    ];
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId: done.orgId,
      eventId: "lead.imported",
      key: String(done.jobId),
      items: [
        {
          about: { kind: "org_leads", madeBy: done.importedBy },
          title: "Your leads finished importing",
          message: `${plural(done.added, "lead")} added${left.length > 0 ? `, ${left.join(", ")}` : ""}.`,
          path: "/leads",
          entityType: "lead",
          entityId: null,
        },
      ],
    });
  } catch (err) {
    failed("import finished", done.orgId, err);
  }
}

/** A mailing queued in Outreach did not go out, or only part of it did, once its hold was over. */
export async function tellTeamMailingFailed(mailing: {
  orgId: number;
  shipmentId: number;
  label: string | null;
  queuedBy: string | null;
  unsentPieces: number;
  mailedPieces: number;
  reason: string;
  creditsReturned: CreditsReturned | null;
}): Promise<void> {
  try {
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId: mailing.orgId,
      eventId: "campaign.mail_failed",
      key: String(mailing.shipmentId),
      items: [
        {
          about: { kind: "org_leads", madeBy: mailing.queuedBy },
          title: mailing.mailedPieces > 0 ? "Part of a mailing did not go out" : "A mailing did not go out",
          message: [
            `${mailing.label ? `"${mailing.label}": ` : ""}${plural(mailing.unsentPieces, "piece")} not mailed${mailing.mailedPieces > 0 ? `, ${mailing.mailedPieces.toLocaleString("en-US")} mailed` : ""}.`,
            plainMailFailure(mailing.reason),
            creditsReturnedWords(mailing.creditsReturned),
          ]
            .filter(Boolean)
            .join(" "),
          path: "/outreach/mail#in-flight",
          entityType: "mail_shipment",
          entityId: mailing.shipmentId,
        },
      ],
    });
  } catch (err) {
    failed("failed mailing", mailing.orgId, err);
  }
}
