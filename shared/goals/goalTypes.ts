/**
 * The four things a goal can measure, in the words both goal screens show, and
 * the one check a new goal must pass: the form runs it before sending and the
 * route runs it again. What each type counts is server/services/goalProgress.ts.
 */
import { parseCalendarDate } from "../dates/calendar";

export const GOAL_TYPES = {
  deals_closed: {
    label: "Deals closed (bought and sold)",
    counts: "Counts every deal marked closed, whether you bought, sold or assigned it, on its closing date. One with no closing date counts on the day it was last changed.",
    money: false,
  },
  notes_deployed: {
    label: "Notes deployed",
    counts: "Counts the notes you made that start in these dates. Notes you bought are not counted.",
    money: false,
  },
  revenue_earned: {
    label: "Note payments received ($)",
    counts: "Adds up what borrowers paid on the notes you made, principal included. Sales, rent and notes you bought are not counted.",
    money: true,
  },
  leads_contacted: {
    label: "Leads contacted",
    counts: "Counts each lead once: calls, texts and emails to them, and contacts you mark. Mailed letters and postcards are not counted.",
    money: false,
  },
} as const;

export type GoalType = keyof typeof GOAL_TYPES;

export const isGoalType = (value: unknown): value is GoalType =>
  typeof value === "string" && Object.keys(GOAL_TYPES).includes(value);

export interface GoalInput {
  label: string;
  goalType: string;
  targetValue: string;
  periodStart: string | Date;
  periodEnd: string | Date;
}

/** Why this goal can't be saved, in words for the customer; null when it can. */
export function goalProblem(goal: GoalInput): string | null {
  if (goal.label.trim() === "") return "Give the goal a name.";
  if (!isGoalType(goal.goalType)) return "Choose what the goal measures.";
  const target = goal.targetValue.trim();
  const { money } = GOAL_TYPES[goal.goalType];
  if (!(money ? /^\d{1,12}(\.\d{1,2})?$/ : /^\d{1,12}$/).test(target)) {
    return money ? "Enter the target as a dollar amount, like 5000." : "Enter the target as a whole number, like 10.";
  }
  if (Number(target) === 0) return "Set a target above 0.";
  const start = parseCalendarDate(goal.periodStart);
  const end = parseCalendarDate(goal.periodEnd);
  if (!start || !end) return "Choose a start date and an end date.";
  if (end < start) return "The end date is before the start date.";
  return null;
}
