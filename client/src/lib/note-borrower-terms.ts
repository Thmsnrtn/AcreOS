/**
 * The borrower and late-fee terms of a note, as typed on the Carry screen and
 * in the Finance note drawer. The messages are the Create Note form's own.
 */
import { NOTE_FORM_MESSAGES } from "@shared/forms/note";

/** What a person typed as an amount: null when blank, NaN when it is not a number. "$20,000" is 20000. */
export function typedNumber(text: string): number | null {
  const bare = text.replace(/[$,\s]/g, "");
  if (bare === "") return null;
  return /^\d*\.?\d+$|^\d+\.$/.test(bare) ? Number(bare) : NaN;
}

export interface NoteBorrowerTerms {
  borrowerId: number | null;
  lateFee: string;
  gracePeriodDays: string;
}

/** Blank late fee = no late-fee clause ($0). Blank grace = the note states none (null), never an invented number of days. */
export function readLateFeeTerms({ lateFee, gracePeriodDays }: Pick<NoteBorrowerTerms, "lateFee" | "gracePeriodDays">) {
  const fee = typedNumber(lateFee);
  const grace = typedNumber(gracePeriodDays);
  return {
    lateFee: fee ?? 0,
    gracePeriodDays: grace,
    errors: {
      lateFee: Number.isNaN(fee) ? NOTE_FORM_MESSAGES.lateFee : undefined,
      gracePeriodDays: grace !== null && !(Number.isInteger(grace) && grace <= 365) ? NOTE_FORM_MESSAGES.gracePeriodDays : undefined,
    },
  };
}
