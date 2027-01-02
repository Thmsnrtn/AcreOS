import type { TeamMemberView } from "@shared/accountViews";

/** A teammate in a list. Someone who was removed is still named, and marked. */
export function teamMemberLabel(member: Pick<TeamMemberView, "id" | "displayName" | "email" | "isActive">): string {
  const name = member.displayName || member.email || `Member #${member.id}`;
  return member.isActive ? name : `${name} (removed)`;
}

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What a teammate still holds, said before they are removed. */
export function openWorkSentence({ data, isError }: { data?: { openLeads: number; openTasks: number }; isError: boolean }): string {
  if (isError) return "We couldn't count the leads and tasks they still hold.";
  if (!data) return "Counting the leads and tasks they still hold…";
  const { openLeads, openTasks } = data;
  if (openLeads + openTasks === 0) return "No open leads or tasks are assigned to them.";
  return `They still hold ${counted(openLeads, "open lead")} and ${counted(openTasks, "open task")}. These stay with them until you move them.`;
}
