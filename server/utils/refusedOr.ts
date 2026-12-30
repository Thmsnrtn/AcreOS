/**
 * A refusal the caller expects, handed back as a value instead of thrown.
 *
 * Only the class named here comes back: its text was written for the person
 * reading it. Everything else is still thrown, so the route's catch answers it
 * without its text.
 */
export async function refusedOr<R extends Error, T>(refusal: abstract new (...args: never[]) => R, work: Promise<T>): Promise<T | R> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof refusal) return err;
    throw err;
  }
}
