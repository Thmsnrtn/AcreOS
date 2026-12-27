/**
 * `logger.error("failed", { jobId, error })` writes what it was given
 * (2026-12-26).
 *
 * The second argument was turned into text, so a plain object came out as
 * "[object Object]": the line said something failed and not what. 137 of the
 * server's error lines are written this way. info and warn always took an
 * object. Read from the console, the way production's log collector reads it,
 * not from a stand-in logger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const written: string[] = [];

/** The real logger, loaded as production (one JSON line) or development (text). */
async function loggerIn(env: "production" | "development") {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", env);
  return (await import("../../server/utils/logger")).logger;
}
const lastEntry = () => JSON.parse(written[written.length - 1]) as Record<string, any>;

beforeEach(() => {
  written.length = 0;
  for (const method of ["error", "warn", "log"] as const) vi.spyOn(console, method).mockImplementation((line: unknown) => { written.push(String(line)); });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("an error line in production", () => {
  it("keeps every shape the server passes", async () => {
    const logger = await loggerIn("production");

    logger.error("job failed", { jobId: "j-1", err: "no such table" });
    expect(lastEntry()).toMatchObject({ level: "error", message: "job failed", jobId: "j-1", err: "no such table" });

    logger.error("job failed", { orgId: 4, error: "timed out" });
    expect(lastEntry()).toMatchObject({ message: "job failed", orgId: 4, error: "timed out" });

    logger.error("job failed", { agent: "cmo", error: new TypeError("not a function") });
    expect(lastEntry()).toMatchObject({ agent: "cmo", error: { name: "TypeError", message: "not a function" } });

    logger.error("job failed", { metadata: { detail: "refused", cause: new Error("socket closed") } });
    expect(lastEntry().metadata).toMatchObject({ detail: "refused", cause: { name: "Error", message: "socket closed" } });

    for (const line of written) expect(line).not.toContain("[object Object]");
  });

  it("keeps the line's own text when the details carry a message", async () => {
    const logger = await loggerIn("production");
    for (const write of [logger.error, logger.warn, logger.info]) {
      write("Admin dashboard error", { message: "relation is missing", name: "PostgresError" });
      expect(lastEntry()).toMatchObject({ message: "Admin dashboard error", error: { name: "PostgresError", message: "relation is missing" } });
    }
  });

  it("joins the details to the third argument", async () => {
    const logger = await loggerIn("production");
    logger.error("job failed", { jobId: "j-1", metadata: { step: 1, tries: 2 } }, { source: "worker", metadata: { step: 3 } });
    expect(lastEntry()).toMatchObject({ jobId: "j-1", source: "worker", metadata: { step: 3, tries: 2 } });
  });

  it("masks personal data and link secrets in the details, as in the message", async () => {
    const logger = await loggerIn("production");
    logger.error("send failed", {
      detail: "could not reach pat@example.com",
      message: "bounced for pat@example.com",
      metadata: { cause: new Error("550 pat@example.com unknown") },
    });
    expect(written[0]).toContain("[redacted-email]");
    expect(written[0]).not.toContain("pat@example.com");

    // A line that says its personal data is safe to write waives that masking, never this one.
    const cause = new Error("GET https://api.example.com/v1?token=abc123secret refused");
    for (const details of [{ metadata: { cause } }, { metadata: { cause, __pii_safe: true } }]) {
      logger.error("fetch failed", details);
      expect(written[written.length - 1]).toContain("api.example.com");
      expect(written[written.length - 1]).not.toContain("abc123secret");
    }
  });

  it("still writes an Error, a string and nothing at all as before", async () => {
    const logger = await loggerIn("production");
    logger.error("a", new RangeError("too big"));
    expect(lastEntry().error).toMatchObject({ name: "RangeError", message: "too big" });
    logger.error("b", "plain text");
    expect(lastEntry().error).toEqual({ name: "UnknownError", message: "plain text" });
    logger.error("c", undefined, { metadata: { code: 7 } });
    expect(lastEntry()).toMatchObject({ message: "c", metadata: { code: 7 } });
    expect(lastEntry()).not.toHaveProperty("error");
  });

  it("never throws at the caller, whatever was thrown", async () => {
    const logger = await loggerIn("production");
    const loop: Record<string, unknown> = { code: 1 };
    loop.self = loop;
    for (const thrown of [loop, { size: 1n }]) {
      expect(() => logger.error("job failed", thrown)).not.toThrow();
      expect(lastEntry()).toMatchObject({ message: "job failed", error: { message: "details could not be written" } });
    }
  });
});

it("an error line in development names the reason too", async () => {
  const logger = await loggerIn("development");
  logger.error("job failed", { error: "timed out" });
  logger.error("job failed", { metadata: { cause: new Error("socket closed") } });
  expect(written[0]).toContain("timed out");
  expect(written[1]).toContain("socket closed");
});
