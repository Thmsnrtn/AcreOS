/**
 * The Postgres SQLSTATE of a thrown error, wherever the driver put it: on the
 * error itself (node-postgres) or on its `cause` (Drizzle wraps the pg error).
 * Lets a `catch (err: unknown)` test for `23505` without an `any`.
 */
export function pgErrorCode(err: unknown): string | undefined {
  const codeOf = (e: unknown): string | undefined =>
    typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;
  return codeOf(err) ?? (typeof err === "object" && err !== null && "cause" in err ? codeOf(err.cause) : undefined);
}
