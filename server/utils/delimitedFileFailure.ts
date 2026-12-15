import type { Response } from "express";
import { Errors } from "./errors";
import {
  DelimitedFileRefusal,
  DELIMITED_FILE_REFUSAL_COPY,
} from "../services/delimitedFileRefusal";

/**
 * Answer a failure from reading an uploaded CSV/TSV: the reader's refusal is a
 * 400 with fixed copy and its code; anything else — a database fault, a broken
 * invariant — is a logged 500. The thrown text is never returned.
 */
export function answerDelimitedFileFailure(res: Response, err: unknown): void {
  if (err instanceof DelimitedFileRefusal) {
    Errors.badRequest(res, DELIMITED_FILE_REFUSAL_COPY[err.code], { code: err.code });
    return;
  }
  Errors.internal(res, err);
}
