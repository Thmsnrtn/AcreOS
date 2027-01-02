/**
 * Sales reports and the periods they cover. One day's sales belong to one
 * report: two reports that share a day would count it twice in percentage rent.
 * Dates are YYYY-MM-DD and both ends are inside the period.
 */
export interface SalesPeriod {
  periodStart: string;
  periodEnd: string;
}

export const samePeriod = (a: SalesPeriod, b: SalesPeriod) => a.periodStart === b.periodStart && a.periodEnd === b.periodEnd;
const sharesADay = (a: SalesPeriod, b: SalesPeriod) => a.periodStart <= b.periodEnd && b.periodStart <= a.periodEnd;
export const periodName = (p: SalesPeriod) => `${p.periodStart} to ${p.periodEnd}`;
export const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** The recorded reports a new one would share days with. The same period again is a correction, not a clash. */
export function clashingReports<T extends SalesPeriod>(period: SalesPeriod, recorded: readonly T[]): T[] {
  return recorded.filter((r) => !samePeriod(r, period) && sharesADay(r, period));
}

/** Every report that shares a day with another one in the list. */
export function overlappingReports<T extends SalesPeriod>(reports: readonly T[]): T[] {
  return reports.filter((a) => reports.some((b) => a !== b && sharesADay(a, b)));
}
