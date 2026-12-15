import type { Response } from "express";
import { ZodError } from "zod";
import { Errors } from "./errors";

/**
 * The answer a route gives when a create or update fails, without echoing
 * the caught error's own text to the client (the caught-error census,
 * `tests/unit/caughtErrorTextIsNotTheMessage.test.ts`).
 *
 * Before this, these routes answered every failure with
 * `Errors.badRequest(res, error.message || "Failed to …")`, so a database
 * driver's message — naming a table, a column, a constraint, or the rejected
 * value — became the response body, and a genuine server fault was reported
 * to the client as the client's mistake (400).
 *
 * The three answers:
 * - A `ZodError` (the request failed the route's schema): 400, fixed copy,
 *   with the field-level issues in `details`. Zod issue text is written by the
 *   schema, not by a thrower.
 * - A Postgres data exception (SQLSTATE class 22: a value in the wrong format
 *   or out of range) or integrity violation (class 23: a missing required
 *   value, a reference to a row that doesn't exist, a duplicate): still the
 *   request's fault, still 400 — with fixed copy and a `reason`, never the
 *   driver's text. Drizzle wraps the driver error, so the code is read from
 *   the error or its `cause`.
 * - Anything else: `Errors.internal`, which logs the error and answers with
 *   a generic body (500, or the typed status it maps — e.g. 503 when no AI
 *   provider is configured).
 */
export function answerWriteFailure(res: Response, error: unknown, entity: string): void {
  if (error instanceof ZodError) {
    Errors.badRequest(res, `Some of the ${entity} fields are missing or invalid.`, {
      reason: "invalid_fields",
      issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    });
    return;
  }
  const code = sqlState(error);
  if (code?.startsWith("22")) {
    Errors.badRequest(res, `The ${entity} could not be saved: one or more values are in the wrong format or out of range.`, {
      reason: "invalid_value",
    });
    return;
  }
  if (code?.startsWith("23")) {
    Errors.badRequest(res, `The ${entity} could not be saved: a required value is missing, a linked record doesn't exist, or it duplicates an existing one.`, {
      reason: "constraint_violation",
    });
    return;
  }
  Errors.internal(res, error);
}

/** The Postgres SQLSTATE on an error, or on the driver error Drizzle wrapped. */
function sqlState(error: unknown): string | undefined {
  const read = (e: unknown): string | undefined => {
    const code = (e as { code?: unknown } | null)?.code;
    return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  };
  return read(error) ?? read((error as { cause?: unknown } | null)?.cause);
}
