/**
 * Putting a different person on a note.
 *
 * Everything a borrower does hangs off the NOTE, not off them: their payments
 * and messages show to whoever signs in to its portal next, the bank account
 * they authorised is the one autopay debits, and a sign-in they already hold
 * keeps reading the note after they are taken off it. So a borrower may be set
 * on a note that has none, and swapped only while the first one has left
 * nothing behind.
 */
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { achMandates, borrowerMessages, borrowerSessions, leads, notes, paymentReminders, payments } from "@shared/schema";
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

/** Why the note may not move from its borrower to `next` (a lead's id, or null for nobody). Null when it may. */
export async function borrowerChangeRefusal(
  note: NoteWithBorrower,
  next: number | null,
): Promise<string | null> {
  if (next === note.borrowerId) return null;
  const org = note.organizationId;

  if (note.borrowerId === null && next !== null) {
    // Nobody is on the note, but its first borrower's lead may have been
    // erased while the bank account they authorised is still on it.
    const someoneElses = await db
      .select({ id: achMandates.id })
      .from(achMandates)
      .leftJoin(leads, and(eq(leads.organizationId, org), eq(leads.id, next), isNull(leads.deletedAt), sql`lower(${leads.email}) = lower(${achMandates.agreedByEmail})`))
      .where(and(eq(achMandates.organizationId, org), eq(achMandates.noteId, note.id), inArray(achMandates.status, ["pending", "active"]), isNull(leads.id)))
      .limit(1);
    return someoneElses.length > 0
      ? "Someone else's bank account is authorised to pay this note, so another person can't be put on it. Make a new note for them."
      : null;
  }

  const any = async (rows: Promise<unknown[]>) => (await rows).length > 0;
  const [paid, wrote, bank, signedIn, onNote] = await Promise.all([
    any(db.select({ id: payments.id }).from(payments).where(and(eq(payments.organizationId, org), eq(payments.noteId, note.id))).limit(1)),
    any(db.select({ id: borrowerMessages.id }).from(borrowerMessages).where(and(eq(borrowerMessages.orgId, org), eq(borrowerMessages.noteId, note.id))).limit(1)),
    any(db.select({ id: achMandates.id }).from(achMandates).where(and(eq(achMandates.organizationId, org), eq(achMandates.noteId, note.id))).limit(1)),
    // A session from before the org was pinned on it has none; the note is this org's either way.
    any(db.select({ id: borrowerSessions.id }).from(borrowerSessions).where(and(eq(borrowerSessions.noteId, note.id), gt(borrowerSessions.expiresAt, clock.now()))).limit(1)),
    db
      .select({
        autoPayEnabled: notes.autoPayEnabled,
        paymentAccountId: notes.paymentAccountId,
        fallbackPaymentAccounts: notes.fallbackPaymentAccounts,
        pendingCheckoutSessionId: notes.pendingCheckoutSessionId,
        atrDeterminationCompleted: notes.atrDeterminationCompleted,
        atrDetermination: notes.atrDetermination,
      })
      .from(notes)
      .where(and(eq(notes.id, note.id), eq(notes.organizationId, org), liveNote())),
  ]);
  const [row] = onNote;
  const left = [
    paid && "payments on it",
    wrote && "messages on it",
    (bank || row?.autoPayEnabled || row?.paymentAccountId || row?.fallbackPaymentAccounts?.length) && "a bank account or card saved for it",
    row?.pendingCheckoutSessionId && "a card payment started on it",
    (row?.atrDeterminationCompleted || row?.atrDetermination) && "their ability to repay recorded on it",
    signedIn && "the borrower portal open now",
  ].filter((reason): reason is string => typeof reason === "string");
  if (left.length === 0) return null;
  const list = left.length === 1 ? left[0] : `${left.slice(0, -1).join(", ")} and ${left[left.length - 1]}`;
  return next !== null
    ? `The borrower on this note can't be changed: they have ${list}. What belongs to one person would pass to the other. If the loan has a new borrower, make a new note for them.`
    : `The borrower can't be taken off this note: they have ${list}.`;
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
