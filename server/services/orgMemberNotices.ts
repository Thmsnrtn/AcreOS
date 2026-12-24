/**
 * One in-app notification row per ACTIVE member of an org whose own preferences
 * allow it. The bell, the unread count and the live push all read
 * `notifications` by the signed-in user's id, so a row addressed to anyone else
 * reaches nobody.
 *
 * Used by the notices in notificationDispatcher.ts (Pax asks, team notices), the
 * borrower notices and the workflow engine's Send Notification step. Never throws: the counts say what happened and the caller decides.
 *
 * A member limited to their own assigned leads is told about those leads only
 * (founder ruling 2026-12-22). `about` is required so a caller cannot leave the
 * question unasked; `members` comes back already narrowed, so another channel
 * built on it keeps the same rule.
 */
import { inArray } from "drizzle-orm";
import { users } from "@shared/models/auth";
import { logger } from "../utils/logger";
import type { InsertNotification } from "@shared/schema";
import type { NoticeSubject } from "./noticeLeadScope";

type MemberNotice = Omit<InsertNotification, "organizationId" | "userId">;

interface OrgMemberNoticeResult {
  /** Rows written. */
  inApp: number;
  /** Active members whose own preferences refuse this notice. */
  skipped: number;
  /** Active members left out because it is about a lead not assigned to them. */
  withheld: number;
  /** Attempts that errored, including a member list that could not be read. */
  failed: number;
  /** False when the member list could not be read. */
  membersRead: boolean;
  /** The active members who may be told, for a caller with another channel to try. */
  members: Array<{ userId: string; email: string | null; limited: boolean }>;
}

/**
 * An account owner's team row is written at sign-up without an email address, so
 * an email switch did nothing for the one person every account has. The address
 * they sign in with is used instead. A failed read leaves them without one.
 */
async function fillLoginEmails(members: OrgMemberNoticeResult["members"]): Promise<void> {
  const without = members.filter((m) => !m.email);
  if (without.length === 0) return;
  try {
    const { db } = await import("../db");
    const rows = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.id, without.map((m) => m.userId)));
    const byId = new Map(rows.map((r) => [r.id, r.email]));
    for (const m of without) m.email = byId.get(m.userId) ?? null;
  } catch (err) {
    logger.warn("[org-member-notices] could not read sign-in addresses; those members get no email", err instanceof Error ? err : undefined);
  }
}

export async function notifyActiveMembersInApp(
  orgId: number,
  /** NOTIFICATION_SCHEMA event id: the per-user preference that governs it. */
  preferenceId: string,
  /** The record the notice is about: decides which limited members may be told. */
  about: NoticeSubject,
  /** A function when a member limited to their own leads must read something else. */
  notice: MemberNotice | ((member: { limited: boolean }) => MemberNotice),
): Promise<OrgMemberNoticeResult> {
  const result: OrgMemberNoticeResult = { inApp: 0, skipped: 0, withheld: 0, failed: 0, membersRead: false, members: [] };
  // Lazy: both open the db module, and the dispatcher is imported at boot by
  // modules that must stay off the db graph.
  const { storage } = await import("../storage");
  const { notificationPrefsService } = await import("./notificationPreferences");
  const { isLimitedMember, membersWhoMayBeTold } = await import("./noticeLeadScope");

  try {
    const active = (await storage.getTeamMembers(orgId)).filter((m) => m.isActive && m.userId);
    const { told, withheld } = await membersWhoMayBeTold(orgId, active, about);
    result.members = told.map((m) => ({
      userId: m.userId,
      email: m.email ?? null,
      limited: isLimitedMember(m),
    }));
    result.withheld = withheld;
    result.membersRead = true;
    await fillLoginEmails(result.members);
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
      await storage.createNotification({ ...(typeof notice === "function" ? notice(member) : notice), organizationId: orgId, userId: member.userId });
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
