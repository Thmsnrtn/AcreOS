## 2027-01-01 — A long file name no longer pushes a window off a phone

**What was wrong.** A window's title is often a file's own name or something a person typed. One long word with no spaces widened the whole window, so on a phone the rest of the name, the photo and its Remove button ran off the side. The audit of the rehab photos found it there. Every dialog, confirmation, side panel and drawer had the same fault. Separately, the runbook for wrong valuations told you to call three addresses, query a table and read a report that don't exist.

**What changed.**
- Titles and descriptions in all four kinds of window wrap a long word.
- `docs/runbooks/valuation-model-drift.md` is rewritten from the code: which source each value comes from, a query that runs, and what can be done about each source. It says plainly that nothing measures accuracy yet.

**Proof.** In a real browser with a 74-letter file name at 320, 375 and 390 pixels wide, the old windows ran 225 to 392 pixels past their edge. The new ones all fit. A new test draws each window, and fails for each of the eight texts when its fix is taken out. The tests around it: 1007 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A long word inside a window's own content, outside its title and description, can still run wide.
- Nothing compares a valuation with what the property later sold for.
