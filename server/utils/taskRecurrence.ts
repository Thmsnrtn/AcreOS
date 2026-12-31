/**
 * When a repeating task comes round again. Due dates are calendar days stored
 * at UTC midnight, so every step here is taken in UTC.
 */
import type { Task } from "@shared/schema";

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/** `months` later on `day`, or on the month's last day when it has no such day. */
function monthsLater(date: Date, months: number, day: number): Date {
  const first = new Date(date);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() + months);
  first.setUTCDate(Math.min(day, daysInMonth(first.getUTCFullYear(), first.getUTCMonth())));
  return first;
}

function step(date: Date, rule: string, day: number): Date {
  const next = new Date(date);
  switch (rule) {
    case "daily":
      next.setUTCDate(next.getUTCDate() + 1);
      return next;
    case "weekly":
      next.setUTCDate(next.getUTCDate() + 7);
      return next;
    case "monthly":
      return monthsLater(date, 1, day);
    case "yearly":
      return monthsLater(date, 12, day);
    default:
      return next;
  }
}

/**
 * The next due date after `due`, and the one after that (stored as the new
 * task's `nextOccurrence`).
 *
 * `planned` is this task's own stored `nextOccurrence`. It is what remembers the
 * 31st through February: a task due 28 Feb whose next was planned for 31 Mar is a
 * "31st" task. It counts only while the task still sits on its month's last day
 * with the plan one month on; a due date somebody changed speaks for itself.
 */
export function nextDueDates(due: Date, rule: string, planned: Date | null): { next: Date; following: Date } {
  let day = due.getUTCDate();
  if (rule === "monthly" && planned && day === daysInMonth(due.getUTCFullYear(), due.getUTCMonth())) {
    const plannedIsNextMonth =
      (planned.getUTCFullYear() - due.getUTCFullYear()) * 12 + planned.getUTCMonth() - due.getUTCMonth() === 1;
    if (plannedIsNextMonth) day = Math.max(day, planned.getUTCDate());
  }
  const next = step(due, rule, day);
  return { next, following: step(next, rule, day) };
}

/** True when this change is what finished a repeating task, so its next one is due to be made. */
export function finishedARepeat(before: Pick<Task, "status">, after: Pick<Task, "status" | "isRecurring" | "recurrenceRule">): boolean {
  return before.status !== "completed" && after.status === "completed" && !!after.isRecurring && !!after.recurrenceRule;
}
