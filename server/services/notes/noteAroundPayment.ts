/**
 * What a note's status and due date were before a hand-recorded payment, and
 * what the payment left them as. POST /api/payments keeps both in the
 * payment's audit entry; the note itself holds only its present state, and a
 * payment can move a defaulted note to paid off.
 *
 * Null when the entry is missing or was written before these were kept.
 */
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { auditLog } from "@shared/schema";
import { db } from "../../db";
import type { NoteAroundPayment } from "../borrower/portalPaymentPosting";

const dateOrNull = z.string().datetime().nullable().transform((v) => (v === null ? null : new Date(v)));
const recorded = z.object({
  before: z.object({ noteStatus: z.string(), nextPaymentDate: dateOrNull }),
  after: z.object({ noteStatus: z.string(), nextPaymentDate: dateOrNull, scheduleRowsMarked: z.number().int().nonnegative() }),
});

export async function noteAroundPayment(organizationId: number, paymentId: number): Promise<NoteAroundPayment | null> {
  const [entry] = await db
    .select({ changes: auditLog.changes })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.organizationId, organizationId),
        eq(auditLog.entityType, "payment"),
        eq(auditLog.entityId, paymentId),
        eq(auditLog.action, "create"),
      ),
    )
    .orderBy(asc(auditLog.id))
    .limit(1);
  const parsed = recorded.safeParse(entry?.changes);
  if (!parsed.success) return null;
  const { before, after } = parsed.data;
  return {
    statusBefore: before.noteStatus,
    nextPaymentDateBefore: before.nextPaymentDate,
    statusAfter: after.noteStatus,
    nextPaymentDateAfter: after.nextPaymentDate,
    scheduleRowsMarked: after.scheduleRowsMarked,
  };
}
