/**
 * Linear-time location of email addresses inside free text.
 *
 * The redactors (logger, console masking) and the ⌘K entity detector used
 * the familiar `[local]+@[domain]+\.[a-z]{2,}` scan. As an UNANCHORED scan
 * it backtracks: for every candidate start the engine re-walks the rest of
 * the run, so a long run of domain-ish characters costs time quadratic in
 * its length, and the redactors run on every log line, including text that
 * came from a request.
 *
 * `findEmailSpans` returns exactly the spans that scan returned (the tests
 * hold it equal to the original expressions by differential fuzzing), but
 * reaches them in one pass: the local part can only end at an "@", and the
 * runs on either side of distinct "@"s are disjoint, so every character is
 * visited a bounded number of times.
 *
 * Two dialects exist in the codebase and both are kept:
 *  - `wordBoundaries: true`  — `\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b`
 *  - `wordBoundaries: false` — `[a-zA-Z0-9._%+\-]+@([a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})`
 */

export interface EmailSpan {
  /** Index of the first character of the local part. */
  start: number;
  /** Index of the "@". */
  at: number;
  /** Index one past the last character of the top-level domain. */
  end: number;
}

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number) => c >= 48 && c <= 57;
/** `\w` — what `\b` measures against. */
const isWord = (c: number) => isLetter(c) || isDigit(c) || c === 95; // _
/** Domain characters: letters, digits, "." and "-". */
const isDomain = (c: number) => isLetter(c) || isDigit(c) || c === 46 || c === 45;
/** Local-part characters: the domain set plus "_", "%" and "+". */
const isLocal = (c: number) => isDomain(c) || c === 95 || c === 37 || c === 43;

const AT = 64;
const DOT = 46;

function wordAt(s: string, i: number): boolean {
  return i >= 0 && i < s.length && isWord(s.charCodeAt(i));
}

/** `\b` at position i: the word-ness of the characters either side differs. */
function boundaryAt(s: string, i: number): boolean {
  return wordAt(s, i - 1) !== wordAt(s, i);
}

export function findEmailSpans(
  s: string,
  opts: { wordBoundaries: boolean; first?: boolean },
): EmailSpan[] {
  const spans: EmailSpan[] = [];
  const n = s.length;
  // `from` is where the scan may next begin: 0, or the end of the last span.
  let from = 0;
  let at = s.indexOf("@", from);

  while (at !== -1) {
    // Local part: the run of local characters ending at the "@". The
    // previous "@" is not a local character, so these runs are disjoint.
    let start = at;
    while (start > from && isLocal(s.charCodeAt(start - 1))) start--;
    if (opts.wordBoundaries) {
      while (start < at && !boundaryAt(s, start)) start++;
    }
    if (start === at) {
      at = s.indexOf("@", at + 1);
      continue;
    }

    // Domain: the run of domain characters after the "@". The regex takes
    // the whole run and backs off to the LAST "." that is followed by a
    // usable top-level domain, so walk the run backwards.
    let runEnd = at + 1;
    while (runEnd < n && isDomain(s.charCodeAt(runEnd))) runEnd++;

    let end = -1;
    // lettersEnd: one past the run of letters that begins at k + 1.
    let lettersEnd = runEnd;
    for (let k = runEnd - 1; k >= at + 2; k--) {
      const next = k + 1;
      if (next < runEnd && !isLetter(s.charCodeAt(next))) lettersEnd = next;
      if (s.charCodeAt(k) !== DOT) continue;
      if (lettersEnd - next < 2) continue;
      // The letter run is taken whole; a shorter one would leave a letter
      // next to it, which is never a word boundary.
      if (opts.wordBoundaries && !boundaryAt(s, lettersEnd)) continue;
      end = lettersEnd;
      break;
    }

    if (end === -1) {
      at = s.indexOf("@", at + 1);
      continue;
    }

    spans.push({ start, at, end });
    if (opts.first) return spans;
    from = end;
    at = s.indexOf("@", from);
  }
  return spans;
}

/** Replace every span with `replace(span)`, leaving the rest of `s` as is. */
export function replaceEmailSpans(
  s: string,
  opts: { wordBoundaries: boolean },
  replace: (span: EmailSpan) => string,
): string {
  const spans = findEmailSpans(s, opts);
  if (spans.length === 0) return s;
  let out = "";
  let last = 0;
  for (const span of spans) {
    out += s.slice(last, span.start) + replace(span);
    last = span.end;
  }
  return out + s.slice(last);
}
