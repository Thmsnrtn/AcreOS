/** What to tell an author whose @mention was not sent to everyone it named. Null when it was. */
export function mentionNotice(
  notNotified: string[] | undefined,
  place: "conversation" | "record",
): { title: string; description: string } | null {
  if (!notNotified || notNotified.length === 0) return null;
  const names = new Intl.ListFormat("en-US").format(notNotified);
  return {
    title: `${names} ${notNotified.length === 1 ? "was" : "were"} not notified`,
    description:
      place === "conversation"
        ? "They are not in this conversation. Your message was sent to everyone who is."
        : "They do not have access to this record. Your comment was posted.",
  };
}
