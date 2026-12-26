import { useTeamMembers } from "@/hooks/use-organization";

/**
 * Turns the user id on an activity row into the teammate's name. Null when
 * there is no name to show (someone who has left, or the list has not loaded),
 * so the caller leaves the "by ..." out instead of printing the id.
 */
export function useMemberName(): (userId: string | null | undefined) => string | null {
  const { data: members } = useTeamMembers();
  return (userId) => {
    const member = userId ? members?.find((m) => m.userId === userId) : undefined;
    return member?.displayName?.trim() || member?.email || null;
  };
}
