/**
 * Remove a trailing " County" from a county name — in LINEAR time.
 *
 * Exactly what `s.replace(/\s+county$/i, "")` returns, for every string. That
 * regex is quadratic on a long run of whitespace with no "county" at its end:
 * the engine retries `\s+` from every position in the run. It sat on the
 * public, unauthenticated `/p/:state/:county/:apn` path, where 16 KB of
 * spaces (the default URL bound) held the event loop for ~90 ms per request.
 *
 * This walks the string once: check the last six characters, then step back
 * over the whitespace before them. `countySuffix.test.ts` proves equivalence to
 * the regex by differential fuzzing, and fails on any `\s+county$` regex
 * literal reintroduced in server/, shared/ or client/src/.
 */
export function removeCountySuffix(s: string): string {
  const WORD = "county";
  if (s.length <= WORD.length) return s;
  const wordStart = s.length - WORD.length;
  if (s.slice(wordStart).toLowerCase() !== WORD) return s;
  let i = wordStart;
  // `\s` is a set of single BMP code units, so a per-character test matches it.
  while (i > 0 && /\s/.test(s[i - 1])) i--;
  return i === wordStart ? s : s.slice(0, i);
}
