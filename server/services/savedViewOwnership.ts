/**
 * Who may change or delete a saved view the team can see (founder decision
 * 2026-12-28): the person who made it. A view with no current maker, because
 * none was recorded or they have left the team, is an owner's or admin's to
 * tidy up; otherwise nobody could ever remove it.
 */
import { and, eq } from "drizzle-orm";
import { teamMembers, type SavedView } from "@shared/schema";
import { db } from "../db";
import { isAdminOrAbove } from "../utils/permissions";

export const NOT_YOUR_VIEW = "Only the person who made this view can change or delete it.";

export type SavedViewForViewer = SavedView & { mayChange: boolean };

/** These views, each with whether this person may change or delete it. */
export async function withMayChange(
  org: { id: number; ownerId: string | null },
  viewerId: string,
  views: SavedView[],
): Promise<SavedViewForViewer[]> {
  if (views.every((v) => v.createdBy === viewerId)) return views.map((v) => ({ ...v, mayChange: true }));
  const team = await db
    .select({ userId: teamMembers.userId, role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, org.id), eq(teamMembers.isActive, true)));
  const onTeam = new Set([org.ownerId, ...team.map((m) => m.userId)]);
  const runsTeam = org.ownerId === viewerId || team.some((m) => m.userId === viewerId && isAdminOrAbove(m.role));
  return views.map((v) => ({
    ...v,
    mayChange: v.createdBy === viewerId || (runsTeam && !(v.createdBy && onTeam.has(v.createdBy))),
  }));
}
