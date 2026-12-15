/**
 * The uploaded text is not a CSV at all — the caller's fault, a 400, never a
 * 500. This module is db-free, so a route can answer by class without loading
 * the import pipeline.
 *
 * Each refusal carries a closed `code`. A route answers with the fixed copy for
 * that code and `{ reason: code }`, never with `err.message`, so the response
 * text cannot drift with the thrower's wording (census:
 * caughtErrorTextIsNotTheMessage). The thrown message is kept for logs.
 */
export type CsvInputRefusalCode = "not_text" | "no_header";

export const CSV_INPUT_REFUSAL_COPY: Readonly<Record<CsvInputRefusalCode, string>> = Object.freeze({
  not_text: "The upload is not a text CSV file. Export the sheet as CSV (comma-separated values) and upload that file.",
  no_header: "The CSV is empty: it needs a header row naming the columns, then one row per record.",
});

export class CsvInputError extends Error {
  constructor(readonly code: CsvInputRefusalCode, message: string) {
    super(message);
  }
}
