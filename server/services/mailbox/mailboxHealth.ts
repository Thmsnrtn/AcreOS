/**
 * Mailbox connection health, written where the failure is SEEN.
 *
 * `connected_mailboxes.status` is "connected" | "error" | "revoked", and
 * support reads it (`readConnectedAccountHealth`: anything but "connected" is
 * "needs_reconnect", with the place to fix it). Until 2026-12-20 nothing ever
 * wrote "error": a mailbox whose Clerk link was gone, or whose provider
 * refused the token, stayed "connected" forever, so support told the customer
 * it was fine.
 *
 * The routes that act through a mailbox now record what they saw:
 *  - no token from Clerk (MailboxNotConnectedError), or the provider refusing
 *    the request (401/403) -> "error", with a fixed, non-secret reason;
 *  - any other provider failure (5xx, a timeout, an unknown send outcome) is
 *    transient and changes nothing;
 *  - the next successful read or send on an "error" row sets it back to
 *    "connected" and clears the reason.
 *
 * The write is scoped to the org, the row and a non-revoked row, and it never
 * throws: a failed health write is logged and the customer's request answers
 * exactly as it would have.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db";
import { connectedMailboxes } from "@shared/schema";
import { logger } from "../../utils/logger";
import { MailboxApiError, MailboxNotConnectedError } from "./mailboxClient";

/** The reason stored for a provider refusal. Fixed text: the upstream body is never stored. */
const MAILBOX_REFUSED_REASON = "Your mail provider rejected the request — reconnect the mailbox and try again.";

export type MailboxHealth = { status: "connected" } | { status: "error"; lastError: string };

/** What an error from the mailbox client says about the CONNECTION, or null when it says nothing (transient). */
export function mailboxHealthFromError(err: unknown): MailboxHealth | null {
  if (err instanceof MailboxNotConnectedError) return { status: "error", lastError: err.message };
  if (err instanceof MailboxApiError && (err.status === 401 || err.status === 403)) {
    return { status: "error", lastError: MAILBOX_REFUSED_REASON };
  }
  return null;
}

/** Record a mailbox's health on its own row. Never throws. */
export async function recordMailboxHealth(organizationId: number, mailboxId: number, health: MailboxHealth): Promise<void> {
  const thisRow = and(
    eq(connectedMailboxes.id, mailboxId),
    eq(connectedMailboxes.organizationId, organizationId),
    isNull(connectedMailboxes.revokedAt),
  );
  try {
    if (health.status === "error") {
      await db.update(connectedMailboxes).set({ status: "error", lastError: health.lastError }).where(thisRow);
    } else {
      await db.update(connectedMailboxes).set({ status: "connected", lastError: null }).where(thisRow);
    }
  } catch (err) {
    logger.warn("[mailbox] could not record mailbox health", {
      metadata: { organizationId, mailboxId, status: health.status, error: err instanceof Error ? err.message : String(err) },
    });
  }
}
