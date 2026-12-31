## 2026-12-31 — Panels that couldn't load their data say so instead of "nothing here"

**What was wrong.** When a panel couldn't read its data, many screens showed their empty state, which is a claim. With the server failing, the app told a customer:

- "All leads have TCPA consent", with a green check, and zero for every consent count;
- every auto-delete switch is off, though records may be set to be deleted;
- a lead has no skip trace, next to the button that charges for another one;
- "All caught up! No leads need follow-up today", and no notifications;
- no quiet-title cases, though those carry statutory deadlines;
- the auction session's budget is "Not set" and nothing is committed, and an over-budget win was not checked against it;
- a record's custom fields are blank, over values that were stored, so typing and saving replaced them;
- shared benchmarks are off, and there are no open privacy requests.

The same happened for the audit log, activity feed, offer letters and templates, document versions, note assignments, saved ARV, bid log, A/B tests and campaign variants, return addresses, phone numbers, custom field settings and what Pax remembers.

**What changed.**

- Each of these says what it couldn't load and offers to try again. The empty state shows only when the read worked and found nothing.
- Once data has loaded, a later refresh that fails leaves it on screen.
- Skip trace hides its paid button until it knows whether the lead was already traced.
- Courthouse Mode says "Loading…" while the budget is on its way. It said "Not set".
- Two privacy reads took the body of an error for an answer. They use the app's own loader now.
- `failedIsNotEmpty.test.ts`: unread errors go from 345 to 309 across the app, and custom fields from 3 to 0. The number may only go down.

**Proof.** `failedIsNotEmptyPanels.test.tsx` runs 22 panels through a failed read, a retry, and a read that finds nothing. `courthouseEveryLotOffered.test.tsx` covers the auction page. 27 deliberate breaks, each caught by a failing test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The document version history has the change but no test of its own.
- 309 reads across the app still don't look at their error. Many sit on screens where nothing false is said; the rest need the same look.
- Not looked at in a real browser.
