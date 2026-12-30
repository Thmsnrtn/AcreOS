/**
 * Putting a different person on a note.
 *
 * Everything a borrower does hangs off the NOTE, not off them: their payments,
 * statements and messages show to whoever signs in to its portal next, and the
 * bank account they authorised is the one autopay debits. So a borrower is
 * swapped only while the first one has left nothing behind.
 *
 * A note with nobody on it is not always a new note. Erasing a borrower's lead
 * empties the field and leaves their records (the foreign key is ON DELETE SET
 * NULL), and nothing on the note says it happened. What only a borrower could
 * have left there keeps a different person off it. What a lender may have typed
 * in before there was a borrower (an imported payment history) is a question
 * only the lender can answer, so they are asked.
 */
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { achMandates, borrowerMessages, borrowerSessions, leads, notePayoffQuotes, notes, paymentReminders, payments } from "@shared/schema";
import { periodicStatements } from "@shared/schema/reg-z";
import { db } from "../../db";
import { liveNote } from "../../storage/liveNotes";
import { clock } from "../../utils/clock";
import { REMINDER_STATUS } from "../reminderOutcome";

type NoteWithBorrower = Pick<typeof notes.$inferSelect, "id" | "organizationId" | "borrowerId">;

/** Whether this organization holds the lead and has not deleted it. */
export async function isLiveLead(organizationId: number, leadId: number): Promise<boolean> {
  const found = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), eq(leads.id, leadId), isNull(leads.deletedAt)));
  return found.length > 0;
}

/** Whether this live lead's email is the one given (already trimmed and lower-cased). Compared in the database: nobody's email is read out. */
async function leadHasEmail(organizationId: number, leadId: number, email: string): Promise<boolean> {
  const found = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), eq(leads.id, leadId), isNull(leads.deletedAt), sql`lower(trim(${leads.email})) = ${email}`));
  return found.length > 0;
}

/** What people have left on a note, and the emails of those who signed in or authorised a bank account on it. */
async function leftOnNote({ id, organizationId: org }: NoteWithBorrower) {
  const any = async (rows: Promise<unknown[]>) => (await rows).length > 0;
  const ofLoan = and(eq(periodicStatements.organizationId, org), eq(periodicStatements.loanId, String(id)));
  const [paid, statements, messages, quoted, mandates, sessions, open, [row]] = await Promise.all([
    any(db.select({ id: payments.id }).from(payments).where(and(eq(payments.organizationId, org), eq(payments.noteId, id))).limit(1)),
    any(db.select({ id: periodicStatements.id }).from(periodicStatements).where(ofLoan).limit(1)),
    db.selectDistinct({ from: borrowerMessages.senderType }).from(borrowerMessages).where(and(eq(borrowerMessages.orgId, org), eq(borrowerMessages.noteId, id))),
    any(
      db
        .select({ id: notePayoffQuotes.id })
        .from(notePayoffQuotes)
        .where(and(eq(notePayoffQuotes.organizationId, org), eq(notePayoffQuotes.noteSystem, "serviced_note"), eq(notePayoffQuotes.noteRef, String(id)), eq(notePayoffQuotes.channel, "borrower_portal")))
        .limit(1),
    ),
    db.selectDistinct({ email: achMandates.agreedByEmail }).from(achMandates).where(and(eq(achMandates.organizationId, org), eq(achMandates.noteId, id))),
    // A session from before the org was pinned on it has none; the note is this org's either way.
    db.selectDistinct({ email: borrowerSessions.email }).from(borrowerSessions).where(eq(borrowerSessions.noteId, id)),
    any(db.select({ id: borrowerSessions.id }).from(borrowerSessions).where(and(eq(borrowerSessions.noteId, id), gt(borrowerSessions.expiresAt, clock.now()))).limit(1)),
    db
      .select({
        autoPayEnabled: notes.autoPayEnabled,
        paymentAccountId: notes.paymentAccountId,
        fallbackPaymentAccounts: notes.fallbackPaymentAccounts,
        pendingCheckoutSessionId: notes.pendingCheckoutSessionId,
        atrDeterminationCompleted: notes.atrDeterminationCompleted,
        atrDetermination: notes.atrDetermination,
        atrExemptionCode: notes.atrExemptionCode,
      })
      .from(notes)
      .where(and(eq(notes.id, id), eq(notes.organizationId, org), liveNote())),
  ]);
  return {
    paid,
    statements,
    quoted,
    messages: messages.length > 0,
    borrowerWrote: messages.some((m) => m.from === "borrower"),
    bank: mandates.length > 0 || !!row?.autoPayEnabled || !!row?.paymentAccountId || !!row?.fallbackPaymentAccounts?.length,
    checkout: !!row?.pendingCheckoutSessionId,
    ability: !!row?.atrDeterminationCompleted || !!row?.atrDetermination,
    // These two exemptions rest on who the borrower is and what they borrow for.
    exemption: row?.atrExemptionCode === "business_purpose" || row?.atrExemptionCode === "commercial_borrower",
    open,
    emails: new Set([...mandates, ...sessions].map((r) => (r.email ?? "").trim().toLowerCase())),
    mandateEmails: new Set(mandates.map((r) => (r.email ?? "").trim().toLowerCase())),
  };
}

const listed = (things: Array<string | false>): string => {
  const left = things.filter((thing): thing is string => typeof thing === "string");
  return left.length < 2 ? left.join("") : `${left.slice(0, -1).join(", ")} and ${left[left.length - 1]}`;
};

export type BorrowerChangeRefusal = { code: "BORROWER_CHANGE_REFUSED" | "BORROWER_RECORDS_UNCONFIRMED"; message: string };

/**
 * Why the note may not move from its borrower to `next` (a lead's id, or null
 * for nobody). Null when it may. `recordsAreTheirs` is the lender's own answer
 * to BORROWER_RECORDS_UNCONFIRMED; it lifts that one and nothing else.
 */
export async function borrowerChangeRefusal(note: NoteWithBorrower, next: number | null, recordsAreTheirs = false): Promise<BorrowerChangeRefusal | null> {
  if (next === note.borrowerId) return null;
  const left = await leftOnNote(note);
  const refused = (message: string): BorrowerChangeRefusal => ({ code: "BORROWER_CHANGE_REFUSED", message });

  if (note.borrowerId === null && next !== null) {
    // One person has one email, so more than one known email is already somebody else.
    const isTheirs = async (known: Set<string>) => known.size === 1 && (await leadHasEmail(note.organizationId, next, [...known][0]));
    if (left.mandateEmails.size > 0 && !(await isTheirs(left.mandateEmails))) {
      return refused("Someone else's bank account was authorised to pay this note, so another person can't be put on it. Make a new note for them.");
    }
    const records = listed([left.paid && "payments", left.statements && "statements", left.messages && "messages", left.ability && "an ability-to-repay record"]);
    // The people known to have used the note settle whose records these are.
    if (await isTheirs(left.emails)) return null;
    const someoneWasHere = left.borrowerWrote || left.quoted || left.bank || left.checkout;
    if (someoneWasHere || (left.emails.size > 0 && records)) {
      return refused("Someone else has been the borrower on this note and their records are still on it, so another person can't be put on it. Make a new note for them.");
    }
    if (records && !recordsAreTheirs) {
      return {
        code: "BORROWER_RECORDS_UNCONFIRMED",
        message: `This note already has ${records} on it. The borrower you choose will be able to see them. Confirm that they belong to this person.`,
      };
    }
    return null;
  }

  const list = listed([
    left.paid && "payments on it",
    left.statements && "statements on it",
    left.messages && "messages on it",
    left.quoted && "a payoff quote on it",
    left.bank && "a bank account or card saved for it",
    left.checkout && "a card payment started on it",
    left.ability && "their ability to repay recorded on it",
    left.exemption && "a lending-rule exemption that depends on them recorded on it",
    left.open && "the borrower portal open now",
  ]);
  if (!list) return null;
  return refused(
    next !== null
      ? `The borrower on this note can't be changed: they have ${list}. What belongs to one person would pass to the other. If the loan has a new borrower, make a new note for them.`
      : `The borrower can't be taken off this note: they have ${list}.`,
  );
}

/** Notices written to the borrower who was just taken off the note are not sent to them. */
export async function cancelNoticesToFormerBorrower(note: NoteWithBorrower): Promise<void> {
  if (note.borrowerId === null) return;
  await db
    .update(paymentReminders)
    .set({ status: REMINDER_STATUS.cancelled, failureReason: "The borrower on this note was changed before this notice went out" })
    .where(
      and(
        eq(paymentReminders.organizationId, note.organizationId),
        eq(paymentReminders.noteId, note.id),
        eq(paymentReminders.borrowerId, note.borrowerId),
        inArray(paymentReminders.status, [REMINDER_STATUS.scheduled, REMINDER_STATUS.queued, REMINDER_STATUS.awaitingApproval]),
      ),
    );
}
