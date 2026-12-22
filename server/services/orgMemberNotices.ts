/**
 * One in-app notification row per ACTIVE member of an org whose own preferences
 * allow it. The bell, the unread count and the live push all read
 * `notifications` by the signed-in user's id, so a row addressed to anyone else
 * reaches nobody.
 *
 * Used by the Pax ask dispatcher and the workflow engine's Send Notification
 * step. Never throws: the counts say what happened and the caller decides.
 */
import { logger } from "../utils/logger";
import type { InsertNotification } from "@shared/schema";

interface OrgMemberNoticeResult {
  /** Rows written. */
  inApp: number;
  /** Active members whose own preferences refuse this notice. */
  skipped: number;
  /** Attempts that errored, including a member list that could not be read. */
  failed: number;
  /** The active members, for a caller with another channel to try. */
  members: Array<{ userId: string; email: string | null }>;
}

export async function notifyActiveMembersInApp(
  orgId: number,
  /** NOTIFICATION_SCHEMA event id: the per-user preference that governs it. */
  preferenceId: string,
  notice: Omit<InsertNotification, "organizationId" | "userId">,
): Promise<OrgMemberNoticeResult> {
  const result: OrgMemberNoticeResult = { inApp: 0, skipped: 0, failed: 0, members: [] };
  // Lazy: both open the db module, and the dispatcher is imported at boot by
  // modules that must stay off the db graph.
  const { storage } = await import("../storage");
  const { notificationPrefsService } = await import("./notificationPreferences");

  try {
    result.members = (await storage.getTeamMembers(orgId))
      .filter((m) => m.isActive && m.userId)
      .map((m) => ({ userId: m.userId, email: m.email ?? null }));
  } catch (err) {
    logger.error(
      `[org-member-notices] could not list org ${orgId} members for ${preferenceId} — no rows written`,
      err instanceof Error ? err : undefined,
    );
    result.failed++;
    return result;
  }

  for (const member of result.members) {
    try {
      if (!(await notificationPrefsService.shouldNotify(member.userId, orgId, preferenceId, "inApp"))) {
        result.skipped++;
        continue;
      }
      await storage.createNotification({ ...notice, organizationId: orgId, userId: member.userId });
      result.inApp++;
    } catch (err) {
      result.failed++;
      logger.error(
        `[org-member-notices] in-app row for ${preferenceId} failed for user ${member.userId}`,
        err instanceof Error ? err : undefined,
      );
    }
  }
  return result;
}
