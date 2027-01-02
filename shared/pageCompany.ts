/**
 * Which company a page was loaded for. The server names it on every answer
 * that belongs to a company; the page sends it back with each change, and a
 * change made for another company than the one now open is refused (409).
 */
export const PAGE_COMPANY_HEADER = "x-company-id";
/** The `error` of that refusal. client/public/sw.js reads the same word. */
export const COMPANY_CHANGED = "COMPANY_CHANGED";
