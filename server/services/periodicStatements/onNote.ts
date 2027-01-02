/** The latest monthly statements made for one loan, as its lender sees them: what each says and whether it was emailed. */
import { and, desc, eq } from "drizzle-orm";
import { periodicStatements } from "@shared/schema/reg-z";
import { db } from "../../db";

/** Half a year, so the list stays short on the note page. */
const SHOWN = 6;

export const statementsOnNote = (organizationId: number, loanType: "note" | "acquired_note", loanId: string) =>
  db
    .select({
      id: periodicStatements.id,
      cycleStart: periodicStatements.cycleStart,
      dueDate: periodicStatements.dueDate,
      amountDueCents: periodicStatements.amountDueCents,
      deliveryStatus: periodicStatements.deliveryStatus,
      emailedAt: periodicStatements.deliveredAt,
    })
    .from(periodicStatements)
    .where(
      and(
        eq(periodicStatements.organizationId, organizationId),
        eq(periodicStatements.loanType, loanType),
        eq(periodicStatements.loanId, loanId),
      ),
    )
    .orderBy(desc(periodicStatements.cycleStart))
    .limit(SHOWN);
