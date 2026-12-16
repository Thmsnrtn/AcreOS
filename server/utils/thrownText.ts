/**
 * The text of something that was thrown, for a log line or an alert.
 *
 * A `catch` binding is `unknown`: JavaScript can throw any value, and a
 * rejected promise can carry `undefined`. This reads the same text the
 * idiom `${err?.message ?? err}` produced for every value, without the
 * `any` that idiom needed:
 *
 *   - an `Error` gives its message;
 *   - an object with a non-null `message` gives that message as text;
 *   - anything else gives `String(value)` ("undefined", "boom", "42").
 *
 * Unlike a bare `err.message`, it never reads "undefined" for a thrown
 * string and never throws on a `null`/`undefined` rejection.
 */
export function thrownText(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message;
  if (typeof thrown === "object" && thrown !== null && "message" in thrown) {
    const message = thrown.message;
    if (message !== undefined && message !== null) return String(message);
  }
  return String(thrown);
}

/** The first `max` characters of a thrown value's stack, or "" when it has none. */
export function thrownStack(thrown: unknown, max: number): string {
  if (typeof thrown === "object" && thrown !== null && "stack" in thrown && typeof thrown.stack === "string") {
    return thrown.stack.slice(0, max);
  }
  return "";
}
