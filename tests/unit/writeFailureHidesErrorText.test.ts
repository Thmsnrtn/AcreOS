/**
 * `answerWriteFailure` — the answer a create/update route gives when the
 * write fails — never puts the caught error's text in the response body, and
 * still tells a request fault (400) from a server fault (500).
 *
 * The routes it serves are held to it by the caught-error census ratchet
 * (`caughtErrorTextIsNotTheMessage.test.ts`): a route that went back to
 * `Errors.badRequest(res, error.message …)` would be a new site there. This
 * file proves the helper's own behaviour, against the error shapes the routes
 * actually see: a ZodError from `insert…Schema.parse`, and a Postgres error
 * that Drizzle wraps (the SQLSTATE on `cause`, the SQL in `message`).
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { Response } from "express";
import { z } from "zod";
import { answerWriteFailure } from "../../server/utils/writeFailure";

function fakeRes() {
  const captured: { status?: number; body?: any } = {};
  const res = {
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: any) {
      captured.body = body;
      return res;
    },
    setHeader: () => res,
    getHeader: () => undefined,
    locals: {},
  } as unknown as Response;
  return { res, captured };
}

/** A driver error as Drizzle surfaces it: the SQL in the message, the SQLSTATE on the cause. */
function drizzleError(code: string, driverMessage: string): Error {
  return Object.assign(new Error('Failed query: insert into "marketing_lists" ("organization_id", "name") values ($1, $2)'), {
    cause: Object.assign(new Error(driverMessage), { code }),
  });
}

describe("answerWriteFailure", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("a schema failure is the request's fault: 400 with fixed copy and the field issues", () => {
    const parsed = z.object({ name: z.string() }).safeParse({ name: 7 });
    expect(parsed.success).toBe(false);
    const { res, captured } = fakeRes();
    answerWriteFailure(res, (parsed as { error: z.ZodError }).error, "marketing list");
    expect(captured.status).toBe(400);
    expect(captured.body.message).toBe("Some of the marketing list fields are missing or invalid.");
    expect(captured.body.details.reason).toBe("invalid_fields");
    expect(captured.body.details.issues).toEqual([expect.objectContaining({ path: "name" })]);
  });

  it.each([
    ["23503", 'insert or update on table "marketing_lists" violates foreign key constraint "marketing_lists_org_fk"', "constraint_violation"],
    ["23502", 'null value in column "name" of relation "marketing_lists" violates not-null constraint', "constraint_violation"],
    ["23505", 'duplicate key value violates unique constraint "marketing_lists_pkey"', "constraint_violation"],
    ["22P02", 'invalid input syntax for type integer: "abc"', "invalid_value"],
    ["22007", 'invalid input syntax for type timestamp: "next tuesday"', "invalid_value"],
  ])("a Postgres %s (wrapped by Drizzle) is a 400 with a reason — and no driver or SQL text", (code, driverMessage, reason) => {
    const { res, captured } = fakeRes();
    answerWriteFailure(res, drizzleError(code, driverMessage), "marketing list");
    expect(captured.status).toBe(400);
    expect(captured.body.details).toEqual({ reason });
    const body = JSON.stringify(captured.body);
    expect(body).not.toContain("marketing_lists");
    expect(body).not.toContain("insert into");
    expect(body).not.toContain(driverMessage);
  });

  it("reads the SQLSTATE on the error itself as well as on the wrapped cause", () => {
    const direct = fakeRes();
    answerWriteFailure(direct.res, Object.assign(new Error("x"), { code: "23503" }), "offer");
    expect(direct.captured.status).toBe(400);
    expect(direct.captured.body.details).toEqual({ reason: "constraint_violation" });
    const wrapped = fakeRes();
    answerWriteFailure(wrapped.res, drizzleError("22003", "numeric field overflow"), "offer");
    expect(wrapped.captured.body.details).toEqual({ reason: "invalid_value" });
  });

  it.each([
    ["a plain thrown Error", new Error("connect ECONNREFUSED db-primary.internal:5432")],
    ["a connection error with a node code", Object.assign(new Error("read ECONNRESET db-primary.internal"), { code: "ECONNRESET" })],
    ["a Postgres error outside classes 22/23", drizzleError("53300", "sorry, too many clients already on db-primary.internal")],
    ["a thrown string", "db-primary.internal refused the connection"],
  ])("%s is a server fault: a generic 500, never the thrown text (production)", (_label, error) => {
    // Errors.internal keeps the underlying message OUTSIDE production for
    // debugging (server/utils/errors.ts); the client-facing property is the
    // production body.
    vi.stubEnv("NODE_ENV", "production");
    const { res, captured } = fakeRes();
    answerWriteFailure(res, error, "marketing list");
    expect(captured.status).toBe(500);
    expect(JSON.stringify(captured.body)).not.toContain("db-primary.internal");
  });
});
