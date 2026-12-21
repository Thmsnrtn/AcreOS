/**
 * DEFECT-0265 (1): the organization's owner always holds an ACTIVE `owner`
 * team_members row.
 *
 * `requireRole` (server/middleware/roleGuard.ts) authorizes from an active
 * team_members row only, deliberately: an off-boarded member's inactive row
 * must not keep its access. The flip side is that an owner with no active row
 * is refused on every role-gated route of their own organization. Signup
 * writes the row (getOrCreateOrg), but the recovery console's ownership
 * transfer moved `organizations.owner_id` and wrote no row, so a transferred
 * owner could not act as owner.
 *
 * The cure keeps the guard strict and gives the owner the row instead. This is
 * the ONE writer of "this user is the org's owner" in team_members; every
 * path that sets `organizations.owner_id` calls it in the same transaction.
 * Existing data is brought in line by migration 0329.
 */
import { and, eq } from "drizzle-orm";
import { teamMembers } from "@shared/schema";
import type { PrimaryDb } from "../db";
import { clock } from "../utils/clock";

export type OwnerRowOutcome = "inserted" | "promoted" | "unchanged";

export async function ensureActiveOwnerRow(
  tx: PrimaryDb,
  args: { organizationId: number; userId: string; displayName?: string | null; email?: string | null },
): Promise<OwnerRowOutcome> {
  const rows = await tx
    .select({ id: teamMembers.id, role: teamMembers.role, isActive: teamMembers.isActive })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, args.organizationId), eq(teamMembers.userId, args.userId)));

  if (rows.length === 0) {
    await tx.insert(teamMembers).values({
      organizationId: args.organizationId,
      userId: args.userId,
      displayName: args.displayName ?? null,
      email: args.email ?? null,
      role: "owner",
      isActive: true,
      joinedAt: clock.now(),
    });
    return "inserted";
  }

  if (rows.every((r) => r.role === "owner" && r.isActive)) return "unchanged";

  // The user already has a row (an admin made owner, or a deactivated member
  // the founder deliberately made owner): the ownership decision is the
  // authority, so the row becomes an active owner row.
  await tx
    .update(teamMembers)
    .set({ role: "owner", isActive: true })
    .where(and(eq(teamMembers.organizationId, args.organizationId), eq(teamMembers.userId, args.userId)));
  return "promoted";
}
