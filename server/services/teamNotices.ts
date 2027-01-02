/**
 * What the customer's own team is told when something happens on their account:
 * a seller replied, a payment or rent is past due, a note is paid off, an import
 * finished, a mailing did not go out, a scheduled prompt stopped. In the app and by email, each by the person's own switch in
 * Settings → Notifications (notificationLivePairs.ts lists which).
 *
 * Nothing here throws. Each is called after the thing it reports is committed,
 * from a webhook or a job that must not fail because a notice did.
 */
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { longDate } from "@shared/dates/calendar";
import { formatCents } from "@shared/finance/cents";
import { acquiredNotes, leadEmails, leads, notes, type Lead } from "@shared/schema";
import { PAX_CONTROLS_PATH } from "@shared/pax-glossary-core";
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

export interface LateRent {
  orgId: number;
  chargeId: string;
  leaseId: string;
  /** "base_rent", or another charge on the lease. */
  chargeType: string;
  /** The day it was due, YYYY-MM-DD. */
  dueDate: string;
  daysLate: number;
  /** What is left of the charge, whoever owes it. */
  outstandingCents: number;
}

/**
 * Rent that has just gone past its grace period: one notice for each charge, one
 * email per person per run. The caller passes each charge once. The tenant is
 * only called late for their own part; a housing authority's part says so.
 */
export async function tellTeamRentLate(late: LateRent[]): Promise<void> {
  for (const orgId of new Set(late.map((l) => l.orgId))) {
    try {
      const { lateRentOwed } = await import("./rental/lateRentOwed");
      const { leaseLabels, leaseTenantNames } = await import("./rental/leaseDirectory");
      const mine = late.filter((l) => l.orgId === orgId);
      const leaseIds = mine.map((l) => l.leaseId);
      const [labels, tenantsOn] = await Promise.all([leaseLabels(orgId, leaseIds), leaseTenantNames(orgId, leaseIds)]);
      const items: TeamNoticeItem[] = [];
      for (const l of mine) {
        const label = labels.get(l.leaseId);
        if (label === undefined) continue;
        const owed = await lateRentOwed(orgId, l);
        const who = tenantsOn.get(l.leaseId)?.[0]?.name;
        const rent = l.chargeType === "base_rent";
        const due = `${formatCents(owed.cents)} was due ${longDate(l.dueDate)}, ${plural(l.daysLate, "day")} ago`;
        const words = {
          tenant: {
            title: who ? `${who}${rent ? "'s rent is past due" : " has a charge past due"}` : rent ? "Rent is past due" : "A charge on a lease is past due",
            message: `${due}, and has not been paid.`,
          },
          housing_authority: {
            title: "A housing authority's rent payment is past due",
            message: `${due}. That is the housing authority's part. The tenant has paid theirs.`,
          },
          not_recorded: {
            title: "Rent is past due",
            message: `${due}. Your records don't say how much of it is the tenant's and how much is the housing authority's.`,
          },
        }[owed.by];
        items.push({
          about: { kind: "record", entityType: "payment", data: { leaseId: l.leaseId } },
          title: words.title,
          message: `${label}. ${words.message}`,
          path: "/rent-roll",
          entityType: "rent_charge",
          entityId: null,
        });
      }
      if (items.length === 0) continue;
      const { dispatchTeamNotice } = await import("./notificationDispatcher");
      await dispatchTeamNotice({
        orgId,
        eventId: "finance.rent_late",
        key: `${mine[0].chargeId}:${mine[0].dueDate}`,
        items,
        summary: (count) => `${plural(count, "rent charge")} past due`,
      });
    } catch (err) {
      failed("late rent", orgId, err);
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

export interface StatementNotSent {
  noteId: NoteId;
  statementId: string;
  /** The month it covers, as "December 2026". */
  month: string;
  reason: "no_email_connected" | "no_address" | "address_refused" | "unconfirmed" | "gave_up";
}

/**
 * Borrower statements that were made but not emailed, and why. With no email
 * connected none of them could go, so that is one notice however many there
 * are; anything else is about one borrower. The caller passes each one once.
 */
export async function tellTeamStatementsNotSent(orgId: number, notSent: StatementNotSent[], tries: number): Promise<void> {
  try {
    const payers = await payersOf(orgId, notSent.map((s) => s.noteId));
    const waiting = notSent.filter((s) => s.reason === "no_email_connected" && payers.has(s.noteId));
    const why: Record<Exclude<StatementNotSent["reason"], "no_email_connected">, string> = {
      no_address: "There is no email address on file for them. Add one and their latest statement goes out within a day.",
      address_refused: "The email address on file for them didn't accept it. Correct the address and it is tried again within a day.",
      unconfirmed: "We couldn't confirm whether it reached them, so it won't be sent again in case they get it twice. Ask them if it arrived.",
      gave_up: `It was tried ${tries} times and didn't go out, so it won't be tried again. Their next statement is emailed as usual.`,
    };
    const items: TeamNoticeItem[] = waiting.length > 0
      ? [
          {
            about: { kind: "no_record" },
            title: "Borrower statements are waiting for your email",
            message: `${plural(waiting.length, "statement")} couldn't be emailed because your business has no email connected. Connect one and each borrower's latest statement goes out within a day.`,
            path: "/settings/email",
            entityType: "settings",
            entityId: null,
          },
        ]
      : [];
    for (const s of notSent) {
      const who = payers.get(s.noteId);
      if (who === undefined || s.reason === "no_email_connected") continue;
      items.push({
        ...atNote(s.noteId),
        title: who ? `${who}'s ${s.month} statement wasn't emailed` : `A borrower's ${s.month} statement wasn't emailed`,
        message: why[s.reason],
      });
    }
    if (items.length === 0) return;
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId,
      eventId: "finance.statement_not_sent",
      key: `${notSent[0].statementId}:${notSent[0].reason}`,
      items,
      summary: () => "Some borrower statements weren't emailed",
    });
  } catch (err) {
    failed("statement not sent", orgId, err);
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
  /** Of the unsent ones, those whose answer from the provider was lost: nobody knows. */
  unsurePieces?: number;
  reason: string;
  creditsReturned: CreditsReturned | null;
  /** A campaign's own mailing that stopped part-way: `shipmentId` is its order, `reason` what the campaign says about it. */
  campaignId?: number;
}): Promise<void> {
  try {
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    const unsure = mailing.unsurePieces ?? 0;
    const counts = [
      mailing.unsentPieces - unsure > 0 ? `${plural(mailing.unsentPieces - unsure, "piece")} not mailed` : null,
      unsure > 0 ? `${plural(unsure, "piece")} may or may not have been mailed` : null,
      mailing.mailedPieces > 0 ? `${mailing.mailedPieces.toLocaleString("en-US")} mailed` : null,
    ].filter(Boolean);
    await dispatchTeamNotice({
      orgId: mailing.orgId,
      eventId: "campaign.mail_failed",
      key: mailing.campaignId === undefined ? String(mailing.shipmentId) : `campaign-order:${mailing.shipmentId}`,
      items: mailing.campaignId !== undefined ? [
        {
          about: { kind: "org_leads", madeBy: mailing.queuedBy },
          title: "A campaign mailing stopped part-way",
          message: `${mailing.label ? `"${mailing.label}": ` : ""}${mailing.reason}`,
          path: "/campaigns",
          entityType: "campaign",
          entityId: mailing.campaignId,
        },
      ] : [
        {
          about: { kind: "org_leads", madeBy: mailing.queuedBy },
          title: unsure > 0 ? "A mailing was interrupted" : mailing.mailedPieces > 0 ? "Part of a mailing did not go out" : "A mailing did not go out",
          message: [
            `${mailing.label ? `"${mailing.label}": ` : ""}${counts.join(", ")}.`,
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

/** A scheduled Pax prompt did not run and will not for now: a plan limit, or its person left the team. */
export async function tellTeamPromptStopped(stop: {
  orgId: number;
  taskId: number;
  /** The run row that recorded it: one email for it, however often this is called. */
  runId: number;
  madeBy: string | null;
  title: string;
  message: string;
}): Promise<void> {
  try {
    const { dispatchTeamNotice } = await import("./notificationDispatcher");
    await dispatchTeamNotice({
      orgId: stop.orgId,
      eventId: "pax.prompt_stopped",
      key: String(stop.runId),
      items: [
        {
          about: { kind: "org_leads", madeBy: stop.madeBy },
          title: stop.title,
          message: stop.message,
          path: PAX_CONTROLS_PATH,
          entityType: "scheduled_task",
          entityId: stop.taskId,
        },
      ],
    });
  } catch (err) {
    failed("stopped prompt", stop.orgId, err);
  }
}
