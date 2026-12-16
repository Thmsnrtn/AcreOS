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

/**
 * A thrown value's message, or `fallback` when it has none — what the idiom
 * `error.message || fallback` read, without the `any` it needed:
 *
 *   - an `Error` or an object with a truthy `message` gives that message as text;
 *   - an empty message, a thrown primitive, `null` or `undefined` gives `fallback`.
 *
 * Unlike the idiom, a `null`/`undefined` rejection gives `fallback` instead of
 * throwing a TypeError inside the catch.
 */
export function thrownMessageOr(thrown: unknown, fallback: string): string {
  if (typeof thrown === "object" && thrown !== null && "message" in thrown && thrown.message) {
    return String(thrown.message);
  }
  return fallback;
}
