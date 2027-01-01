/**
 * An autopay debit that has been sent to the borrower's bank and hasn't
 * settled or come back is money on its way to one note. Until it lands:
 *   - the note stays (deleted, the money would have no ledger to go on);
 *   - its next payment date stays (moved, the money would pay another month);
 *   - its borrower isn't late.
 * `ACH_IN_FLIGHT_STATUSES` says which attempts those are.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { achDebitAttempts } from "@shared/schema/ach-autopay";
import { db, type PrimaryDb } from "../../db";
import { ACH_IN_FLIGHT_STATUSES } from "./servicedLateFees";

const WHEN_TO_TRY_AGAIN =
  "A bank debit usually takes a few business days. Try again once it shows as a payment, or once we tell you it was returned.";

const WHY = {
  delete_note: `An autopay debit on this note is still clearing, so the note can't be deleted yet: the money would arrive with no note to go on. ${WHEN_TO_TRY_AGAIN}`,
  change_due_date: `An autopay debit on this note is still clearing, so its next payment date can't be changed yet: the money is for the date it has now. ${WHEN_TO_TRY_AGAIN}`,
  clear_records: `An autopay debit on one of your notes is still clearing, so nothing was cleared: the money would arrive with no note to go on. ${WHEN_TO_TRY_AGAIN}`,
} as const;

/** The lender asked for something that has to wait for a debit. The message is written for them. */
export class DebitClearingRefusal extends Error {
  readonly code = "ACH_DEBIT_IN_FLIGHT" as const;
  constructor(asked: keyof typeof WHY) {
    super(WHY[asked]);
    this.name = "DebitClearingRefusal";
  }
}

/** The notes in this organization with a debit still clearing, deleted notes included. */
export async function noteIdsWithDebitClearing(
  organizationId: number,
  noteId?: number,
  executor: Pick<PrimaryDb, "select"> = db,
): Promise<Set<number>> {
  const rows = await executor
    .select({ noteId: achDebitAttempts.noteId })
    .from(achDebitAttempts)
    .where(
      and(
        eq(achDebitAttempts.organizationId, organizationId),
        inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
        ...(noteId === undefined ? [] : [eq(achDebitAttempts.noteId, noteId)]),
      ),
    );
  return new Set(rows.map((row) => row.noteId));
}

/** As a column of a query over `notes`: is a debit on this note still clearing? */
export function debitClearingOnNoteRow(): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ach_debit_attempts a
    where a.note_id = "notes"."id" and a.organization_id = "notes"."organization_id"
      and a.status in (${sql.join(ACH_IN_FLIGHT_STATUSES.map((status) => sql`${status}`), sql`, `)}))`;
}
