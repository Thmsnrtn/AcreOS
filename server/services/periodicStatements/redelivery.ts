/**
 * Borrower statements whose email has not gone out: try again once a day, and
 * tell the lender, once, about each one that will not.
 *
 * Only a loan's LATEST statement is looked at, and only while it is recent
 * (RESEND_WITHIN_DAYS) and the loan is still open. What happens next depends on
 * why it did not go out:
 *   - a passing failure is tried again, MAX_TRIES times in all;
 *   - a lender with no email connected: it waits, and goes out once they can send;
 *   - no address for the borrower: it goes out once they have one;
 *   - an address that refused it: tried again only after the borrower's record
 *     has been changed;
 *   - a send nobody can confirm or rule out: never again. The borrower could
 *     get it twice.
 *
 * delivery.ts does the sending, and every attempt for one statement shares one
 * idempotency key, so this cannot send what has already gone.
 */
import { and, desc, eq, inArray, isNull, ne, notInArray } from "drizzle-orm";
import { acquiredNotes, leads, notes, systemAlerts } from "@shared/schema";
import { DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY, periodicStatements } from "@shared/schema/reg-z";
import { ENDED_NOTE_STATUSES } from "@shared/notes/acquiredNoteStatus";
import { db } from "../../db";
import { liveNote } from "../../storage/liveNotes";
import { openNote } from "../../storage/openNotes";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { withOutwardAction } from "../actions/outwardAction";
import { counterpartyEmailIdentityStatus } from "../emailService";
import { realNote } from "../onboarding/sampleFilters";
import { tellTeamStatementsNotSent, type StatementNotSent } from "../teamNotices";
import { RESEND_WITHIN_DAYS, cycleMonthYear, notifyStatementGenerated, statementSendOnRecord } from "./delivery";

/** About one try a day, counting the first. */
const MAX_TRIES = 5;
/** A statement made this recently may still be with the monthly run. */
const SETTLE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type Statement = typeof periodicStatements.$inferSelect;
interface Unsent {
  statement: Statement;
  /** When anyone last changed the borrower's record. */
  borrowerChangedAt: Date | null;
}

const loanKey = (loanType: string, loanId: string) => `${loanType}:${loanId}`;

/** Each open loan's latest statement, where it is recent and not known to have gone out. */
async function unsentStatements(orgId: number, now: Date): Promise<Unsent[]> {
  const latest = await db
    .selectDistinctOn([periodicStatements.loanType, periodicStatements.loanId])
    .from(periodicStatements)
    .where(eq(periodicStatements.organizationId, orgId))
    .orderBy(periodicStatements.loanType, periodicStatements.loanId, desc(periodicStatements.cycleStart));
  const age = (s: Statement) => now.getTime() - s.generatedAt.getTime();
  const unsent = latest.filter(
    (s) => !["sent", "delivered"].includes(s.deliveryStatus) && age(s) >= SETTLE_MS && age(s) <= RESEND_WITHIN_DAYS * DAY_MS,
  );
  const written = unsent.filter((s) => s.loanType === "note").map((s) => Number(s.loanId)).filter(Number.isInteger);
  const bought = unsent.filter((s) => s.loanType === "acquired_note").map((s) => s.loanId);

  // Deleting a borrower is not a correction to their address.
  const borrowerChanged = new Map<string, Date | null>();
  if (written.length > 0) {
    const rows = await db
      .select({ id: notes.id, changedAt: leads.updatedAt })
      .from(notes)
      .leftJoin(leads, and(eq(leads.id, notes.borrowerId), eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .where(and(eq(notes.organizationId, orgId), inArray(notes.id, written), openNote(), liveNote(), realNote()));
    for (const r of rows) borrowerChanged.set(loanKey("note", String(r.id)), r.changedAt);
  }
  if (bought.length > 0) {
    const rows = await db
      .select({ id: acquiredNotes.id, changedAt: leads.updatedAt })
      .from(acquiredNotes)
      .leftJoin(leads, and(eq(leads.id, acquiredNotes.borrowerId), eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .where(
        and(eq(acquiredNotes.organizationId, orgId), inArray(acquiredNotes.id, bought), notInArray(acquiredNotes.status, [...ENDED_NOTE_STATUSES])),
      );
    for (const r of rows) borrowerChanged.set(loanKey("acquired_note", r.id), r.changedAt);
  }
  return unsent.flatMap((statement) => {
    const changedAt = borrowerChanged.get(loanKey(statement.loanType, statement.loanId));
    return changedAt === undefined ? [] : [{ statement, borrowerChangedAt: changedAt }];
  });
}

/** Whether another try could turn out differently. */
async function worthAnotherTry({ statement, borrowerChangedAt }: Unsent, orgCanSend: () => Promise<boolean>): Promise<boolean> {
  switch (statement.deliveryStatus) {
    case "pending":
    case "suppressed":
      return true;
    case "failed":
    case "bounced": {
      const tried = await statementSendOnRecord(statement);
      if (!tried) return statement.deliveryStatus === "failed";
      if (tried.attempts >= MAX_TRIES) return false;
      return statement.deliveryStatus === "failed" || (!!borrowerChangedAt && borrowerChangedAt > (tried.completedAt ?? tried.claimedAt));
    }
    case DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY: {
      if (!(await orgCanSend())) return false;
      const reopened = await db
        .update(periodicStatements)
        .set({ deliveryStatus: "pending", deliveryError: null })
        .where(
          and(
            eq(periodicStatements.id, statement.id),
            eq(periodicStatements.organizationId, statement.organizationId),
            eq(periodicStatements.deliveryStatus, DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY),
          ),
        )
        .returning({ id: periodicStatements.id });
      if (reopened.length === 0) return false;
      // The lender's "no email connected" alert is no longer true.
      await db
        .update(systemAlerts)
        .set({ status: "resolved", resolvedAt: clock.now() })
        .where(
          and(
            eq(systemAlerts.organizationId, statement.organizationId),
            eq(systemAlerts.type, "periodic_statement_blocked_no_org_identity"),
            ne(systemAlerts.status, "resolved"),
          ),
        );
      return true;
    }
    default:
      return false;
  }
}

/** Why a statement is not going out as things stand, or null while it may still. */
async function notSentBecause(statement: Statement): Promise<StatementNotSent["reason"] | null> {
  switch (statement.deliveryStatus) {
    case DELIVERY_STATUS_BLOCKED_NO_ORG_IDENTITY:
      return "no_email_connected";
    case "suppressed":
      return "no_address";
    case "bounced":
      return "address_refused";
    case "outcome_unknown":
      return "unconfirmed";
    case "failed":
      return ((await statementSendOnRecord(statement))?.attempts ?? 0) >= MAX_TRIES ? "gave_up" : null;
    default:
      return null;
  }
}

/** True the first time it is asked about this key, and never again. */
async function firstTold(orgId: number, key: string): Promise<boolean> {
  return withOutwardAction<boolean>(
    { organizationId: orgId, actionKind: "notice.statement_not_sent", idempotencyKey: key, payload: {} },
    async () => ({ status: "succeeded", externalId: key, result: true }),
    () => false,
  );
}

/** One lender's daily run. Returns how many statements could not be tried because something broke. */
export async function redeliverStatements(orgId: number, now: Date = clock.now()): Promise<number> {
  let canSend: Promise<boolean> | null = null;
  const orgCanSend = () => (canSend ??= counterpartyEmailIdentityStatus(orgId).then((s) => s.canSend));
  let broke = 0;
  const notSent: StatementNotSent[] = [];
  for (const unsent of await unsentStatements(orgId, now)) {
    const { id, loanType, loanId, cycleStart } = unsent.statement;
    try {
      if (await worthAnotherTry(unsent, orgCanSend)) await notifyStatementGenerated(id);
      const [after] = await db
        .select()
        .from(periodicStatements)
        .where(and(eq(periodicStatements.id, id), eq(periodicStatements.organizationId, orgId)));
      const reason = after ? await notSentBecause(after) : null;
      if (!reason) continue;
      // A borrower with no address is the same news every month, so it is told once for the loan.
      if (!(await firstTold(orgId, reason === "no_address" ? `no_address:${loanKey(loanType, loanId)}` : `${id}:${reason}`))) continue;
      notSent.push({ noteId: loanType === "note" ? Number(loanId) : loanId, statementId: id, month: cycleMonthYear(cycleStart), reason });
    } catch (err) {
      broke += 1;
      logger.error("[periodicStatements/redelivery] could not finish a statement", err instanceof Error ? err : undefined, {
        metadata: { organizationId: orgId, statementId: id },
      });
    }
  }
  if (notSent.length > 0) await tellTeamStatementsNotSent(orgId, notSent, MAX_TRIES);
  return broke;
}
