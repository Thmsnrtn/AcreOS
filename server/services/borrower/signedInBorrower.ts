/**
 * Whether the person who signed in to a loan is still its borrower.
 *
 * A sign-in names a note, and a note can change hands: it can be given a
 * different borrower, or lose the one it had when their lead is erased. A
 * sign-in that only checks the note goes on showing it to someone who has
 * nothing to do with it any more. Signing in compares the email with the
 * borrower's; so does every use of that sign-in afterwards.
 */
import { and, eq, sql } from "drizzle-orm";
import { leads, notes } from "@shared/schema";
import { db } from "../../db";
import { liveNote } from "../../storage/liveNotes";

export async function isStillTheBorrower(session: { noteId: number; email: string; organizationId: number | null }): Promise<boolean> {
  // Sign-ins have named their organization since migration 0081 and last a day.
  if (session.organizationId === null) return false;
  const found = await db
    .select({ id: notes.id })
    .from(notes)
    .innerJoin(leads, and(eq(leads.id, notes.borrowerId), eq(leads.organizationId, notes.organizationId)))
    .where(and(eq(notes.id, session.noteId), eq(notes.organizationId, session.organizationId), liveNote(), sql`lower(${leads.email}) = lower(${session.email})`))
    .limit(1);
  return found.length > 0;
}

/** The statement cookie names the borrower as well as the loan, so it ends when the loan's borrower does. */
export const statementScope = (noteId: number, borrowerId: number): string => `note:${noteId}:borrower:${borrowerId}`;

export function readStatementScope(scope: string | undefined): { noteId: number; borrowerId: number } | null {
  const match = /^note:(\d+):borrower:(\d+)$/.exec(scope ?? "");
  return match ? { noteId: Number(match[1]), borrowerId: Number(match[2]) } : null;
}
