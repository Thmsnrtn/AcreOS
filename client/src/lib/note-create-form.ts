import type { NoteCreateFormValues, NoteInput } from "@shared/forms/note";

/** The monthly payment the modal previews. 0 when the inputs cannot produce one. */
export function previewMonthlyPayment(principal: unknown, annualRatePct: unknown, termMonths: unknown): number {
  const p = Number(principal) || 0;
  const n = Number(termMonths) || 0;
  const ratePct = Number(annualRatePct);
  if (p <= 0 || n <= 0 || !Number.isFinite(ratePct) || ratePct < 0) return 0;
  const r = ratePct / 100 / 12;
  // A 0% note is straight-line: principal over the term.
  if (r === 0) return p / n;
  return (p * (r * Math.pow(1 + r, n))) / (Math.pow(1 + r, n) - 1);
}

/**
 * One month after a stored calendar date, on the same day (or the month's
 * last). In UTC, where the date is stored: added in the browser's zone, a note
 * starting March 1 got its first payment on March 29 anywhere west of UTC.
 */
function oneMonthAfter(date: Date): Date {
  const [year, month] = [date.getUTCFullYear(), date.getUTCMonth()];
  const lastDay = new Date(Date.UTC(year, month + 2, 0)).getUTCDate();
  const out = new Date(date);
  out.setUTCFullYear(year, month + 1, Math.min(date.getUTCDate(), lastDay));
  return out;
}

/**
 * Turn what the Create Note modal validated into the note the API accepts.
 *
 * The modal collects nine things; a note row needs more. Everything the row
 * needs beyond the nine is derived HERE, after validation, never demanded of
 * the form: the opening balance is the principal, the first payment falls one
 * month after the start date. The server recomputes `monthlyPayment` itself
 * and ignores this one (STR-020); it is sent because the contract requires the
 * field to be present.
 */
export function buildNoteCreatePayload(
  values: NoteCreateFormValues,
  opts: { saveAsPending?: boolean } = {},
): Omit<NoteInput, "organizationId"> {
  const principal = String(values.originalPrincipal).trim();
  const rate = String(values.interestRate).trim();
  const firstPayment = oneMonthAfter(values.startDate);
  const down = typeof values.downPayment === "string" ? values.downPayment.trim() : "";
  const lateFee = typeof values.lateFee === "string" ? values.lateFee.trim() : "";
  return {
    borrowerId: values.borrowerId,
    propertyId: values.propertyId,
    originalPrincipal: principal,
    currentBalance: principal,
    interestRate: rate,
    termMonths: values.termMonths,
    monthlyPayment: previewMonthlyPayment(principal, rate, values.termMonths).toFixed(2),
    downPayment: down === "" ? null : down,
    startDate: values.startDate,
    firstPaymentDate: firstPayment,
    nextPaymentDate: firstPayment,
    status: opts.saveAsPending ? "pending" : values.status,
    // Blank grace is sent as null ("the note states none"), never omitted:
    // omitted, the column default would invent a 10-day grace period.
    gracePeriodDays: values.gracePeriodDays ?? null,
    serviceFee: values.serviceFee,
    // Blank means the note has no late-fee clause: $0, which assesses nothing.
    lateFee: lateFee === "" ? "0" : lateFee,
  };
}
