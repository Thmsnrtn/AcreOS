import { storage } from "../storage";

/**
 * The number a "who did this" column holds: the person's id on this
 * organization's team. An account's id is a UUID and is never turned into a
 * number: that is no number at all, which the database refuses, or the digits
 * it happens to start with, which is somebody else.
 * Null when the person is not on the team.
 */
export async function teamMemberIdOf(organizationId: number, userId: string | null | undefined): Promise<number | null> {
  if (!userId) return null;
  return (await storage.getTeamMember(organizationId, userId))?.id ?? null;
}
