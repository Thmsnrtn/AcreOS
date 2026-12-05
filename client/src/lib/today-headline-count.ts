/**
 * The number in Today's headline ("4 decisions need your attention today").
 *
 * It is the length of the decision list on screen — so when that list is not
 * on screen at all (a brand-new workspace shows the first-steps card instead,
 * and a failed load shows the error state), the headline has nothing to count
 * and must say zero. Before this rule the headline fell back to the number of
 * items the server sent whenever the list had not reported, which on an empty
 * workspace was forever: "4 decisions need your attention" above a page with
 * no decisions on it, and a "Review 4 decisions" button that scrolled nowhere
 * (staging walk, 2026-12-05).
 */
export function headlineDecisionCount(input: {
  /** Is the decision list rendered on this page right now? */
  queueShown: boolean;
  /** What the list last reported it is showing; null until it has mounted. */
  reported: number | null;
  /** Items handed to the list — used only for the first paint while it mounts. */
  seeded: number;
}): number {
  if (!input.queueShown) return 0;
  return input.reported ?? input.seeded;
}
