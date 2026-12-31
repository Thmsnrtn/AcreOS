/**
 * The team roles a person can hold: the ONE list. The invite form, the role box
 * on Settings → Organization and the server's checks all read it, so a role
 * cannot be offered that the server treats as something else.
 *
 * What a role may do is decided in server/utils/permissions.ts. `can` says it in
 * one plain line, and `teamRolesAreReal.test.ts` holds each line to that table.
 */
export type TeamRole = "owner" | "admin" | "member" | "va" | "viewer";

export const TEAM_ROLES: ReadonlyArray<{ value: TeamRole; label: string; can: string }> = [
  { value: "owner", label: "Owner", can: "Can do everything, including billing and deleting the organization." },
  { value: "admin", label: "Admin", can: "Runs the team, settings, campaigns, imports and exports. No billing." },
  { value: "member", label: "Member", can: "Adds and edits records. Can't delete them, send campaigns, import or export." },
  { value: "va", label: "VA", can: "Same as a Member, but sees only the leads assigned to them." },
  { value: "viewer", label: "Viewer", can: "Looks but can't change anything. Sees only the leads assigned to them." },
];

/** Ownership is handed over by the owner in the role box, never by an invitation. */
export const INVITABLE_ROLES = ["admin", "member", "va", "viewer"] as const satisfies readonly TeamRole[];

/** Offered until 2026-12-31, and never different from a Member. People saved with one keep working as a Member. */
export const RETIRED_MEMBER_LABELS: ReadonlySet<string> = new Set(["acquisitions", "marketing", "finance"]);

/** The role a saved value really is: a retired label, or a word this list does not know, reads as a Member. */
export function toTeamRole(saved: string): TeamRole {
  return TEAM_ROLES.find((r) => r.value === saved)?.value ?? "member";
}

const roleOf = (saved: string) => TEAM_ROLES.find((r) => r.value === toTeamRole(saved))!;
export const teamRoleLabel = (saved: string): string => roleOf(saved).label;
/** One plain line on what the role can do. */
export const teamRoleCan = (saved: string): string => roleOf(saved).can;
