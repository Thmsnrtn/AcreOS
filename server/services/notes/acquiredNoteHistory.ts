/**
 * Two facts a bought note's own records answer: the day its interest is
 * settled up to, and the first payment date it had before its terms were
 * modified. Both are read here so the payoff engine, the modification rule and
 * the 1098 batch cannot each keep their own version.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { noteFieldObservations, notePayments } from "@shared/schema";
import { principalAndInterestCents } from "@shared/notes/paymentEscrow";
import type { db } from "../../db";
import { resolvePayoffAccrualStart } from "../notePaymentMath";

/** `source_ref.via` on every history row a modification writes. */
export const MODIFICATION_VIA = "loan modification";

/**
 * The day interest is settled up to: the note's last payment that carried
 * interest and did not bounce, else its paid-through date, else origination.
 * The RULE is `resolvePayoffAccrualStart`; this supplies the row it needs.
 */
export async function acquiredNoteAccrualStart(
  dbOrTx: Pick<typeof db, "select">,
  orgId: number,
  note: { id: string; originationDate: string; paidThroughDate: string | null },
): Promise<Date> {
  const lastInterestRows = await dbOrTx
    .select({
      paymentDate: notePayments.paymentDate,
      interestCents: notePayments.interestCents,
    })
    .from(notePayments)
    .where(
      and(
        eq(notePayments.noteId, note.id),
        eq(notePayments.organizationId, orgId),
        sql`${notePayments.interestCents} > 0`,
        // A payment that bounced settled no interest.
        sql`NOT EXISTS (
          SELECT 1 FROM note_payments bounce
          WHERE bounce.organization_id = ${orgId}
            AND bounce.note_id = ${notePayments.noteId}
            AND bounce.original_payment_id = ${notePayments.id}::text
        )`,
      ),
    )
    .orderBy(desc(notePayments.paymentDate))
    .limit(1);
  return resolvePayoffAccrualStart(lastInterestRows, note.originationDate, note.paidThroughDate);
}

/** A note's schedule before its modifications: what the installments already paid were. */
export interface ScheduleBefore {
  /** The first payment date before a modification moved it; undefined when none did, null when there was none. */
  firstPaymentDate?: string | null;
  /** Installments due up to `through`, paid before the change, were this much in principal and interest. Oldest change first. */
  earlierAmounts: Array<{ through: string; amountCents: number }>;
}

/**
 * The schedule each modified note had before its new terms. A modified note's
 * schedule restarts at the new due date and amount, but the installments it was
 * already paid for did not change, and the 1098 counts those.
 */
export async function schedulesBeforeModification(
  dbOrTx: Pick<typeof db, "select">,
  orgId: number,
  noteIds: string[],
): Promise<Map<string, ScheduleBefore>> {
  const out = new Map<string, ScheduleBefore>();
  if (noteIds.length === 0) return out;
  const rows = await dbOrTx
    .select({
      noteId: noteFieldObservations.noteId,
      field: noteFieldObservations.field,
      sourceRef: noteFieldObservations.sourceRef,
    })
    .from(noteFieldObservations)
    .where(
      and(
        eq(noteFieldObservations.organizationId, orgId),
        inArray(noteFieldObservations.noteId, noteIds),
        inArray(noteFieldObservations.field, ["firstPaymentDate", "paymentAmount"]),
        sql`${noteFieldObservations.sourceRef}->>'via' = ${MODIFICATION_VIA}`,
      ),
    )
    .orderBy(asc(noteFieldObservations.observedAt));
  for (const r of rows) {
    const before: ScheduleBefore = out.get(r.noteId) ?? { earlierAmounts: [] };
    const previous = r.sourceRef.previous;
    if (r.field === "firstPaymentDate" && before.firstPaymentDate === undefined) {
      before.firstPaymentDate = typeof previous === "string" ? previous : null;
    }
    const through = r.sourceRef.paidThroughDate;
    if (r.field === "paymentAmount" && typeof previous === "number" && typeof through === "string") {
      const escrow = r.sourceRef.paymentEscrowCents;
      before.earlierAmounts.push({
        through,
        amountCents: principalAndInterestCents({ paymentAmountCents: previous, paymentEscrowCents: typeof escrow === "number" ? escrow : null }),
      });
    }
    out.set(r.noteId, before);
  }
  return out;
}
