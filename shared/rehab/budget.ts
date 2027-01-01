/**
 * What a rehab project is budgeted at. A project can hold two figures: the
 * total typed when it was created, and the amounts on its line items. Once any
 * line is priced the lines are the budget; until then it is the typed total.
 * Every screen, the flip analyzer and Pax read the budget through here.
 *
 * Nothing typed and nothing priced is no budget (null), never $0.
 */
export type RehabBudgetSource = "lines" | "typed";

export type RehabBudget =
  | { cents: number; source: RehabBudgetSource }
  | { cents: null; source: null };

export function rehabBudget(
  /** The sum of the line items' amounts. A line that isn't priced holds 0. */
  pricedLinesCents: number | null | undefined,
  typedCents: number | null | undefined,
): RehabBudget {
  if (pricedLinesCents != null && pricedLinesCents > 0) return { cents: pricedLinesCents, source: "lines" };
  if (typedCents != null) return { cents: typedCents, source: "typed" };
  return { cents: null, source: null };
}

/** Which of the two a shown budget is, as a short note beside the figure. */
export const REHAB_BUDGET_SOURCE_LABEL: Record<RehabBudgetSource, string> = {
  lines: "from your line items",
  typed: "from the total you typed",
};
