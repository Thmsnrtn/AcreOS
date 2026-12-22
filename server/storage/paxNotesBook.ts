/**
 * Pax's notes book, read WHOLE (DEFECT-0171).
 *
 * `get_notes` (chat) and `get_notes_book` (support) took the serviced notes
 * from the capped list (the newest 5000) and resolved each borrower's
 * contact against the capped LEAD list. A borrower is usually one of the
 * org's oldest leads (the seller who became the payer), so past 5000 newer
 * leads every such note answered "no borrower contact on file" although the
 * linked lead held a name, an email and a phone. The book's own count in the
 * coverage statement was the capped list's length too.
 *
 * The notes are read whole and returned newest first, the capped list's
 * order. Borrowers are read by id, with the capped list's own predicate (a
 * live lead in this org), in chunks well inside Postgres's parameter limit.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db";
import { leads, type Lead, type Note } from "@shared/schema";
import { readAllNotes } from "./wholeBookReads";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

const ID_CHUNK = 1000;

export async function servicedNotesForPax(orgId: number): Promise<Note[]> {
  const rows = await readAllNotes(orgId);
  return rows.sort((a, b) => {
    const t = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    return t !== 0 ? t : b.id - a.id;
  });
}

export async function borrowerLeadsById(
  orgId: number,
  ids: Array<number | null | undefined>,
  scope?: AssignedLeadScope,
): Promise<Map<number, Lead>> {
  const wanted = [...new Set(ids.filter((id): id is number => typeof id === "number"))];
  const out = new Map<number, Lead>();
  for (let i = 0; i < wanted.length; i += ID_CHUNK) {
    const rows = await db
      .select()
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), inArray(leads.id, wanted.slice(i, i + ID_CHUNK)), isNull(leads.deletedAt), inLeadScope(scope)));
    for (const l of rows) out.set(l.id, l);
  }
  return out;
}
