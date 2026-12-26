/**
 * A live message to the whole organization that is ABOUT something.
 *
 * `wsServer.broadcastToOrg` reaches every open socket of the organization. A
 * message that says anything about a record goes through here instead, so a
 * member limited to their own assigned leads is skipped when it concerns
 * someone else's (services/noticeLeadScope.ts decides). A bare "something
 * changed, read it again" needs no subject and may use the socket directly;
 * orgWideSendsAreClassed.test.ts reads every org-wide send and holds each to
 * one of the two.
 */
import { wsServer } from "../websocket";
import { logger } from "../utils/logger";
import type { NoticeSubject } from "./noticeLeadScope";

/** Never throws. False when nothing was sent, because the member list could not be read. */
export async function broadcastToOrgAbout(
  orgId: number,
  about: NoticeSubject,
  type: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  try {
    // Lazy: this module is imported at boot by code that must stay off the db graph.
    const { usersToSkip } = await import("./noticeLeadScope");
    const skip = await usersToSkip(orgId, about);
    if (skip.size === 0) wsServer.broadcastToOrg(orgId, type, payload);
    else wsServer.broadcastToOrg(orgId, type, payload, (userId) => !skip.has(userId));
    return true;
  } catch (err) {
    logger.warn(`[org-broadcast] ${type} was not sent to org ${orgId}`, err instanceof Error ? err : undefined);
    return false;
  }
}
