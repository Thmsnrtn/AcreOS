/**
 * Is `s` shaped like an email address? The one shape check every address
 * site uses — deliberately permissive: reject the obviously-not-an-address,
 * nothing more.
 *
 * It answers exactly what `/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)` answered,
 * in LINEAR time. That regex is quadratic when the domain holds many dots
 * and the input fails late ("a@" + "a.".repeat(8_192) + "@" took ~0.2 s, and
 * the cost grows with the square of the length), and two of its four copies
 * ran on unbounded input — the send path's recipient check and lead
 * enrichment (G-1 internal review, polynomial-redos class, 2026-12-09).
 *
 * Same answer, one pass each: no whitespace anywhere; exactly one "@", not
 * first; and a "." in the domain that is neither its first nor its last
 * character. `emailShapeIsLinear.test.ts` proves equivalence by differential
 * fuzzing, bounds the time, and forbids the regex from coming back anywhere.
 */
export function isEmailShape(s: string): boolean {
  if (/\s/.test(s)) return false;
  const at = s.indexOf("@");
  if (at < 1 || s.indexOf("@", at + 1) !== -1) return false;
  const domain = s.slice(at + 1);
  return domain.length >= 3 && domain.slice(1, -1).includes(".");
}
