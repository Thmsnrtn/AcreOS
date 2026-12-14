/**
 * Card checkout ⇄ ACH autopay — the two rails must never pay one installment
 * twice (DEFECT-0265).
 *
 * A borrower can pay a serviced note two ways: a card Checkout session on the
 * lender's own connected account, or an ACH autopay debit against a stored
 * mandate. Each is correct alone. Together they can both pay the same
 * installment, and because the money moves on the lender's account (founder
 * ruling 2026-07-29) AcreOS has no balance to net one against the other: the
 * borrower is charged twice and the lender has to refund by hand.
 *
 * H6 shut one order: a card checkout is refused while a debit is in flight.
 * This module holds the pieces that shut the other order and the race between
 * them:
 *
 *  - `checkoutSessionStateOn` asks the processor whether the session the note
 *    names is still payable, so autopay can wait for it instead of debiting
 *    on top of it (`achAutopay.submitDebitForNote`);
 *  - `achDebitInFlightForNote` is the one query both checkout routes use for
 *    the H6 check, before creating a session AND again after naming it on the
 *    note — the second read is what closes the race, because autopay re-reads
 *    the note after claiming its attempt, so whichever side writes second sees
 *    the other;
 *  - `expireCheckoutSessionQuietly` withdraws a session that lost that race,
 *    or that a newer session replaced on the note's one-slot
 *    `pendingCheckoutSessionId` (an older open session the note no longer
 *    names is invisible to autopay, so it must not stay payable);
 *  - `swapCardCheckoutSlot` writes the slot and returns what it replaced in
 *    one locked statement, so two "Pay" clicks racing each other each learn
 *    the session they actually displaced. Two reads of the note taken before
 *    either write would both name the same old session, and the earlier of
 *    the two new sessions would stay payable without the note naming it.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { achDebitAttempts, notes } from "@shared/schema";
import { clock } from "../../utils/clock";
import { ACH_IN_FLIGHT_STATUSES } from "../notes/servicedLateFees";
import { logger } from "../../utils/logger";

/** What a note's pending card Checkout session means for an autopay debit. */
export type CardCheckoutState =
  /** The borrower can still pay it. */
  | "open"
  /** Paid (or an async payment is still clearing); the posting may not have run yet. */
  | "complete"
  /** Expired — Stripe will not take payment on it. */
  | "expired"
  /** No such session on the account(s) asked. */
  | "absent";

/**
 * Stripe's `checkout.session.status`. Anything unrecognised reads as "open":
 * a status this code does not know is not evidence the borrower cannot pay.
 */
function cardCheckoutStateOf(status: string | null | undefined): CardCheckoutState {
  if (status === "expired") return "expired";
  if (status === "complete") return "complete";
  return "open";
}

/** The slice of a Stripe client this module calls. Structurally typed for tests. */
export interface CheckoutSessionsClient {
  checkout: {
    sessions: {
      retrieve(
        id: string,
        params: undefined,
        options: { stripeAccount: string },
      ): Promise<{ status?: string | null }>;
      expire(
        id: string,
        params: undefined,
        options: { stripeAccount: string },
      ): Promise<unknown>;
    };
  };
}

function isResourceMissing(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; statusCode?: unknown };
  return e.code === "resource_missing" || e.statusCode === 404;
}

/**
 * The session's state, looked up on each connected account in turn (the
 * org's current account first, then the one the ACH mandate was set up on, in
 * case the lender reconnected). A session found nowhere is "absent". Any
 * other processor error THROWS — the caller must not read "could not ask" as
 * "not payable".
 */
export async function checkoutSessionStateOn(
  stripe: CheckoutSessionsClient,
  sessionId: string,
  accountIds: ReadonlyArray<string | null | undefined>,
): Promise<CardCheckoutState> {
  const asked = new Set<string>();
  for (const accountId of accountIds) {
    if (!accountId || asked.has(accountId)) continue;
    asked.add(accountId);
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId, undefined, { stripeAccount: accountId });
      return cardCheckoutStateOf(session.status);
    } catch (err) {
      if (isResourceMissing(err)) continue;
      throw err;
    }
  }
  return "absent";
}

/**
 * Withdraw a session so it can no longer be paid. Best effort: a session that
 * is already complete or expired refuses, and that is the outcome wanted. A
 * failure is logged, never thrown — the caller has already decided its answer.
 */
async function expireCheckoutSessionQuietly(
  stripe: CheckoutSessionsClient,
  sessionId: string,
  accountId: string,
  context: { noteId: number; reason: "ach_debit_in_flight" | "replaced_by_newer_session" },
): Promise<boolean> {
  try {
    await stripe.checkout.sessions.expire(sessionId, undefined, { stripeAccount: accountId });
    return true;
  } catch (err) {
    logger.warn("[cardCheckoutGuard] could not expire a borrower checkout session", {
      noteId: context.noteId,
      reason: context.reason,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** True while an ACH autopay debit for this note is claimed, submitted or processing. */
export async function achDebitInFlightForNote(organizationId: number, noteId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: achDebitAttempts.id })
    .from(achDebitAttempts)
    .where(
      and(
        eq(achDebitAttempts.organizationId, organizationId),
        eq(achDebitAttempts.noteId, noteId),
        inArray(achDebitAttempts.status, ACH_IN_FLIGHT_STATUSES),
      ),
    )
    .limit(1);
  return row != null;
}

/** Anything that can run a statement: the pool, or a transaction. */
type SlotExecutor = Pick<typeof db, "execute">;

/**
 * Put `sessionId` in the note's `pendingCheckoutSessionId` and return the
 * session it replaced (null when the slot was empty, or when no such note
 * exists in this org), in ONE statement.
 *
 * The note row is locked (`FOR UPDATE`) inside the statement, so a second
 * writer waits for the first to commit and then reads the first's session
 * as the one it replaced. Without the lock, both statements read the slot
 * as it was before either ran.
 */
export async function swapCardCheckoutSlot(
  noteId: number,
  organizationId: number,
  sessionId: string,
  executor: SlotExecutor = db,
): Promise<string | null> {
  const result = await executor.execute(sql`
    WITH previous AS (
      SELECT ${notes.id} AS id, ${notes.pendingCheckoutSessionId} AS replaced
      FROM ${notes}
      WHERE ${notes.id} = ${noteId} AND ${notes.organizationId} = ${organizationId}
      FOR UPDATE
    )
    UPDATE ${notes}
    SET pending_checkout_session_id = ${sessionId}, updated_at = ${clock.now()}
    FROM previous
    WHERE ${notes.id} = previous.id AND ${notes.organizationId} = ${organizationId}
    RETURNING previous.replaced AS replaced
  `);
  const rows = (result as unknown as { rows?: Array<{ replaced: string | null }> }).rows ?? [];
  return rows[0]?.replaced ?? null;
}

interface NameCardCheckoutDeps {
  /**
   * Write the note's `pendingCheckoutSessionId` (org-scoped) and return the
   * session it replaced, read atomically with the write (`swapCardCheckoutSlot`).
   */
  writeSlot(noteId: number, organizationId: number, sessionId: string): Promise<string | null>;
  achDebitInFlight(organizationId: number, noteId: number): Promise<boolean>;
}

/**
 * Name a freshly created card Checkout session on its note, then settle the
 * two races that writing it can lose.
 *
 * 1. An autopay debit claimed since the route's first H6 check. The slot is
 *    written FIRST and the attempts are read SECOND; autopay claims first and
 *    reads the slot second (`submitDebitForNote`). Whichever writes second
 *    sees the other's write, so at least one rail stands down. Here that
 *    means the new session is expired and the caller answers 409.
 * 2. An older session the slot named. Overwriting the slot hides it from
 *    autopay's wait while it stays payable for up to a day, and it is a
 *    second card payment for the same installment. It is expired. Which
 *    session that is comes from the write itself, never from the note the
 *    route read earlier: a concurrent click may have replaced it since.
 */
export async function nameCardCheckoutOnNote(
  stripe: CheckoutSessionsClient,
  note: { id: number; organizationId: number },
  sessionId: string,
  accountId: string,
  deps: NameCardCheckoutDeps,
): Promise<"named" | "ach_debit_in_flight"> {
  const replaced = await deps.writeSlot(note.id, note.organizationId, sessionId);

  if (await deps.achDebitInFlight(note.organizationId, note.id)) {
    await expireCheckoutSessionQuietly(stripe, sessionId, accountId, { noteId: note.id, reason: "ach_debit_in_flight" });
    return "ach_debit_in_flight";
  }

  if (replaced && replaced !== sessionId) {
    await expireCheckoutSessionQuietly(stripe, replaced, accountId, { noteId: note.id, reason: "replaced_by_newer_session" });
  }
  return "named";
}
