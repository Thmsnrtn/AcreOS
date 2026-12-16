/**
 * The refusals of the shared CSV/TSV reader (`parseDelimited` in
 * taxSaleCsvImport.ts), kept in a module with no database or service imports
 * so a route can answer them by class.
 *
 * The reader backs two imports: the tax-sale lot list (Tax) and the seller's
 * note tape (Note). Both routes used to return the thrown text as the 400 —
 * and every other throw inside the same try along with it, so a database fault
 * came back as the caller's 400 in the driver's words. Now a route answers
 * this class with the fixed copy below, keyed on the code, and anything else
 * as a logged 500.
 */
export type DelimitedFileRefusalCode = "too_large" | "empty" | "no_rows" | "too_many_rows";

export const DELIMITED_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const DELIMITED_FILE_MAX_ROWS = 20_000;

const MAX_MB = DELIMITED_FILE_MAX_BYTES / 1024 / 1024;

/** What the caller is told, per code. Fixed copy: never the thrown text. */
export const DELIMITED_FILE_REFUSAL_COPY: Readonly<Record<DelimitedFileRefusalCode, string>> = {
  too_large: `The file is larger than ${MAX_MB} MB. Split it and import each part.`,
  empty: "The file is empty. Expected a header row and at least one data row.",
  no_rows: "The file has a header row but no data rows.",
  too_many_rows: `The file has more than ${DELIMITED_FILE_MAX_ROWS.toLocaleString("en-US")} rows. Split it and import each part.`,
};

export class DelimitedFileRefusal extends Error {
  constructor(
    readonly code: DelimitedFileRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "DelimitedFileRefusal";
  }
}
