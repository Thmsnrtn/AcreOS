/**
 * Is a nav entry's href the page the user is on?
 *
 * wouter's `location` carries the PATH only, so the old rule
 * (`location === href || location.startsWith(href + "/")`) could never match
 * an entry whose href has a query string. The 2026-12-06 founder consolidation
 * added two (`/founder/pax-traces?tab=all`, `/founder/prompt-evolutions?tab=history`),
 * and neither ever lit up (independent audit of PR #1163).
 *
 * Rule:
 *   - href without a query: path equals, or is an ancestor of, `location`
 *     (unchanged; "/" matches only "/");
 *   - href with a query: the path must be EXACTLY `location`, and every
 *     parameter the href names must have the same value in `search`. Extra
 *     parameters on the current URL (e.g. `&agent=x`) do not unlight it.
 */
export function isNavHrefActive(location: string, search: string, href: string): boolean {
  const q = href.indexOf("?");
  const path = q === -1 ? href : href.slice(0, q);
  if (q === -1) {
    if (path === "/") return location === "/";
    return location === path || location.startsWith(path + "/");
  }
  if (location !== path) return false;
  const want = new URLSearchParams(href.slice(q + 1));
  const have = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const [k, v] of want) {
    if (have.get(k) !== v) return false;
  }
  return true;
}
